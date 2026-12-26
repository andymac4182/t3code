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
  // With its server: a new sign-in may use another provider, which must not get this account's tokens.
  let signedOut: { server: ConnectServer; account: ConnectServerAccount } | null = null;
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
    const from = signedOut?.account === current ? signedOut.server : server;
    try {
      const grant = await options.runPromise(
        refreshConnectServerGrant({ server: from, clientId, account: current }),
      );
      const next = { ...current, grant };
      if (signedOut?.account === current) signedOut = { server: from, account: next };
      if (account === current) {
        account = next;
        // The old refresh token stops working soon, so the new one is saved before it is relied on.
        await save();
      }
      return grant.accessToken;
    } catch (error) {
      if (isConnectServerSessionEndedError(error)) {
        if (signedOut?.account === current) signedOut = null;
        if (account === current) await setAccount(null);
        return null;
      }
      if (current.grant.expiresAtMillis > Date.now()) return current.grant.accessToken;
      throw error;
    }
  };

  const refreshCurrent = (): Promise<string | null> => {
    const current = account ?? signedOut?.account;
    if (!current) return Promise.resolve(null);
    if (options.exclusively === undefined || current !== account) return refresh(current);
    return options.exclusively(async (record) => {
      // Another window may have moved to another server, whose tokens must not reach this one.
      const sameServer = record?.server.url === server.url ? record : null;
      const saved = sameServer?.account ?? null;
      if (account !== current) return account?.grant.accessToken ?? null;
      // By the token, because a provider need not give a new refresh token with each one.
      if (saved?.grant.accessToken === current.grant.accessToken) return await refresh(current);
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
      const current = account ?? signedOut?.account;
      if (!current) return null;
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
      signedOut = account === null ? null : { server, account };
      await setAccount(null);
    },
    finishSignOut: async () => {
      const leaving = signedOut;
      signedOut = null;
      if (leaving === null) return;
      await options.runPromise(revokeConnectServerGrant({ ...leaving, clientId }));
    },
  };
}
