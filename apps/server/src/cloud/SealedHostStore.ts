// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- the sealed host owns local key material and OS-backed transactions.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Asn1js from "asn1js";
import * as PkiJS from "pkijs";
import { lock } from "proper-lockfile";

const INVITE_TTL_MS = 10 * 60_000;
const MAX_ACTIVE_INVITES = 32;
const MAX_APPROVED = 256;
const MAX_FIRST_BYTES = 256 * 1024;
const MAX_STATE_BYTES = 256 * 1024;
const PASS_LABEL = Buffer.from("agentuplink-sealed-pass-1\0");
const PASS_KEY_LABEL = Buffer.from("agentuplink-sealed-pass-key-1\0");
const SERVER_AUTH = "1.3.6.1.5.5.7.3.1";
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const STORE_VERSION = 1;
const CHECK_POSIX_PERMISSIONS = NodeFS.constants.O_NOFOLLOW !== undefined;

interface HostIdentity {
  readonly privateKey: string;
  readonly certificate: string;
}

interface InviteRecord {
  readonly id: string;
  readonly passKey: string;
  readonly expiresAt: number;
}

interface ApprovalRecord {
  readonly id: string;
  readonly publicPoint: string;
  readonly name: string;
  readonly createdAt: number;
}

interface DurableState {
  readonly version: 1;
  hostIdentity?: HostIdentity;
  invites: InviteRecord[];
  approvals: ApprovalRecord[];
}

type AuthorizationResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly why: "not_approved" | "invite_invalid" | "unavailable" };

const emptyState = (): DurableState => ({ version: STORE_VERSION, invites: [], approvals: [] });

const sha256 = (value: Buffer): Buffer => NodeCrypto.createHash("sha256").update(value).digest();

const passKeyOf = (known: Buffer): Buffer => sha256(Buffer.concat([PASS_KEY_LABEL, known]));

const passFor = (known: Buffer, first: Buffer): Buffer =>
  NodeCrypto.createHmac("sha256", passKeyOf(known)).update(PASS_LABEL).update(first).digest();

const sha256Hex = (value: Buffer): string => sha256(value).toString("hex");

const sha256Base64Url = (value: Buffer): string => sha256(value).toString("base64url");

const decodeCanonicalBase64Url = (value: string, bytes: number): Buffer | undefined => {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === bytes && decoded.toString("base64url") === value ? decoded : undefined;
};

const validatedPoint = (value: Buffer): Buffer | undefined => {
  if (!Buffer.isBuffer(value) || value.length !== 65 || value[0] !== 4) return undefined;
  try {
    const converted = NodeCrypto.ECDH.convertKey(
      value,
      "prime256v1",
      undefined,
      undefined,
      "uncompressed",
    ) as Buffer;
    return converted.equals(value) ? converted : undefined;
  } catch {
    return undefined;
  }
};

