# T3 Connect

T3 Connect uses Clerk for cloud identity, except on [another server](#servers-other-than-t3s). The relay manages environment links, bootstrap
credentials, and managed tunnel allocations. Regular HTTP and WebSocket traffic goes directly from
clients to the environment's tunnel hostname—the relay Worker is not in the data path.

The one forwarded exception is automation webhooks
([`HookForwarder.ts`](../../infra/relay/src/hooks/HookForwarder.ts)), which give senders a stable
URL while leaving token/signature verification to the environment and keeping bodies/tokens out of
traces. Opt-in offline holding stores raw webhook requests in a per-link Durable Object
([`HookInboxObject.ts`](../../infra/relay/src/hooks/HookInboxObject.ts)) rather than Queues or
Postgres because held requests need per-link ordering, retry timing, and larger payload limits.

Deployment and Clerk configuration live in the [Connect setup runbook](../operations/02_connect-setup.md).

## The relay is a trusted broker

- **DPoP-bound bootstrap minting.** For a linked user, the relay asks the environment to mint a
  one-time bootstrap credential bound to the client's DPoP key. The client redeems it directly with
  the environment for an [environment session](./04_environment-auth.md). The relay never sees session
  tokens, and a bootstrap credential is useless without the client's proof key.
- **Mutual authentication.** The environment accepts only bounded, replay-guarded relay proofs for
  its own identity, linked user, and operation; the relay verifies signed environment responses
  bound to the request nonce and client proof key so nothing behind the tunnel can impersonate the
  environment ([`CloudLink.ts`](../../apps/server/src/cloud/CloudLink.ts),
  [`EnvironmentConnector.ts`](../../infra/relay/src/environments/EnvironmentConnector.ts)).
- **Mint key rotation uses signed key manifests.** An environment pins the relay's mint key when it
  links, and every relay token names its signing key (`kid`). A manifest is the full list of keys to
  trust, with a generation number, signed by a key the environment already trusts. Environments
  fetch manifests when a token names an unknown key, and on the first token they verify after
  starting and then each day, so an idle environment fetches nothing. They follow each generation in
  order ([`CloudMintKeys.ts`](../../apps/server/src/cloud/CloudMintKeys.ts)). A key
  the newest manifest leaves out stops working, the pinned key included. The relay keeps serving
  every generation so environments that fell behind can catch up.
- **An environment asks before it drops a key.** One that can verify more than one listed key
  tells the relay which ones. The relay answers "not yet", or with the manifest that retires the
  older key for that environment only, which makes the switch gradual. From the moment it sends that
  manifest the relay must sign for that environment with a key the manifest keeps. That is safe even
  if the answer is lost, because the environment still trusts both keys and asks again.
- **Rotating the mint key.** Only server builds with manifest support
  ([`CloudMintKeys.ts`](../../apps/server/src/cloud/CloudMintKeys.ts)) follow a rotation on their
  own, so ship that release first and give users time to update before step 3.
  1. Publish a manifest with the old and new keys, signed by the old key. Builds that do not
     support the new key's algorithm keep it and ignore it, so a post-quantum key can be published
     before every build supports it.
  2. Wait while environments pick it up. Idle ones catch up from the first token the new key signs.
  3. Sign with the new key. This is the update deadline: builds that cannot verify it stop working.
  4. Publish a manifest with only the new key, signed by the new key. Webhooks held in the offline
     inbox are not stranded: the inbox signs each one again when it sends it
     ([`deliveryProof.ts`](../../infra/relay/src/hooks/deliveryProof.ts)).

  Older builds never fetch manifests: from step 3 they reject every relay token, so T3 Connect
  stops working for them. Updating fixes that on its own, because the updated server follows the
  manifests from the key it pinned. Otherwise the user must relink (`t3 connect link`), which pins
  the relay's current key. Relinking does not help once the relay signs only with a post-quantum
  key, since those builds can pin only an Ed25519 one, so they must update.

- **An unknown key means "retry", not "forged".** When a token names a key the environment has not
  discovered yet, webhooks get 503 so the relay retries with the same delivery id, and health and
  mint requests get 500 instead of 401.
- **A stolen mint key works until it is rotated out.** Its holder can sign tokens and manifests.
  Rotating as above retires it, as long as the relay's origin is not also compromised. Relinking
  is the fallback that needs no key the environment already trusts.
- **A link pins the key the relay hands it.** The environment's signed link proof names the
  algorithms it can pin (`mintKeyAlgorithms`), so the relay can return an ML-DSA key where it is
  supported. Once an older key is no longer trusted, new links must pin its successor directly:
  reaching it through a manifest means trusting the old key's signature.
- **Explicit trust assumption & device approval.** DPoP protects an honest exchange, not a
  compromised relay signing key. Enabling `requireConnectDeviceApproval` shifts trust from the relay
  to approved DPoP key thumbprints: untrusted keys mint credentials that cannot be spent until
  someone with `access:write` approves the key, and revoking a key revokes all of its sessions and
  pending credentials. Approving admits a device already signed in to the owner's cloud account
  and returns no credential to the approver, so `access:write` alone is enough, as it is for
  turning the setting off.
- **Key agreement is delegated; signatures are classical.** Connect has no key exchange of its
  own. Confidentiality is the TLS of each network hop: by default the server starts cloudflared
  in its post-quantum mode, which refuses a classical handshake with the edge
  ([`ManagedEndpointRuntime.ts`](../../apps/server/src/cloud/ManagedEndpointRuntime.ts)); a
  `t3_relay` connector chooses its own TLS; and clients and the server's outbound requests use their platform's TLS. Signatures are classical.
  Clients sign DPoP proofs with ES256, so replacing it needs every client and server version to
  follow. Relay and environment JWTs are Ed25519 between the relay and the server. Servers can also
  verify relay tokens signed with ML-DSA-65
  ([`relayJwt.ts`](../../packages/shared/src/relayJwt.ts)), but the relay does not sign with it yet.
  An environment stays exposed to a broken Ed25519 key until a manifest retires that key, not
  from when the ML-DSA one is published. Never serve a manifest with only an ML-DSA key to builds
  that cannot verify it: they follow it and can then verify nothing.
- **Connect sessions never renew on the host.** They last an hour and every new one is minted
  through the relay, so unlinking or account changes cut a device off without the host learning
  about them. A device that wants a route independent of the relay pairs directly instead: over its
  Connect session it asks for a pairing code bound to that session's DPoP key (`bindToSessionKey`),
  so a code read off a plain-HTTP LAN is useless to anyone else, and redeems it on the found
  address. The result is an ordinary renewable pairing the host lists and revokes, and the client
  marks the route `pairedOver: "t3-connect"` so a Connect sign-out or account switch removes it.
- **Linked hosts also listen on private networks.** The tunnel already publishes the host's whole
  HTTP surface, so while T3 Connect is on,
  [`PrivateNetworkListener`](../../apps/server/src/environment/PrivateNetworkListener.ts) serves the
  same port on this machine's LAN and tailnet addresses and nowhere else. On a Linux VM it serves
  only the tailnet: a provider can put other customers on the VM's private network, and not every
  provider answers the metadata check that recognizes a cloud. The server's own host
  stays loopback: session cookies, pairing URLs, and the auth policy follow that value, so widening
  it instead would sign browsers out. An explicit `T3CODE_HOST` turns this off; `T3CODE_LAN=false`
  does not, because every new service is installed with it.
- **Anti-hijack and anti-SSRF rules.** Managed tunnels expose only the server's own loopback HTTP
  origin (ignoring caller-supplied origins). The relay refuses to relink an active environment ID
  under a different key until unlinked, resolves endpoints only from its own managed allocations,
  and never follows redirects on health or mint requests.

- **A request through a tunnel is never local.** Tunnels deliver to the loopback origin, so the
  peer address alone would make public traffic look direct. `isDirectRouteRequest`
  ([`utils.ts`](../../apps/server/src/auth/utils.ts)) rejects any request with the header that
  Cloudflare (`cf-ray`) or a `t3_relay` edge (`x-t3-relay-request`) sets on everything it
  carries. A new kind of tunnel needs such a header there too.

## Tunnel kinds

- **The relay's answer picks the program.** Clients ask for any managed tunnel as
  `cloudflare_tunnel`, because older servers reject a link request that names another kind. The
  runtime config in the relay's answer says what to run: cloudflared for `cloudflare_tunnel`, or the
  relay's own connector for `t3_relay`. Only servers with this support accept a `t3_relay` answer.
- **A `t3_relay` connector reports events, not logs.** It prints one JSON object a line on stdout
  ([`RelayConnector.ts`](../../apps/server/src/cloud/RelayConnector.ts)). Unknown events are
  ignored, so it can add some without a T3 Code release, and its stderr is only copied to the relay
  client log. It retries lost connections itself. T3 Code asks the relay for a new token on any
  `rejected` event, and restarts the connector when it exits or misses three heartbeats in a row.
- **Its device key outlives the process.** The connector keeps it in `relay-connector` under the
  server's state directory.

## Link, allocation, and tunnel lifetimes

- CLI authorization, desired exposure, and a running connector have separate lifetimes: linking can
  record intent while stopped, and logout revokes cloud credentials without uninstalling the
  background service.
- Normal CLI shutdown releases its paid tunnel while keeping the hostname reservation and allocation
  record (so the environment shows offline rather than unauthorized). Client-installed links and
  update handoffs retain the tunnel across shutdown so updates do not pay DNS/routing propagation
  delay.
- Every allocation mutation bumps its `generation`. Unlink commits authorization revocation before
  external teardown, and release/reclamation lock on the claimed generation so delayed cleanup never
  deletes a tunnel reused by a concurrent restart or relink
  ([`ManagedEndpointProvider.ts`](../../infra/relay/src/environments/ManagedEndpointProvider.ts)).
- Idle tunnel reclamation deletes only tunnels whose host has registered recovery (and never
  unallocated orphans) so hosts that cannot self-heal are left alone.

## Host requests

`t3 connect --for <email>` lets a host wait for approval after the CLI exits. The usual device
grant expires too soon for unattended setup and would sign the host into the account.

The relay matches a verified account address and binds approval to the host key the user saw.
The displayed code helps the user identify the machine. It grants no access. The relay consumes
the approval once, before the normal link operation. If that attempt fails, the user must approve
a new request. This keeps a past approval from restoring a link after the user removes it.

Postgres caches verified address digests across Worker isolates for listing requests. A removed
address can briefly show a request, so approve and reject always check Clerk again.

A rejection, cancellation or early expiry must not refund the network’s daily budget. The relay
uses a recipient-specific HMAC of the IPv4 address or IPv6 /64 so it can count repeat requests
without storing the IP or identifying the same network across accounts. At capacity, a new
request displaces the oldest pending request from the largest group, counting the arrival and
breaking ties against its own group. This keeps one network from reserving every slot. Many
distinct networks can still displace each other.

## T3 Chat plan cap link

T3 Chat uses WorkOS rather than Clerk, so accounts link by user consent via a shared secret. T3 Chat
owns the link and plan state; the relay stores no copy and queries T3 Chat only when an account hits
its default cap for a new environment, failing closed to the default cap without disrupting existing
slots.

## Servers other than T3's

A client can use a T3 Connect server the user names
([`connectServer.ts`](../../packages/client-runtime/src/relay/connectServer.ts)), and Clerk is not
involved. The server signs people in itself or leaves that to an OpenID Connect provider.

- **With its own sign-in page, one origin is everything.** The server describes it in
  `/.well-known/openid-configuration`, with a `t3_connect` block. The typed address is the relay URL,
  the OAuth issuer and the token audience. Every endpoint must stay on it and no redirect is followed,
  so the host the user reads before signing in is the only one that ever sees their tokens. The
  server's own name is not proof of anything: show it beside the host, never in its place.
- **With a provider, the user reads both hosts.** The server names the issuer and one client ID for
  all apps in `/.well-known/t3-relay`, in the format of
  [#65698](https://github.com/pingdotgg/t3code/pull/65698) at `3418199dc0e1`. The provider's own
  discovery document names its endpoints, which may be on other hosts, so when the sign-in page is not
  on the issuer's host the user reads that one too. The server gets the ID token as the bearer. The
  provider's access and refresh tokens never go to the server.
- **With a provider, the sign-in lasts as long as the provider renews the ID token.** A refresh that
  brings none, or one for another account, ends it. The account is `oidc:<issuer>|<sub>`, the relay's
  own name for it, because a linked machine reports its owner that way.
- **The choice is settled at launch.** The relay client, Clerk and push registration all take their
  server when they start, so changing server saves one record and reloads the app. The server and
  its tokens are that one record, which is why a token can never be read for another server.
- **An account ID includes its server.** Two servers can both know a `user_1`; without the origin in
  the ID, moving between them would look like the same account and keep the other one's environments.
- **Pushes need the app publisher's Apple and Firebase credentials**, so another server usually has
  none and says so with `t3_connect.push_notifications` in its discovery document. The app then starts
  no Live Activity, because only a push can update one. The widget still works: the app reads it a
  snapshot whenever it opens.
- **Only the user's typing changes the server.** No link, pairing code or environment can, because a
  changed server is asked for every credential from then on.
- **Windows and tabs share one sign-in.** A refresh token works once, so the web and desktop apps
  refresh under a browser lock and first read what another window saved. A server change in one
  window reloads the others.
- **Each app gets its answer differently.** The phone has its own scheme, the web app a page at
  `/connect/callback` (a T3 Code server answers `/oauth` itself), and the desktop app a loopback
  listener, because the user's own browser signs in there. A provider must have these addresses
  registered ([setup](../operations/02_connect-setup.md#sign-in-provider-for-another-server)). Only the desktop app and the phone keep
  the tokens encrypted; a browser tab has `localStorage`, as with any site.

## Sealed alerts

Only the holder of an app's Apple and Firebase credentials can push to it, so another T3 Connect
server cannot alert T3's app by itself. The relay delivers for it without learning what the alert
says. The iPhone app opens them. The Android app and `apps/mobile-nitro` do not yet.

```text
machine -- sealed --> its T3 Connect server -- sealed --> T3's relay -- sealed --> Apple/Google --> phone
```

- **Only the two ends can read one.** The phone makes a key pair for each machine and gives it the
  public half over the connection they already have. The machine encrypts with it
  ([`sealedPush.ts`](../../packages/shared/src/sealedPush.ts), Web Push's RFC 8291). Every alert is
  padded to one size. A server in between still sees when one is sent and to which address.
- **The iPhone app opens it in a notification service extension.** The private keys are in the keychain
  group that [`modules/t3-sealed-alerts`](../../apps/mobile/modules/t3-sealed-alerts) shares with it.
  [`withSealedAlertsExtension.cjs`](../../apps/mobile/plugins/withSealedAlertsExtension.cjs) adds the
  target, and [`sealedAlertsSetup.ts`](../../apps/mobile/src/features/agent-awareness/sealedAlertsSetup.ts)
  gets the address and tells each machine.
- **The user's server names the relay** as `t3_connect.sealed_push_gateway` in its discovery document.
  The phone uses it only when it is the relay the app was built with, since no other can push to it.
- **An address stands in for the push token.** The phone gets one from the relay for each machine, and can
  cancel it. Holding it allows sealed alerts to that phone and nothing else.
  The relay keeps only its hash, with the push token and no account.
- **The machine decides what is worth an alert.** A phone sends `server.setSealedAlerts` its key,
  address and choices, and [`SealedAlerts.ts`](../../apps/server/src/relay/SealedAlerts.ts) follows
  the same thread states that activity publishing does, whether or not that is on. Several alerts due
  at once go out as one. A failed one is retried for ten minutes, and dropped sooner if the thread
  moves on.
- **An alert sent again is not news.** Whoever carries an alert can keep it and send it later. Its
  time, expiry and id are inside the encrypted text, and the phone remembers the ids it has judged. A
  late or repeated one arrives without a sound or a banner, says when it was sent, and replaces the
  copy already in Notification Center. iOS lets an extension drop an alert entirely only with
  Apple's filtering entitlement, which the app does not have. The relay also asks Apple not to keep a
  push past the hour that an alert is news. A phone or machine whose clock is an hour wrong marks
  good alerts as late.
- **Removing a machine ends its alerts, and only its own.** When a machine is removed from the phone,
  or unlinked from the account anywhere, the phone deletes that machine's keys and cancels its address.
  The phone finds out about an unlink when it next lists the account's machines, which it does each
  time the app opens. Only a machine on that list gets an address, so one paired directly and never
  linked to this account does not alert the phone. Until the relay can be reached to cancel it,
  an alert from there shows only the relay's text. An alert must also name the machine whose key
  opened it, so no machine can pose as another.
- **A phone takes alerts from 32 machines.** The relay keeps 64 addresses for a phone and drops the
  oldest, and the phone holds two for a machine while it replaces one. Machines past that stay quiet.
- **Removing a device ends its alerts.** The machine checks that a phone is still trusted each time
  it sends.
- **Watch `t3_sealed_alerts_total`.** Its `outcome` is `delivered`, `failed` or `rate_limited` (both
  retried), `address_gone`, `bad_key`, `unsupported` (the T3 Connect server cannot pass alerts on),
  `link_rejected`, `expired` or `dropped`. `t3_sealed_alert_delay` is how long a delivered one took.
- **An address is a secret.** It travels in request bodies, never in a URL, where traces would keep it.
- **`410` is final.** Whoever sent the alert forgets the address. `429` and `500` can be retried.
- **The relay writes the visible text**, "An agent needs your attention". iOS shows it when the app
  cannot open the alert, so it must never depend on the sealed part.

## Sealed connections

With `sealedConnections` set to `on` or `only`, the host's relay connector also takes connections that the relay carries and cannot read: TLS 1.3 to the host's own key, inside a WebSocket. The protocol and its limits are agentuplink's (`docs/end-to-end-encryption.md` there). It is off by default, needs a [`t3_relay`](#servers-other-than-t3s) connector that knows it, and nobody outside has reviewed it yet. Only the desktop app speaks it so far: a web page comes from a server and cannot keep a promise about its own code.

- **The link is the only proof of the host's key.** `agentuplink-sealed-0://HOST/KEY.SECRET#token=CODE` lets one device in at the connector and pairs it with T3. It is made on the host and refused over the relay, which would read it.
- **There is no way back.** A sealed environment has its sealed route and no other. Pairing it replaces the routes it had, `EnvironmentRegistry.register` refuses any other, and learned addresses are ignored. Its saved address is `https://HOST.sealed.invalid/`, so code that misses the rule, or an older app, reaches nothing. Do not add a "continue anyway".
- **`packages/client-runtime` never sees the encryption.** `SealedMachineGateway` gives it a loopback address, as SSH does. In the desktop app that is `apps/desktop/src/sealed/`, in the main process. The device's key lies with the connection's credential, which the system's keychain protects.
- **The old way stays open with `on`**, so the host then asks for approval of every new device there, whatever `requireConnectDeviceApproval` says. With `only` the relay's own requests are refused too, and T3 Connect shows the host as offline. A connector too old for `only` is stopped, not run without it.
- **A lost device has two entries**: its key at the connector, and its T3 session under authorized clients, which with `on` still works the old way.

## OAuth traps

- Interactive clients use Clerk session-template JWTs; the headless CLI uses a public PKCE OAuth
  client with no secret. The relay must accept both.
- Loopback CLI login starts on the hosted `/connect` page so sign-in finishes before Clerk's
  authorize endpoint (going straight to authorize drops parameters across sign-in redirects).
- SSH and headless sessions use Clerk's OAuth device authorization grant directly against Clerk's
  token endpoint, which must stay enabled on the CLI OAuth application.
