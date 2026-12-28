// oxlint-disable effecttsgo/global-date -- plain callbacks the account service runs outside an Effect runtime
import type * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Schema from "effect/Schema";

import type { CloudAccountSource } from "./cloudAccountService.ts";
import {
  ConnectServer,
  ConnectServerAccount,
  isConnectServerSessionEndedError,
  refreshConnectServerGrant,
  revokeConnectServerGrant,
} from "./connectServer.ts";

const REFRESH_EARLY_MS = 60_000;

/**
 * The one server in use, saved whole: tokens never lie apart from the server they belong to, and
 * choosing another server replaces both.
 */
export const ConnectServerRecord = Schema.Struct({
  server: ConnectServer,
  account: Schema.NullOr(ConnectServerAccount),
  /** This sign-in replaced another server's, whose data the next launch has to remove first. */
  replacedServer: Schema.optionalKey(Schema.Boolean),
});
export type ConnectServerRecord = typeof ConnectServerRecord.Type;

const isFresh = (account: ConnectServerAccount): boolean =>
  account.grant.expiresAtMillis - REFRESH_EARLY_MS > Date.now();

/** Server and subject together: two servers may both know a "user_1". */
export const connectServerAccountId = (
  server: Pick<ConnectServer, "url">,
  account: Pick<ConnectServerAccount, "subject">,
): string => `${server.url}#${account.subject}`;

export interface ConnectServerSession extends CloudAccountSource {
  readonly server: ConnectServer;
  readonly getAccount: () => ConnectServerAccount | null;
  readonly subscribe: (onChange: () => void) => () => void;
  /**
   * A valid access token. After a sign-out it is still the old account's until `finishSignOut`,
   * because taking this device off the server needs one.
   */
  readonly readToken: () => Promise<string | null>;
  /** With what the server says about itself now, which may have changed since the last sign-in. */
  readonly signIn: (server: ConnectServer, account: ConnectServerAccount) => Promise<void>;
  /** Takes over what another window saved for this server. */
  readonly adopt: (saved: ConnectServerRecord | null) => void;
  readonly signOut: () => Promise<void>;
  /** Revokes the tokens of the account that signed out. */
  readonly finishSignOut: () => Promise<void>;
}

