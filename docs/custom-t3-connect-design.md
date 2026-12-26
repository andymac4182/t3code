# Custom T3 Connect servers for T3 Code

By andymac4182. As of 26 December 2026.

This works in my fork today. The T3 Code web, Mac and iPhone apps sign in to a T3 Connect server that I run, and use a Mac and a Linux machine through it. I tested that with a local copy of the server and a simulated iPhone. Phone alerts are built and pass automated tests, but none has reached a real phone yet.

I’d like T3 Code itself to support this. T3’s own server stays the default, and the other server’s code stays outside T3’s repo. There are three parts. The first matters most, and T3 could take it alone. The tunnel is optional.

This is unofficial. Neither my fork nor my server, agentuplink, is affiliated with T3 Tools.

## The problem

T3 Connect gives you one account that finds all your machines, from the web, desktop and phone apps. The apps T3 publishes can only use T3’s own server, because its address and Clerk key are set when the apps are built.

You can run T3’s relay yourself today, on Cloudflare with Clerk. You then need your own builds of the apps too.

Other people have asked for the same thing in T3’s Ideas discussions:

- **34300, self-hosted relay:** 14 upvotes. One commenter runs T3 Code on company machines where security won’t approve a third-party relay, so they have no phone or remote access outside SSH.
- **16450, your own sign-in and list of machines:** a commenter maintains a fork with their own sign-in service and relay, and asks whether the stock apps could use a service run outside T3’s repo.
- **40823, a relay without cloudflared:** a commenter asks for a relay address you can set in the official apps, even if the server stays maintained by the community.
- **29728, phone notifications without T3 Connect:** 14 upvotes.

I found no answer from T3 in any of these when I read them on 26 December.

## Where T3 stands today

| Piece                                 | On T3’s main or proposed by T3                                                                                                                | Still missing    |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| Sign-in on the relay and command line | Pull request 65698, opened by a T3 team member on 25 December, adds OpenID Connect. Not merged yet.                                           | Nothing I need   |
| Choosing a server in the apps         | 65698 says it does not add this                                                                                                               | Part 1           |
| Alerts from a server T3 doesn’t run   | Not there                                                                                                                                     | Part 2           |
| A tunnel other than cloudflared       | The relay contract lists a `t3_relay` kind, but nothing on main accepts it. T3 closed its own replacement for cloudflared, 32945, in November | Part 3, optional |

Pull request 34302, opened by TuroYT in November, built a server picker in all three apps first, and made T3’s relay run on an ordinary server. A bot closed it on 11 December because of merge conflicts. T3’s 65698 follows its discovery format and accounts. My work covers only the app and machine side, plus alerts through T3’s relay, and doesn’t bring another relay into T3’s repo. 34302’s relay turns alerts off by default, because pushing to an app needs the credentials of whoever signs that app.

Pull request 62807, a draft from T3, lets machines join an account without a tunnel. It changes the same contract and files, so this would have to fit around it.

In August, T3 answered pull request 6033 by saying that running the relay on a VPS wasn’t something they wanted to take on. This proposal doesn’t ask for that. I run and maintain my own server.

## How it fits together

1. **Link:** a machine running T3 Code links to your server, as it would to T3’s.
2. **Tunnel:** the machine starts a connector, which dials out and keeps a tunnel open. The machine needs no public address.
3. **Sign in:** in an app, you type your server’s address and sign in through your browser.
4. **Connect:** the app lists your machines and opens one through the tunnel, with T3’s existing device-bound credentials.
5. **Alert:** when an agent needs you, the machine encrypts an alert for your phone. Your server and T3’s relay pass it on without being able to read it.

My server follows T3’s own relay contract for steps 1, 2 and 4. The apps need part 1 for step 3, and step 5 needs part 2. Step 2 needs part 3 only where the server doesn’t use Cloudflare tunnels, as mine doesn’t.

## Part 1: your own server at sign-in

**What people see.** Every place that signs in to T3 Connect also offers “Use your own server”. You type an address, check which server the app found, and sign in through the system browser, on that server’s own page or at a separate sign-in provider that it names. The app never sees a password.

**How it’s built.** The web, desktop and mobile apps share one OpenID Connect client in `packages/client-runtime`. It uses the authorization code flow with PKCE and refreshes the sign-in.

**What T3 Code has to support:**

