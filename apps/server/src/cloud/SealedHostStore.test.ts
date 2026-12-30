// oxlint-disable effecttsgo/node-builtin-import -- tests use real files and child Node processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import { sealedHostPreflightPass } from "./SealedHostTls.ts";
import { SealedHostStore } from "./SealedHostStore.ts";

const STORE_MODULE_URL = new URL("./SealedHostStore.ts", import.meta.url).href;

const withStateDir = async <A>(run: (stateDir: string) => Promise<A>): Promise<A> => {
  const stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-sealed-host-"));
  try {
    return await run(stateDir);
  } finally {
    await NodeFSP.rm(stateDir, { recursive: true, force: true });
  }
};

const publicPoint = (): Buffer => {
  const { publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  return Buffer.concat([
    Buffer.of(4),
    Buffer.from(jwk.x!, "base64url"),
    Buffer.from(jwk.y!, "base64url"),
  ]);
};

const deviceId = (point: Buffer): string =>
  NodeCrypto.createHash("sha256").update(point).digest("base64url");

const authorizeInAnotherProcess = (
  stateDir: string,
  point: Buffer,
  invite: string,
  name: string,
): Promise<{ allowed: true } | { allowed: false; why: string }> => {
  const source = `
    const { SealedHostStore } = await import(${JSON.stringify(STORE_MODULE_URL)});
    const result = await new SealedHostStore(process.env.T3_SEALED_TEST_STATE_DIR).authorize({
      publicPoint: Buffer.from(process.env.T3_SEALED_TEST_POINT, "base64url"),
      invite: process.env.T3_SEALED_TEST_INVITE,
      name: process.env.T3_SEALED_TEST_NAME,
    });
    process.stdout.write(JSON.stringify(result));
  `;
  const child = NodeChildProcess.spawn(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", source],
    {
      env: {
        ...process.env,
        T3_SEALED_TEST_STATE_DIR: stateDir,
        T3_SEALED_TEST_POINT: point.toString("base64url"),
        T3_SEALED_TEST_INVITE: invite,
        T3_SEALED_TEST_NAME: name,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.once("error", (error) => {
      reject(error);
    });
    child.once("close", (code) => {
      if (code !== 0) {
        reject(new Error(`sealed host child process exited ${String(code)}: ${stderr}`));
      } else {
        try {
          resolve(JSON.parse(stdout) as { allowed: true } | { allowed: false; why: string });
        } catch (error) {
          reject(error);
        }
      }
    });
  });
};

describe("SealedHostStore", () => {
  it("keeps one P-256 identity with a base64url SPKI fingerprint and private state", async () => {
    await withStateDir(async (stateDir) => {
      const store = new SealedHostStore(stateDir);
      const first = await store.identity();
      const second = await new SealedHostStore(stateDir).identity();
      const certificate = new NodeCrypto.X509Certificate(first.certificate);
      const keySpki = NodeCrypto.createPublicKey(first.privateKey).export({
        type: "spki",
        format: "der",
      });
      const certificateSpki = certificate.publicKey.export({ type: "spki", format: "der" });
      const directory = await NodeFSP.stat(NodePath.join(stateDir, "sealed-host"));
      const state = await NodeFSP.stat(NodePath.join(stateDir, "sealed-host", "state.json"));

      expect(first).toEqual(second);
      expect(first.fingerprint).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(first.fingerprint).toBe(
        NodeCrypto.createHash("sha256").update(certificateSpki).digest("base64url"),
      );
      expect(keySpki.equals(certificateSpki)).toBe(true);
      if (NodeFS.constants.O_NOFOLLOW !== undefined) {
        expect(directory.mode & 0o077).toBe(0);
        expect(state.mode & 0o077).toBe(0);
      }
    });
  });

  it("matches desktop invite and approved-key passes, then consumes and revokes the invite", async () => {
    await withStateDir(async (stateDir) => {
      const store = new SealedHostStore(stateDir);
      const first = Buffer.from("tls client hello");
      const invite = await store.issueInvite();
      const point = publicPoint();
      const id = deviceId(point);

      expect(invite).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(await store.allowsDirect(first, sealedHostPreflightPass(first, { invite }))).toBe(
        true,
      );
      expect(
        await store.allowsDirect(
          Buffer.from("different hello"),
          sealedHostPreflightPass(first, { invite }),
        ),
      ).toBe(false);
      expect(await store.authorize({ publicPoint: point, invite, name: "Ann's phone" })).toEqual({
        allowed: true,
      });
      expect(await store.authorize({ publicPoint: point, name: "Ann's phone" })).toEqual({
        allowed: true,
      });
      expect(await store.list()).toEqual([{ id, name: "Ann's phone" }]);
      expect(await store.isApproved(id)).toBe(true);
      expect(await store.allowsDirect(first, sealedHostPreflightPass(first, { invite }))).toBe(
        false,
      );
      expect(
        await store.allowsDirect(first, sealedHostPreflightPass(first, { publicPoint: point })),
      ).toBe(true);

      const otherPoint = publicPoint();
      expect(await store.authorize({ publicPoint: otherPoint, name: "Unknown" })).toEqual({
        allowed: false,
        why: "not_approved",
      });
      expect(await store.authorize({ publicPoint: otherPoint, invite, name: "Other" })).toEqual({
        allowed: false,
        why: "invite_invalid",
      });
      expect(await new SealedHostStore(stateDir).remove(id)).toBe(true);
      expect(await store.remove(id)).toBe(false);
      expect(await store.isApproved(id)).toBe(false);
      expect(await store.authorize({ publicPoint: point, name: "Ann's phone" })).toEqual({
        allowed: false,
        why: "not_approved",
      });
      expect(
        await store.allowsDirect(first, sealedHostPreflightPass(first, { publicPoint: point })),
      ).toBe(false);
    });
  });

  it("expires invites and caps outstanding invites", async () => {
    await withStateDir(async (stateDir) => {
      const store = new SealedHostStore(stateDir);
      const firstInvite = await store.issueInvite();
      for (let index = 1; index < 32; index++) await store.issueInvite();
      await expect(store.issueInvite()).rejects.toThrow("too many active sealed invites");

      const statePath = NodePath.join(stateDir, "sealed-host", "state.json");
      const state = JSON.parse(await NodeFSP.readFile(statePath, "utf8")) as {
        invites: Array<{ expiresAt: number }>;
      };
      state.invites[0]!.expiresAt = 0;
      await NodeFSP.writeFile(statePath, JSON.stringify(state));
      const first = Buffer.from("synthetic sealed hello");
      expect(
        await store.allowsDirect(first, sealedHostPreflightPass(first, { invite: firstInvite })),
      ).toBe(false);
      expect(await store.issueInvite()).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const after = JSON.parse(await NodeFSP.readFile(statePath, "utf8")) as {
        invites: Array<{ expiresAt: number }>;
      };
      expect(after.invites).toHaveLength(32);
      expect(after.invites.every((invite) => invite.expiresAt > 0)).toBe(true);
    });
  });

  it("caps approved devices without consuming the next invite", async () => {
    await withStateDir(async (stateDir) => {
      const store = new SealedHostStore(stateDir);
      // Seed a nearly full store in one write. Exercise the last slot and a
      // refused invitation through the same durable operations as a real host.
      const finalInvite = await store.issueInvite();
      const statePath = NodePath.join(stateDir, "sealed-host", "state.json");
      const state = JSON.parse(await NodeFSP.readFile(statePath, "utf8")) as object;
      const approvals = Array.from({ length: 255 }, (_, index) => {
        const point = publicPoint();
        return {
          id: deviceId(point),
          publicPoint: point.toString("base64url"),
          name: `Device ${index}`,
          createdAt: 1,
        };
      });
      await NodeFSP.writeFile(statePath, JSON.stringify({ ...state, approvals }));
      const finalPoint = publicPoint();
      expect(
        await store.authorize({
          publicPoint: finalPoint,
          invite: finalInvite,
          name: "Last device",
        }),
      ).toEqual({ allowed: true });

      const next = { publicPoint: publicPoint(), invite: await store.issueInvite(), name: "Next" };
      expect(await store.authorize(next)).toEqual({ allowed: false, why: "unavailable" });
      const first = Buffer.from("tls client hello at capacity");
      const pass = sealedHostPreflightPass(first, { invite: next.invite });
      expect(await store.allowsDirect(first, pass)).toBe(true);
      expect(await store.list()).toHaveLength(256);

      expect(await store.remove(deviceId(finalPoint))).toBe(true);
      const restarted = new SealedHostStore(stateDir);
      expect(await restarted.authorize(next)).toEqual({ allowed: true });
      expect(await restarted.allowsDirect(first, pass)).toBe(false);
      expect(await restarted.isApproved(deviceId(next.publicPoint))).toBe(true);
      expect(await restarted.list()).toHaveLength(256);
    });
  });

  it("atomically consumes one invite across separate Node processes", async () => {
    await withStateDir(async (stateDir) => {
      const store = new SealedHostStore(stateDir);
      const invite = await store.issueInvite();
      const results = await Promise.all([
        authorizeInAnotherProcess(stateDir, publicPoint(), invite, "Laptop one"),
        authorizeInAnotherProcess(stateDir, publicPoint(), invite, "Laptop two"),
      ]);

      expect(results.filter((result) => result.allowed)).toHaveLength(1);
      expect(results.filter((result) => !result.allowed)).toEqual([
        { allowed: false, why: "invite_invalid" },
      ]);
      expect(await store.list()).toHaveLength(1);
    });
  });
});