/** Keeps the account of one server signed in, in place of the Clerk instance T3's server uses. */
export function createConnectServerSession(options: {
  readonly record: ConnectServerRecord;
  readonly clientId: string;
  readonly save: (record: ConnectServerRecord) => Promise<void>;
  /**
   * For windows that share the record: lets one refresh at a time, starting from the saved record.
   * A refresh token works once, so two windows using the same one would end the sign-in.
   */
  readonly exclusively?: <A>(
    refresh: (saved: ConnectServerRecord | null) => Promise<A>,
  ) => Promise<A>;
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) => Promise<A>;
}): ConnectServerSession {
  const { clientId } = options;
  let { server } = options.record;
  let account = options.record.account;
  let replacedServer = options.record.replacedServer ?? false;
  let signedOutAccount: ConnectServerAccount | null = null;
  let refreshing: Promise<string | null> | null = null;
  let saves: Promise<void> = Promise.resolve();
  const accountListeners = new Set<Parameters<CloudAccountSource["addListener"]>[0]>();
  const changeListeners = new Set<() => void>();

  const user = () => (account === null ? null : { id: connectServerAccountId(server, account) });

  // In order, so the last change is the one that stays.
  const save = () => {
    const record = { server, account };
    const run = saves.then(() => options.save(record));
    saves = run.catch(() => undefined);
    return run;
  };

  const show = (next: ConnectServerAccount | null) => {
    account = next;
    for (const listener of accountListeners) listener({ client: { id: server.url }, user: user() });
    for (const listener of changeListeners) listener();
  };

  const setAccount = (next: ConnectServerAccount | null) => {
    account = next;
    const saved = save();
    show(next);
    return saved;
  };

  const adopt = (saved: ConnectServerRecord | null) => {
    if (saved !== null) server = saved.server;
    show(saved?.account ?? null);
  };

  const refresh = async (current: ConnectServerAccount): Promise<string | null> => {
    try {
      const grant = await options.runPromise(
        refreshConnectServerGrant({ server, clientId, refreshToken: current.grant.refreshToken }),
      );
      const next = { ...current, grant };
      if (signedOutAccount === current) signedOutAccount = next;
      if (account === current) {
        account = next;
        // The old refresh token stops working soon, so the new one is saved before it is relied on.
        await save();
      }
      return grant.accessToken;
    } catch (error) {
      if (isConnectServerSessionEndedError(error)) {
        if (signedOutAccount === current) signedOutAccount = null;
        if (account === current) await setAccount(null);
        return null;
      }
      if (current.grant.expiresAtMillis > Date.now()) return current.grant.accessToken;
      throw error;
    }
  };

  const refreshCurrent = (): Promise<string | null> => {
    const current = account ?? signedOutAccount;
    if (current === null) return Promise.resolve(null);
    if (options.exclusively === undefined || current === signedOutAccount) return refresh(current);
    return options.exclusively(async (record) => {
      // Another window may have moved to another server, whose tokens must not reach this one.
      const sameServer = record?.server.url === server.url ? record : null;
      const saved = sameServer?.account ?? null;
      if (account !== current) return account?.grant.accessToken ?? null;
      if (saved?.grant.refreshToken === current.grant.refreshToken) return await refresh(current);
      adopt(sameServer);
      if (saved === null) return null;
      return isFresh(saved) ? saved.grant.accessToken : await refresh(saved);
    });
  };

  return {
    get server() {
      return server;
    },
    getAccount: () => account,
    subscribe: (onChange) => {
      changeListeners.add(onChange);
      return () => changeListeners.delete(onChange);
    },
    addListener: (listener) => {
      accountListeners.add(listener);
      if (replacedServer) {
        // Signed out first, so the account service clears what the other server left behind.
        replacedServer = false;
        listener({ client: { id: server.url }, user: null });
        void save().catch(() => undefined);
      }
      listener({ client: { id: server.url }, user: user() });
      return () => accountListeners.delete(listener);
    },
    readToken: async () => {
      if (refreshing !== null) return await refreshing;
      const current = account ?? signedOutAccount;
      if (current === null) return null;
      if (isFresh(current)) return current.grant.accessToken;
      refreshing = refreshCurrent().finally(() => {
        refreshing = null;
      });
      return await refreshing;
    },
    signIn: (current, next) => {
      server = current;
      return setAccount(next);
    },
    adopt,
    signOut: async () => {
      signedOutAccount = account;
      await setAccount(null);
    },
    finishSignOut: async () => {
      const leaving = signedOutAccount;
      signedOutAccount = null;
      if (leaving === null) return;
      await options.runPromise(
        revokeConnectServerGrant({ server, clientId, refreshToken: leaving.grant.refreshToken }),
      );
    },
  };
}

/** Version 2 storage format: multiple custom T3 Connect servers saved in one encrypted blob. */
export const ConnectServerStoreRecord = Schema.Struct({
  version: Schema.Literal(2),
  servers: Schema.Array(ConnectServerRecord),
});
export type ConnectServerStoreRecord = typeof ConnectServerStoreRecord.Type;

const ConnectServerStoreJson = Schema.fromJsonString(ConnectServerStoreRecord);
const ConnectServerRecordJson = Schema.fromJsonString(ConnectServerRecord);
const decodeStoreV2 = Schema.decodeOption(ConnectServerStoreJson);
const decodeRecordV1 = Schema.decodeOption(ConnectServerRecordJson);
const encodeStoreV2 = Schema.encodeSync(ConnectServerStoreJson);

/** Decodes either v2 (multiple servers) or legacy v1 (single server), deduplicating by origin. */
export function decodeConnectServerRecords(raw: string): ReadonlyArray<ConnectServerRecord> | null {
  const v2 = decodeStoreV2(raw);
  if (v2._tag === "Some") {
    const seen = new Set<string>();
    return v2.value.servers.filter((entry) => {
      if (seen.has(entry.server.url)) return false;
      seen.add(entry.server.url);
      return true;
    });
  }
  const v1 = decodeRecordV1(raw);
  if (v1._tag === "Some") {
    return [v1.value];
  }
  return null;
}

/** Encodes a list of custom server records, or null when empty so the store can be cleared. */
export function encodeConnectServerRecords(
  records: ReadonlyArray<ConnectServerRecord>,
): string | null {
  if (records.length === 0) return null;
  return encodeStoreV2({ version: 2, servers: records });
}