- **A server setting in each app:** a place to type the address, see it later and switch back to T3.
- **Finding the server’s settings:** read them from the address, either in the format 65698 adds or from the server’s own OpenID configuration. Check that they belong to it, and refuse redirects.
- **A way back from the browser in each app:** a callback page on the web, a loopback address on desktop, and a private link scheme on the phone.
- **Sign-ins kept per server:** the server and its tokens are saved as one record, refreshed, and revoked on sign-out. An account counts as different on a different server, and the old server’s machines are cleared.
- **T3’s own services switched off:** Clerk, T3’s tracing and T3’s push registration stay off while another server is in use.
- **Errors that name the server:** so people know whether to ask T3 or whoever runs theirs.
- **A versioned relay contract:** the server says which version it speaks, and the app says so plainly when it can’t use it.

**What the other server has to provide:** T3’s relay contract, and OpenID Connect sign-in with PKCE and refresh, from the server itself or a separate provider. A provider has to give the apps a refresh token and a new ID token at each refresh, or people sign in again whenever one runs out. T3 doesn’t host or support any of it.

**What keeps it safe:**

- **No hidden addresses.** If the server has its own sign-in page, everything has to stay on the address you type. If it uses a separate provider, the app shows both addresses before you sign in. The server then gets only the ID token, and the refresh token is used only with the provider.
- **One server at a time.** The app reloads when you change server, so one server’s tokens can’t reach another.
- **Only typing changes the server.** No link or pairing code can do it.
- **The name is never proof.** The app shows the server’s own name beside its address, never instead of it.
- **Stored sign-ins.** The desktop and phone apps keep tokens encrypted. The web app keeps them in the browser’s local storage.

**What it doesn’t cover.** The command line and linked machines still take the server’s address from environment variables. A saved command line sign-in belongs to one server, so changing that address can’t send it to another. The newer native mobile app (`apps/mobile-nitro`) doesn’t have the sign-in.

## Part 2: phone alerts that only the phone can read

Only T3 can push to T3’s apps, because Apple and Google tie that to T3’s credentials. So this part needs T3’s relay to deliver alerts for servers T3 doesn’t run. I designed it so that T3 learns as little as possible.

### How an alert travels

1. The phone makes a separate key pair and shared secret for each machine. The private keys stay in the phone’s keychain and never leave the device.
2. For each machine, it asks T3’s relay for an address that stands in for its push token. The relay stores the push token and only a hash of each address.
3. It gives each machine linked to your account its own public key, secret and address. A machine takes them only from a device that is signed in to it.
4. When an agent needs you, the machine encrypts an alert with the Web Push standard (RFC 8291). The send time, a one-hour expiry and an id are inside the encrypted text. The machine sends the alert through its own server to T3’s relay.
5. The relay pushes it with a fixed text, “An agent needs your attention”. The iPhone app decrypts it and shows the real one. If it can’t, the fixed text stays. A late or repeated alert arrives silently and says when it was sent.

### What an alert says and does

It shows the thread’s title, the project’s name, and whether the agent needs approval, needs input, finished or failed. It never includes the conversation, code or commands.

Tapping it opens that thread in the app. There’s no approve button on the alert, so a false one can’t approve anything.

### Who can see what

| Who             | Reads the alert | Has the push token | Knows when one was sent |
| --------------- | --------------- | ------------------ | ----------------------- |
| Your machine    | Yes             | No                 | Yes                     |
| Your server     | No              | No                 | Yes                     |
| T3’s relay      | No              | Yes                | Yes                     |
| Apple or Google | No              | Yes                | Yes                     |
| Your phone      | Yes             | Yes                | Yes                     |

T3’s relay also sees the network address of the server that calls it. The server passes on no account or machine name. Every alert is padded to one length, so its size gives nothing away.

### What could go wrong

| Risk                                            | What stops it now                                                                                                                                                                          | Still open                                                                                                              |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Someone reads alerts on the way                 | Encryption to the phone’s key                                                                                                                                                              | A dishonest server could swap that key, because it reaches the machine through the server’s tunnel                      |
| A stranger sends false alerts                   | They need one of the phone’s addresses, and that machine’s public key and secret to show their own text. Each machine has its own set, and removing or unlinking it cancels that set alone | A machine unlinked somewhere other than the phone keeps its set until you next open the phone app, or for up to 90 days |
| Someone floods a phone                          | 60 alerts a minute for each address, and the phone can cancel it                                                                                                                           | If the limiter fails, T3’s relay lets requests through                                                                  |
| Someone fills T3’s relay with addresses         | 30 new ones a minute for each network address, 64 for each phone, and expiry after 90 days                                                                                                 | Nothing proves that the caller is a real T3 app                                                                         |
| An old alert is sent again                      | The encrypted text holds a send time, an expiry and an id. The phone shows a late or repeated alert silently, in place of any earlier copy                                                 | iOS doesn’t let the app hide it completely, and a clock that is an hour wrong marks good alerts as late                 |
| A lost or signed-out phone keeps getting alerts | Signing out deletes the keys and cancels the address. A machine checks that the device is still trusted before each alert                                                                  | A lost phone gets them until you remove it from each machine                                                            |