const displayName = (value: string): string => {
  const allowedPunctuation = " -_.,'()+&";
  let result = "";
  for (const character of Array.from(value.slice(0, 512))) {
    if (/^[\p{L}\p{N}]$/u.test(character) || allowedPunctuation.includes(character)) {
      result += character;
      if (Array.from(result).length === 64) break;
    }
  }
  return result.trim() || "unnamed";
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const privatePem = (key: NodeCrypto.KeyObject): string =>
  key.export({ format: "pem", type: "pkcs8" }).toString();

const pem = (label: string, bytes: ArrayBuffer): string => {
  const encoded = Buffer.from(bytes).toString("base64");
  const lines = encoded.match(/.{1,64}/g)?.join("\n") ?? "";
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----\n`;
};

const publicKeyDer = (key: NodeCrypto.KeyObject): Buffer =>
  NodeCrypto.createPublicKey(key).export({ type: "spki", format: "der" });

async function selfSignedHostCertificate(key: NodeCrypto.KeyObject): Promise<string> {
  const privateKeyDer = key.export({ type: "pkcs8", format: "der" });
  const publicDer = publicKeyDer(key);
  const webCrypto = globalThis.crypto;
  const engine = new PkiJS.CryptoEngine({
    name: "node",
    crypto: webCrypto,
  }) as unknown as NonNullable<ReturnType<typeof PkiJS.getCrypto>>;
  const signingKey = await webCrypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from(privateKeyDer).buffer,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const publicKey = await webCrypto.subtle.importKey(
    "spki",
    Uint8Array.from(publicDer).buffer,
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["verify"],
  );

  const name = new PkiJS.RelativeDistinguishedNames({
    typesAndValues: [
      new PkiJS.AttributeTypeAndValue({
        type: "2.5.4.3",
        value: new Asn1js.Utf8String({ value: "T3 Code sealed host" }),
      }),
    ],
  });
  const certificate = new PkiJS.Certificate();
  certificate.version = 2;
  certificate.serialNumber = new Asn1js.Integer({ value: NodeCrypto.randomInt(1, 2 ** 31) });
  certificate.issuer = name;
  certificate.subject = name;
  const now = new Date();
  certificate.notBefore.value = new Date(now.getTime() - 5 * 60_000);
  const expires = new Date(now);
  expires.setUTCFullYear(expires.getUTCFullYear() + 10);
  certificate.notAfter.value = expires;
  certificate.extensions = [
    new PkiJS.Extension({
      extnID: "2.5.29.19",
      critical: true,
      extnValue: new PkiJS.BasicConstraints({ cA: false }).toSchema().toBER(false),
    }),
    new PkiJS.Extension({
      extnID: "2.5.29.37",
      extnValue: new PkiJS.ExtKeyUsage({ keyPurposes: [SERVER_AUTH] }).toSchema().toBER(false),
    }),
  ];
  await certificate.subjectPublicKeyInfo.importKey(publicKey, engine);
  await certificate.sign(signingKey, "SHA-256", engine);
  return pem("CERTIFICATE", certificate.toSchema(true).toBER(false));
}

const isPrivateMode = (mode: number): boolean => (mode & 0o077) === 0;

const errorCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;

/**
 * The host's sealed identity and pairing records live in one owner-only file. A lock directory
 * serializes separate CLI/server processes, and rename commits invite consumption with approval.
 */
export class SealedHostStore {
  readonly #directory: string;
  readonly #statePath: string;
  readonly #lockPath: string;

  constructor(stateDir: string) {
    this.#directory = NodePath.join(stateDir, "sealed-host");
    this.#statePath = NodePath.join(this.#directory, "state.json");
    this.#lockPath = NodePath.join(this.#directory, ".sealed-host.lock");
  }

  async identity(): Promise<{ privateKey: string; certificate: string; fingerprint: string }> {
    const current = (await this.#snapshot()).hostIdentity;
    if (current) return this.#readIdentity(current);
    return this.#exclusive(async () => {
      const state = await this.#readState();
      const changed = this.#pruneExpiredInvites(state);
      if (!state.hostIdentity) {
        const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
        state.hostIdentity = {
          privateKey: privatePem(privateKey),
          certificate: await selfSignedHostCertificate(privateKey),
        };
        await this.#writeState(state);
      } else {
        if (changed) await this.#writeState(state);
      }
      return this.#readIdentity(state.hostIdentity);
    });
  }

  async issueInvite(): Promise<string> {
    return this.#exclusive(async () => {
      const state = await this.#readState();
      const changed = this.#pruneExpiredInvites(state);
      if (state.invites.length >= MAX_ACTIVE_INVITES) {
        if (changed) await this.#writeState(state);
        throw new Error("There are already too many active sealed invites.");
      }

      const secretBytes = NodeCrypto.randomBytes(32);
      const secret = secretBytes.toString("base64url");
      const inviteText = Buffer.from(secret, "utf8");
      const id = sha256Hex(inviteText);
      if (state.invites.some((invite) => invite.id === id)) {
        throw new Error("Could not create a unique sealed invite.");
      }
      state.invites.push({
        id,
        passKey: passKeyOf(inviteText).toString("base64url"),
        expiresAt: Date.now() + INVITE_TTL_MS,
      });
      await this.#writeState(state);
      return secret;
    });
  }

  async authorize(input: {
    publicPoint: Buffer;
    invite?: string;
    name: string;
  }): Promise<AuthorizationResult> {
    const point = validatedPoint(input.publicPoint);
    if (!point) {
      return {
        allowed: false,
        why: input.invite === undefined ? "not_approved" : "invite_invalid",
      };
    }
    const id = sha256Base64Url(point);
    const invite = input.invite;

    try {
      if (invite === undefined) {
        return (await this.isApproved(id))
          ? { allowed: true }
          : { allowed: false, why: "not_approved" };
      }
      const inviteId = decodeCanonicalBase64Url(invite, 32)
        ? sha256Hex(Buffer.from(invite, "utf8"))
        : undefined;
      return await this.#exclusive(async () => {
        const state = await this.#readState();
        const changed = this.#pruneExpiredInvites(state);
        if (state.approvals.some((approval) => approval.id === id)) {
          if (changed) await this.#writeState(state);
          return { allowed: true };
        }
        const inviteIndex = state.invites.findIndex((invite) => invite.id === inviteId);
        if (inviteIndex < 0) {
          if (changed) await this.#writeState(state);
          return { allowed: false, why: "invite_invalid" };
        }
        if (state.approvals.length >= MAX_APPROVED) {
          if (changed) await this.#writeState(state);
          return { allowed: false, why: "unavailable" };
        }

        state.invites.splice(inviteIndex, 1);
        state.approvals.push({
          id,
          publicPoint: point.toString("base64url"),
          name: displayName(input.name),
          createdAt: Date.now(),
        });
        await this.#writeState(state);
        return { allowed: true };
      });
    } catch {
      return { allowed: false, why: "unavailable" };
    }
  }

  async list(): Promise<Array<{ id: string; name: string }>> {
    return (await this.#snapshot()).approvals.map(({ id, name }) => ({ id, name }));
  }

  async remove(id: string): Promise<boolean> {
    const normalizedId = this.#approvalId(id);
    if (!normalizedId) return false;
    return this.#exclusive(async () => {
      const state = await this.#readState();
      const changedInvites = this.#pruneExpiredInvites(state);
      const next = state.approvals.filter((approval) => approval.id !== normalizedId);
      const removed = next.length !== state.approvals.length;
      if (removed) state.approvals = next;
      if (removed || changedInvites) await this.#writeState(state);
      return removed;
    });
  }

  async isApproved(id: string): Promise<boolean> {
    const normalizedId = this.#approvalId(id);
    if (!normalizedId) return false;
    return (await this.#snapshot()).approvals.some((approval) => approval.id === normalizedId);
  }

  /** Checks the same one-connection HMAC sent in `x-sealed-pass` by the desktop client. */
  async allowsDirect(first: Buffer, pass: string): Promise<boolean> {
    if (!Buffer.isBuffer(first) || first.length === 0 || first.length > MAX_FIRST_BYTES)
      return false;
    const supplied = decodeCanonicalBase64Url(pass, 32);
    if (!supplied) return false;
    try {
      const state = await this.#snapshot();
      const now = Date.now();
      let matches = false;
      for (const approval of state.approvals) {
        const point = decodeCanonicalBase64Url(approval.publicPoint, 65);
        if (!point) continue;
        matches = NodeCrypto.timingSafeEqual(supplied, passFor(point, first)) || matches;
      }
      for (const invite of state.invites) {
        if (invite.expiresAt <= now) continue;
        const key = decodeCanonicalBase64Url(invite.passKey, 32);
        if (!key) continue;
        const expected = NodeCrypto.createHmac("sha256", key)
          .update(PASS_LABEL)
          .update(first)
          .digest();
        matches = NodeCrypto.timingSafeEqual(supplied, expected) || matches;
      }
      return matches;
    } catch {
      return false;
    }
  }

  async #checkDirectory(): Promise<void> {
    const directoryInfo = await NodeFSP.lstat(this.#directory);
    if (!directoryInfo.isDirectory())
      throw new Error("Sealed host state directory is not a directory.");
    if (CHECK_POSIX_PERMISSIONS && !isPrivateMode(directoryInfo.mode)) {
      throw new Error("Sealed host state directory is accessible by other users.");
    }
  }

  // Writers replace the whole file atomically. Open it afresh for each decision so a
  // revocation from another process is visible without taking the writer's lock.
  async #snapshot(): Promise<DurableState> {
    try {
      await this.#checkDirectory();
    } catch (error) {
      if (errorCode(error) === "ENOENT") return emptyState();
      throw error;
    }
    return this.#readState();
  }

  async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    await NodeFSP.mkdir(this.#directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    await this.#checkDirectory();

    let compromised = false;
    const release = await lock(this.#directory, {
      lockfilePath: this.#lockPath,
      realpath: false,
      stale: 60_000,
      update: 10_000,
      retries: { retries: 40, factor: 1.2, minTimeout: 20, maxTimeout: 250, randomize: true },
      onCompromised: () => {
        compromised = true;
      },
    });
    try {
      const result = await operation();
      if (compromised) throw new Error("Sealed host state lock was lost.");
      return result;
    } finally {
      await release().catch(() => undefined);
    }
  }

  async #readState(): Promise<DurableState> {
    const flags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
    let handle: NodeFSP.FileHandle;
    try {
      handle = await NodeFSP.open(this.#statePath, flags);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return emptyState();
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_STATE_BYTES) {
        throw new Error("Sealed host state file is not a bounded regular file.");
      }
      if (CHECK_POSIX_PERMISSIONS && !isPrivateMode(info.mode)) {
        throw new Error("Sealed host state file is accessible by other users.");
      }
      return this.#decodeState(await handle.readFile({ encoding: "utf8" }));
    } finally {
      await handle.close();
    }
  }

  #decodeState(contents: string): DurableState {
    let parsed: unknown;
    try {
      parsed = JSON.parse(contents);
    } catch {
      throw new Error("Sealed host state file is not valid JSON.");
    }
    if (!isRecord(parsed) || parsed.version !== STORE_VERSION) {
      throw new Error("Sealed host state file has an unsupported format.");
    }
    if (!Array.isArray(parsed.invites) || !Array.isArray(parsed.approvals)) {
      throw new Error("Sealed host state file is incomplete.");
    }
    if (parsed.invites.length > MAX_ACTIVE_INVITES || parsed.approvals.length > MAX_APPROVED) {
      throw new Error("Sealed host state file exceeds its record bounds.");
    }
    const invites = parsed.invites.map((record): InviteRecord => {
      if (
        !isRecord(record) ||
        typeof record.id !== "string" ||
        !/^[a-f0-9]{64}$/.test(record.id) ||
        typeof record.passKey !== "string" ||
        !decodeCanonicalBase64Url(record.passKey, 32) ||
        !Number.isSafeInteger(record.expiresAt)
      ) {
        throw new Error("Sealed host state file has an invalid invite.");
      }
      return { id: record.id, passKey: record.passKey, expiresAt: record.expiresAt as number };
    });
    const approvals = parsed.approvals.map((record): ApprovalRecord => {
      if (
        !isRecord(record) ||
        typeof record.id !== "string" ||
        !decodeCanonicalBase64Url(record.id, 32) ||
        typeof record.publicPoint !== "string" ||
        typeof record.name !== "string" ||
        !Number.isSafeInteger(record.createdAt)
      ) {
        throw new Error("Sealed host state file has an invalid approval.");
      }
      const point = decodeCanonicalBase64Url(record.publicPoint, 65);
      if (!point || !validatedPoint(point) || sha256Base64Url(point) !== record.id) {
        throw new Error("Sealed host state file has an invalid approved key.");
      }
      return {
        id: record.id,
        publicPoint: record.publicPoint,
        name: record.name.slice(0, 64),
        createdAt: record.createdAt as number,
      };
    });
    let hostIdentity: HostIdentity | undefined;
    if (parsed.hostIdentity !== undefined) {
      if (
        !isRecord(parsed.hostIdentity) ||
        typeof parsed.hostIdentity.privateKey !== "string" ||
        typeof parsed.hostIdentity.certificate !== "string"
      ) {
        throw new Error("Sealed host state file has an invalid host identity.");
      }
      hostIdentity = {
        privateKey: parsed.hostIdentity.privateKey,
        certificate: parsed.hostIdentity.certificate,
      };
    }
    return {
      version: STORE_VERSION,
      ...(hostIdentity === undefined ? {} : { hostIdentity }),
      invites,
      approvals,
    };
  }

  async #writeState(state: DurableState): Promise<void> {
    const temporaryPath = NodePath.join(
      this.#directory,
      `.state-${NodeCrypto.randomBytes(12).toString("hex")}.tmp`,
    );
    let handle: NodeFSP.FileHandle | undefined;
    try {
      handle = await NodeFSP.open(temporaryPath, "wx", PRIVATE_FILE_MODE);
      await handle.writeFile(JSON.stringify(state), { encoding: "utf8" });
      await handle.sync();
      await handle.close();
      handle = undefined;
      await NodeFSP.rename(temporaryPath, this.#statePath);
      await this.#syncDirectory();
    } finally {
      await handle?.close().catch(() => undefined);
      await NodeFSP.unlink(temporaryPath).catch(() => undefined);
    }
  }

  async #syncDirectory(): Promise<void> {
    let handle: NodeFSP.FileHandle | undefined;
    try {
      handle = await NodeFSP.open(this.#directory, "r");
      await handle.sync();
    } catch (error) {
      if (
        !new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EISDIR", "EPERM"]).has(errorCode(error) ?? "")
      ) {
        throw error;
      }
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  #readIdentity(identity: HostIdentity): {
    privateKey: string;
    certificate: string;
    fingerprint: string;
  } {
    const privateKey = NodeCrypto.createPrivateKey(identity.privateKey);
    if (
      privateKey.asymmetricKeyType !== "ec" ||
      privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1"
    ) {
      throw new Error("Sealed host private key is not P-256.");
    }
    const certificate = new NodeCrypto.X509Certificate(identity.certificate);
    const spki = publicKeyDer(privateKey);
    const certificateSpki = certificate.publicKey.export({ type: "spki", format: "der" });
    if (!spki.equals(certificateSpki))
      throw new Error("Sealed host certificate does not match its key.");
    return {
      privateKey: identity.privateKey,
      certificate: identity.certificate,
      fingerprint: sha256Base64Url(certificateSpki),
    };
  }

  #pruneExpiredInvites(state: DurableState): boolean {
    const now = Date.now();
    const remaining = state.invites.filter((invite) => invite.expiresAt > now);
    if (remaining.length === state.invites.length) return false;
    state.invites = remaining;
    return true;
  }

  #approvalId(id: string): string | undefined {
    return decodeCanonicalBase64Url(id, 32) ? id : undefined;
  }
}