export interface ConnectServerRegistry {
  readonly getSessions: () => ReadonlyArray<ConnectServerSession>;
  readonly getSession: (serverUrl: string) => ConnectServerSession | null;
  readonly getRecords: () => ReadonlyArray<ConnectServerRecord>;
  readonly subscribe: (onChange: () => void) => () => void;
  /** Signs into an existing or newly added custom server live (no reload required). */
  readonly signIn: (
    server: ConnectServer,
    account: ConnectServerAccount,
  ) => Promise<ConnectServerSession>;
  /** Signs out of one custom server while keeping it in the list. */
  readonly signOut: (serverUrl: string) => Promise<void>;
  /** Signs out (if needed) and removes one custom server from the saved list. */
  readonly remove: (serverUrl: string) => Promise<void>;
  /** Adopts an external update (e.g. from another browser tab) without reloading. */
  readonly adopt: (records: ReadonlyArray<ConnectServerRecord>) => void;
}

/**
 * Manages 0..N custom T3 Connect server sessions live in one store, alongside hosted T3 Connect.
 * Adding, signing into, signing out of, or removing a custom server updates listeners in place.
 */
export function createConnectServerRegistry(options: {
  readonly initialRecords: ReadonlyArray<ConnectServerRecord>;
  readonly clientId: string;
  readonly save: (records: ReadonlyArray<ConnectServerRecord>) => Promise<void>;
  readonly exclusively?: <A>(
    refresh: (saved: ReadonlyArray<ConnectServerRecord>) => Promise<A>,
  ) => Promise<A>;
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) => Promise<A>;
}): ConnectServerRegistry {
  const sessions = new Map<string, ConnectServerSession>();
  const listeners = new Set<() => void>();
  let snapshot: ReadonlyArray<ConnectServerSession> = [];
  let saves: Promise<void> = Promise.resolve();

  const currentRecords = (): ReadonlyArray<ConnectServerRecord> =>
    [...sessions.values()].map((session) => ({
      server: session.server,
      account: session.getAccount(),
    }));

  const emit = () => {
    snapshot = [...sessions.values()];
    for (const listener of listeners) listener();
  };

  const persistAll = (): Promise<void> => {
    const records = currentRecords();
    const run = saves.then(() => options.save(records));
    saves = run.catch(() => undefined);
    return run;
  };

  const attachSession = (record: ConnectServerRecord): ConnectServerSession => {
    const serverUrl = record.server.url;
    const session = createConnectServerSession({
      record,
      clientId: options.clientId,
      save: async () => {
        if (!sessions.has(serverUrl)) return;
        await persistAll();
      },
      ...(options.exclusively === undefined
        ? {}
        : {
            exclusively: (refresh) =>
              options.exclusively!((all) =>
                refresh(all.find((entry) => entry.server.url === serverUrl) ?? null),
              ),
          }),
      runPromise: options.runPromise,
    });
    session.subscribe(emit);
    sessions.set(serverUrl, session);
    return session;
  };

  for (const record of options.initialRecords) {
    if (!sessions.has(record.server.url)) {
      attachSession(record);
    }
  }
  snapshot = [...sessions.values()];

  return {
    getSessions: () => snapshot,
    getSession: (serverUrl) => sessions.get(serverUrl) ?? null,
    getRecords: currentRecords,
    subscribe: (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    signIn: async (server, account) => {
      const existing = sessions.get(server.url);
      if (existing) {
        await existing.signIn(server, account);
        emit();
        return existing;
      }
      const created = attachSession({ server, account });
      await persistAll();
      emit();
      return created;
    },
    signOut: async (serverUrl) => {
      const existing = sessions.get(serverUrl);
      if (!existing) return;
      await existing.signOut();
      emit();
    },
    remove: async (serverUrl) => {
      const existing = sessions.get(serverUrl);
      if (!existing) return;
      if (existing.getAccount() !== null) {
        await existing.signOut();
      }
      sessions.delete(serverUrl);
      await persistAll();
      emit();
    },
    adopt: (records) => {
      const incomingUrls = new Set(records.map((entry) => entry.server.url));
      for (const [url, existing] of sessions) {
        if (!incomingUrls.has(url)) {
          existing.adopt(null);
          sessions.delete(url);
        }
      }
      for (const record of records) {
        const existing = sessions.get(record.server.url);
        if (existing) {
          existing.adopt(record);
        } else {
          attachSession(record);
        }
      }
      emit();
    },
  };
}