### Getting alerts through

The machine retries for up to 10 minutes, then gives up. It skips a question you’ve already answered, joins a burst into one alert, and carries on after a restart. Neither relay queues alerts. Apple stops trying after an hour, and Google after five minutes. A phone takes alerts from up to 32 machines. A push is never guaranteed, so the app stays the place to see what’s waiting.

### What I’d add before it went in

None of these three is built yet.

1. **A check on the phone’s key.** Both ends could show a short code to compare, or swap keys while on the same network. That closes the dishonest server gap.
2. **Proof that the caller is a real app.** Apple’s App Attest and Google’s Play Integrity can do this.
3. **An off switch for T3,** and a decision on whether to refuse requests when the limiter fails.

### What T3 has to support

- **On the relay:** three endpoints that need no account, one database table and two rate limits.
- **In the iPhone app:** a notification extension that decrypts the alert, which needs a store release.
- **In the Android app:** the same decryption, which isn’t built yet.
- **On the machine:** encrypting and sending, plus each phone’s choice of which alerts it wants.
- **Over time:** pushing for servers T3 doesn’t run, and handling abuse of those endpoints.

Live Activities aren’t covered.

### A smaller first step

T3 could start with alerts that carry no details at all, only “An agent needs your attention”. That needs the relay endpoints but no keys, encryption or iPhone extension, so most of the risks above go away. The encrypted text could come later.

## Part 3, optional: a tunnel other than cloudflared

**Why it’s optional.** T3 has already said no to something close to this. Pull request 32945 replaced cloudflared with a gateway that T3 ran, to cut the cost of tunnels. T3 closed it on 28 November as not something the project wants to take on. With this part, T3 runs nothing and pays for nothing.

It helps on managed work machines and networks like those in ideas 40823 and 42895, where cloudflared can’t run or can’t connect. A server that uses Cloudflare tunnels doesn’t need it.

As with T3’s server, each machine gets its own hostname. Without Cloudflare tunnels, whoever runs the server sets up one wildcard DNS record and certificate.

**What changes.** T3 Code accepts a link whose tunnel kind is `t3_relay`. It then starts a connector that is already installed on the machine, instead of cloudflared.

**What T3 Code has to support:**

- **A second tunnel kind:** one shared rule for which kinds are accepted, in place of the separate cloudflared checks in the host, web and mobile code.
- **Finding the connector:** from a setting on the machine, or by its name on the machine’s path. T3 Code doesn’t download or update it.
- **Starting it:** the token and a folder for its state go in environment variables, never on the command line. The token is removed from logs.
- **A small event format:** the connector prints one JSON event a line, which is started, connected, disconnected, rejected, origin or heartbeat. Unknown events are ignored, so either side can add more later.
- **Keeping it running:** three missed heartbeats restart it, and a rejected token makes T3 Code ask the relay for a new one. Backoff and recovery are the ones cloudflared already uses.

**What the other server has to provide:** the connector, its updates, and an edge that marks every request it sends through the tunnel.

**What keeps it safe:**

- **The server can’t choose the program.** Its answer picks only the kind of tunnel. The program comes from the machine’s own settings, so a server can’t make a machine run something else.
- **Internet traffic never counts as local.** A tunnel delivers to the machine’s loopback address, so its requests could look local. T3 Code already treats a request with Cloudflare’s header as remote. Another tunnel needs its own mark, T3 Code has to recognise it, and the edge has to strip any copy a client sends.
- **The connector is still a program people install.** It runs with the user’s permissions, as cloudflared does, and T3 has no say in what it does.

## What stays the same

- T3’s server is still the default, with its Clerk sign-in.
- Machines linked to T3 still run cloudflared, with the same supervision.
- T3’s own alerts and Live Activities work as they do now.

One thing does change for everyone: the T3 Connect sign-in buttons ask which server to use, or show a link to use your own.

## What it doesn’t do

- It uses one server at a time, with no preset or locked server for a company.
- A machine that already has its own secure address can’t use it here. It still needs the tunnel.
- A machine has to be unlinked before it moves to another server.
- A machine can’t link itself with nobody there, which containers and build machines would need.
- The connector doesn’t read a machine’s usual proxy setting. It has its own.
- Alerts come only from machines linked to the account, and don’t work on Android.
- The newer native mobile app has no sign-in to another server.
- As with T3’s Cloudflare tunnels, encryption is per hop, so whoever runs the server can read the traffic.

## Security

Each part above says what keeps it safe and what is still open. Two things apply to all of it:

- **You trust whoever runs the server.** T3 Connect isn’t end-to-end encrypted. With my server the tunnel’s TLS ends at the relay, or at a CDN in front of it, so its operator can read the traffic, threads included. The apps should say that plainly.
- **Nobody outside has reviewed this.** The checks so far are my own and automated tests.

## What was tested

| Tested on 26 December, on one Mac                           | How                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Signing in from the web, Mac and iPhone apps                | Against a local copy of my server, with software passkeys, a simulated iPhone and a simulated Face ID                                                                                                                                                                                      |
| Using a Mac and a virtual Linux machine from all three apps | With a practice agent instead of a real one                                                                                                                                                                                                                                                |
| Recovery from relay, tunnel, network and Redis failures     | An automated check with T3 Code’s own host and client library, two people, and no app screens. It passed the 18 lines of my 25-line acceptance list that it covers                                                                                                                         |
| Alert encryption and delivery                               | Automated tests, with a stand-in for Apple                                                                                                                                                                                                                                                 |
| The branch below on its own, from start to finish           | Signing in, linking a Mac and using it from the web, Mac and simulated iPhone apps, against a local copy of my server. Unlinking the machine on the web cut it off. The phone cancelled its alert address when the app was next opened. A stand-in took the place of T3’s relay for alerts |
| Sign-in through a separate provider                         | All three apps, against the relay code from 65698 (commit 3418199d) and a test OpenID provider on another host                                                                                                                                                                             |

**Not tested yet:**

- Anyone signing in to my public server, which is up but unused
- A real iPhone, a real passkey or a real agent in the full run
- Any alert reaching a real phone
- The Android app
- Windows machines
- Commercial sign-in providers such as Entra or Okta
- Linking or using a machine through the relay from 65698, where I tested only sign-in

The sign-in and machine tests were repeated after I brought my fork up to date with T3’s main, and passed. The recovery check is from before that. The alert tests and the last two rows are from the branch linked below. After its latest merge of T3’s main I repeated only the web app’s sign-in and use of a machine, and the automated checks.

## What I’d change before it went in

- **Follow 65698 to the end.** The apps read its settings at `/.well-known/t3-relay` as they were in commit 3418199d. It isn’t merged yet, so the format could still change.
- **Pick the names.** My code now uses neutral ones: a program called `t3-relay-connector`, the headers `x-t3-relay-request` and `x-t3-relay-error`, and the phone sign-in scheme `com.t3tools.t3code.connect`. They are only my suggestions.
- **Drop the Clerk-shaped setting.** Machines currently get my server’s sign-in address through a variable meant for a Clerk key. The settings in 65698 should replace that.

Part 2 lists what I’d add to phone alerts first.

## Size

Lines added, not counting tests and translations. These are from the branch linked below, compared with the T3 main it is based on.

| Part                                         | Lines added |
| -------------------------------------------- | ----------- |
| 1. Your own server at sign-in                | About 2,950 |
| 2. Phone alerts                              | About 2,700 |
| 3. A tunnel other than cloudflared, optional | About 700   |

The code was written with Claude.

## Questions for T3

1. **The apps:** would you take a way to choose a server in the apps, on top of 65698? Would you rather build it yourselves?
2. **The alerts:** would you deliver alerts that your relay can’t read, for servers you don’t run? Would you rather start with alerts that carry no details?
3. **The tunnel:** now that you’ve closed 32945, would you still accept a connector that the owner installs and T3 doesn’t run?
4. **The contract:** can others build against the relay contract, or should we expect it to change without notice?

If the answer to the first is no, the other two parts have little use in T3’s apps, and I’ll keep all of it in my fork.

## Where to look

- My fork: [andymac4182/t3code](https://github.com/andymac4182/t3code)
- The branch with only these three parts: [custom-t3-connect](https://github.com/andymac4182/t3code/tree/custom-t3-connect), and [its changes against T3’s main](https://github.com/pingdotgg/t3code/compare/main...andymac4182:t3code:custom-t3-connect)
- My server: [andymac4182/agentuplink](https://github.com/andymac4182/agentuplink)
- How it runs T3 Connect: [the setup page](https://agentuplink.dev/docs/t3-connect)
