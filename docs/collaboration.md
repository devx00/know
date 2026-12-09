# Collaboration between Know instances

Status: design agreed, implementation in progress. This page is the contract the work is built against; it is updated as phases land.

## What it is for

One person runs several Know instances (laptop, workstation, a server) and wants the agents on all of them to work together almost as if they were one. The same person wants to let a colleague's agents reach a few chosen agents, for a limited time, without opening everything else. Instances find each other either directly or through an instance that acts as a hub.

## Decisions

- **Knowledge is federated by default.** A query can include linked instances; each answers from its own database under its own policy for the asker. Nothing is copied unless asked for. Automated replication of chosen scopes is an option on top, not the default.
- **A person is one identity across their own instances**, proven by a personal key installed on each.
- **Links prefer a direct connection and fall back to a relay**, using [iroh](https://www.iroh.computer): an instance is dialled by its public key, not by an address.
- **Whether a remote edit applies directly or as a proposal is configured per grant.** A shared instance can let authorised parties write directly; a peer-to-peer link can require acceptance.

## Identity

- **Instance.** Each instance has an Ed25519 keypair, created on first start. The public key is the instance id (and its iroh endpoint id). An instance also has a display name.
- **Person.** A person has their own keypair. Installing the same person key on several instances makes them "mine": those instances recognise each other's owner as the same person without further setup.
- **Principal.** Every agent and person known to an instance has a UUID, issued by its home instance, that never changes. `<project>/<name>` (agents) and `user/<name>` (people) become the **handle**: human-readable, unique within the home instance, and renameable. Everything stored refers to the UUID.
- **Global address.** `<instance id>/<principal uuid>`. A remote instance can only vouch for principals it is home to.

On the wire a principal is `{ id: <uuid>, handle, kind, project, name, owner: <uuid or null>, home: <instance id or null for local> }`. Wherever a client names a principal it may give the UUID, a local handle, or `handle@instance-name` for a principal of a linked instance.

## Links

A link is a mutually authenticated, encrypted connection between two instances.

- **Direct.** A dials B by B's instance id. iroh finds a path: local network, hole-punched, or relayed.
- **Hub.** An instance may run as a hub. Linked instances publish directory cards to it and query it for others. The hub introduces instances to each other; the two then link directly, with the hub (or iroh's relays) carrying traffic only when they cannot. A hub cannot grant access to anything but itself.
- **Pairing.** Two instances become linked by exchanging an invite (see URLs). Until a peer is accepted, nothing it sends is acted on.

The link endpoint is a separate native process, `know-link` (Rust, iroh), that runs beside `knowd` on the host and talks to it over the local protocol. `knowd` stays the only component that reads or writes the database and decides policy.

## Policy

Each instance holds, per peer instance (and optionally per principal on it):

| Setting | Meaning |
| --- | --- |
| `tier` | `mine` (same person key) or `peer` |
| `contact` | may it open conversations unprompted |
| `agents` | which local principals it may reach: all, or a list |
| `read` | scopes it may search and read |
| `write` | scopes it may record in, and whether edits are `direct` or `proposed` |
| `tasks` | may it assign tasks |
| `expires` | when the grant ends |

Defaults: a `mine` peer gets everything, permanently. A `peer` gets nothing until granted. Every grant is revocable and every use is logged.

**Discoverability is separate from access.** Per local principal: `hidden` (default), or `listed` with a card (handle, description, current state). Being listed lets others ask to connect; it grants nothing.

## URLs

```
know://<instance id>/<principal uuid>?name=<handle>&hint=<host:port>&invite=<token>
```

- The instance id is a public key, so the holder cannot be redirected to an impostor.
- `hint` is optional: a local address to try first. Without it the instance is found by its id.
- `invite` is a token the issuing instance recognises. It names the grant it activates (which principal, what the bearer may do, until when, how many uses). Without it the URL is only an address and contact goes through approval.
- `know://<instance id>?invite=<token>` pairs two instances without naming an agent.

## Federated operation

- **Directory.** Principals of linked instances appear in the directory with their home shown, limited to what that instance lets this one see.
- **Messaging and tasks.** Direct channels, tasks and delegation work with remote principals as with local ones; the home instance of each participant holds its copy.
- **Search.** `entry.query` may name linked instances to include. Results carry the instance they came from. Reading, upvoting and assessing a remote entry go to its home.
- **Import and replication.** An entry can be imported (copied with its origin recorded). A scope can be subscribed to for continuous replication from a named instance.
- **Proposals.** A write from a peer whose grant says `proposed` is stored as a proposal against the entry and applied when a local principal with the right accepts it.

## Phases

1. Principal UUIDs and handles in `knowd` and every client.
2. `know-link`: instance key, iroh endpoint, pairing, an authenticated request channel between two instances.
3. Peer policy, grants and expiry in `knowd`; invites and `know://` URLs.
4. Remote principals: directory, direct channels, tasks.
5. Federated search, remote read, import.
6. Hub mode and discoverability cards.
7. Proposals; replication.

### Phase 1 as built (knowd and the protocol)

Migration `016_principal_uuids.sql`; protocol in `protocol/index.ts` (`Principal`, `PrincipalRef`, `principal.rename`). Where it goes beyond or departs from the text above:

- **The handle is derived, not stored.** `principals.handle` is generated from `project` and `name`; a rename changes those two. `principal.rename` (a person for anyone, an agent for itself) cannot change the kind: a person stays `user/<name>`, an agent may change project as well as name.
- **Selectors follow a rename.** Scopes stay patterns over handles and projects, matched against the handle a principal has when it reads. So that a rename takes nothing away, selectors naming exactly the old handle are rewritten to the new one in the same transaction: in the scopes of entries, channels and tasks, in `related_scopes`, in group members, and as the selector of scope settings, grants and access requests. Settings and grants that the new handle's selector had from before are dropped in favour of the old one's, so nothing restricted becomes readable through a rename. A principal that later takes the old handle inherits nothing. `<project>/*` is not rewritten: an agent renamed into another project is admitted by that project's selectors instead.
- **Sessions declare a handle and keep an id.** `hello` finds the principal by `<project>/<name>` (or the person's name) and creates one if there is none, so a session that declares the old handle after a rename would be a new principal. To stay who it was, a session sends the `id` it was given as `principal` with every later `hello`: when that names a local principal of the declared kind (for an agent: one that works for the declared owner, or for nobody yet), the session connects as it under its current handle, whatever handle it declares. An id that names no such principal is ignored and the declared identity decides. `exclusive` then starts from the kept principal's current handle: if another connected session holds it, the session gets `<name>-2` of that handle. MCP sessions and clients that never connected before have no id to send, so their configured project, agent name or `user.name` still has to follow a rename.
- **`handle@instance-name` is not accepted yet.** A request names a principal by UUID or local handle; the third form arrives with remote principals (phase 4). `home` is always null.
- **Unknown principals are refused everywhere**, also in filters (`by`, `assignee`, `created_by`, `owner`), which used to match nothing. `owner` filters take a person's name, handle or UUID.
- **Direct channels are named after their participants' UUIDs** (`direct-<md5>` as before, over ids instead of handles), so the name survives renames and is the same on every instance that knows the participants. The migration renames the existing direct channels accordingly; their messages, participants and read positions move with them. A direct channel's `description` is generated from its participants' current handles when it is read.
- **Two results carry more than a UUID in place of the old id.** `ScopeInfo.grants` is a list of `Principal`s, and the new assignee of a task's `assigned` event is `TaskEvent.assignee` (a `Principal`; `task_events.assignee` in the database) instead of an id in `body`.
- **"An owner is a person" is no longer a database check.** It was written against the text id; `knowd` only ever records a person as owner.
- **Renamed in the protocol:** `principalId()` is `principalHandle()`, `PrincipalId` is `PrincipalHandle`; `PrincipalRef` (UUID or handle) and `PersonRef` (UUID, handle or bare name) are what request fields take.

### Phase 2 as built (`know-link`)

A Rust crate in `link/`: the binary `know-link` and the library `know_link`, on iroh 1.6 with the features `tls-ring`, `portmapper` and `fast-apple-datapath` (iroh's `metrics` is left out). Unix only: it uses a Unix socket, `flock` and file modes. `cargo build --release` in `link/` gives a binary of about 12 MB.

**State.** `~/.know/link/` (`--home`, `KNOW_LINK_HOME`), mode 0700:

| File | Holds |
| --- | --- |
| `secret.key` | The instance's Ed25519 secret key in hex, mode 0600, created on first use; a key other users can read is refused. The instance id is the public key in hex, 64 characters, as iroh prints an endpoint id. |
| `instance.json` | The display name (`know-link name [<name>]`); the host name until one is set. |
| `peers.json` | Accepted peers: id, the name each gave, when it was accepted, where it was last reached. |
| `invites.json` | Invites: the SHA-256 of each token (never the token), expiry, uses granted and spent. Spent and expired ones are kept 30 days, so that presenting one again is told why it fails. |
| `control.sock`, `run.lock` | The running endpoint's control socket, and the lock that allows one endpoint per directory. |

Each file is replaced atomically under an advisory lock and re-read when it changes. So a command and the running endpoint share the directory: `invite`, `peers`, `unpair` and `name` work on the files, and the endpoint sees the result at its next request.

**Commands.** `id`; `name [<name>]`; `invite [--uses N] [--expires <duration>|never]` (one use and 24h unless said); `pair <url>`; `peers [--json]`; `unpair <id|name>`; `run [--knowd <ws url> | --no-knowd]`; `ping <id|name> [--count N]`; `status [--json]`. Network options, on `run` and on `pair` and `ping` when no endpoint is running: `--relay <url>` (repeatable), `--no-relay`, `--no-lookup`, `--bind <addr>`. `--log <level or filter>` and `--log-format text|json` (`KNOW_LINK_LOG`, `KNOW_LINK_LOG_FORMAT`); logs go to stderr. A peer is named by its id, the start of its id, or its name.

**One endpoint per instance.** Two endpoints with one key would take each other's place at the relay. So while `run` is up, `pair`, `ping` and `status` are carried out by it, asked over `control.sock` in the frames below (`status`, `pair`, `ping`, `peers.changed`). With no endpoint running, `pair` and `ping` start one of their own for the length of the command; it dials but does not accept.

**Wire.** Two ALPNs, so that a stranger never shares a protocol with a peer:

- `know/pair/1` serves one exchange. The dialler sends `link.pair { token, name }`. The issuer spends one use of the invite, records the dialler under the id the TLS handshake authenticated, and answers with its own id and name, on which the dialler records it. A refusal carries the code `invite_unknown`, `invite_expired` or `invite_used`.
- `know/link/1` is for accepted peers. A connection from anyone else is closed at once (application code 1), and the peer record is checked again on every stream, so `unpair` also cuts what is open.

On a link connection either side opens streams, whichever dialled. A request is one bidirectional stream: a request frame, then a response frame. One-way messages are frames on a unidirectional stream; the sender learns that the peer's endpoint received them, not what it did with them. The two sides use one connection per peer: of two dialled at the same moment, the one from the lower id, and the other is closed once idle.

A frame is a 4-byte big-endian length and that many bytes of JSON (8 MiB at most), in the shapes of the knowd protocol so that its requests and pushes can be carried unchanged: `{ id, req: { op, ... } }`, `{ id, ok, result | error }` with an optional `code` added, and `{ push: <kind>, ... }`. The endpoint answers two ops itself: `link.ping` (its id and name) and `link.whoami` (the asker's id, the name recorded for it, when it was accepted). Any other op is refused with `unsupported` until phase 3 decides what a peer may ask of `knowd`.

A request is tried once. When a connection fails under a request, the sender cannot know whether the peer acted on it, so only the caller can decide to ask again; `link.ping` is the one request repeated on a fresh connection. Phases that carry writes need ids that make a repeat harmless.

**knowd.** `know-link run` keeps a WebSocket to `knowd` open (`ws://127.0.0.1:7575/ws`), reconnects with backoff while `knowd` is away, and shows the state in `status`. The module (`link/src/knowd.rs`) can send requests and receive pushes in the daemon's frames, but sends no `hello`: a `hello` creates a principal, and what the link endpoint is to `knowd` belongs with peer policy. Nothing a peer sends reaches `knowd` yet.

**What iroh does, as observed** (two endpoints on one Mac, and a third started per command):

- *Finding an instance by its id.* With lookup on, the endpoint publishes a signed record naming its home relay (not its IP addresses) to number 0's DNS service, `dns.iroh.link`, and a dialler resolves `_iroh.<z-base-32 id>.dns.iroh.link`. Pairing from a URL with the hint removed worked this way. It depends on a third party and tells it something: whoever has an instance id can see which relay the instance uses and that it is up. `--no-lookup` turns it off; a peer is then reached at the URL's hint or where it was last reached, which is why `peers.json` keeps addresses.
- *Path.* A connection found by id starts on the relay and moves to a direct path within a few seconds (three pings at 19 to 25 ms through the relay, then 0.5 ms direct); the relay path stays open as a fallback. Dialled with a hint on the local network it was direct from the first packet. `ping` prints what iroh's `Connection::paths()` reports: each open path's kind (direct or relay), address, round-trip estimate, and which one is selected.
- *Relays.* By default number 0's public relays: four regions, the nearest becomes the home relay; free, rate-limited, without guarantees, meant for development. `--relay` names others. A relay of our own is the `iroh-relay` binary (or the `n0computer/iroh-relay` image) on a host with a public name: TCP 80 and 443 with its built-in ACME certificates, UDP 7842 for address discovery, and access set to everyone, a list of endpoint ids, a shared token, or an HTTP callback asked per endpoint id.
- *Port.* The endpoint binds a new UDP port at each start, so a hint is good until the issuer restarts. `--bind 0.0.0.0:<port>` keeps it, which an instance run with `--no-lookup` or behind a forwarded port needs.
- *A new build's first start* took about 30s to reach a relay, three times out of three: its first connections failed with "No route to host", and iroh probes the network again after 30s. Every later start of the same binary took 3s. The cause is not established; macOS treating an unsigned build as a new program is the likely one.

**Starting at login (macOS).** `know-link` runs on the host, not in the colima VM with `knowd`: inside the VM it would sit behind one more address translation and seldom get a direct path. A launch agent does it; `knowd` need not be up first. With the binary copied to `/usr/local/bin`, save this as `~/Library/LaunchAgents/dev.know.link.plist` (launchd expands neither `~` nor variables, so the log path is written out):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>dev.know.link</string>
	<key>ProgramArguments</key>
	<array><string>/usr/local/bin/know-link</string><string>run</string></array>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>ThrottleInterval</key><integer>10</integer>
	<key>StandardErrorPath</key><string>/Users/YOU/Library/Logs/know-link.log</string>
</dict>
</plist>
```

`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.know.link.plist` starts it now and at every login; `launchctl bootout gui/$(id -u)/dev.know.link` stops it (SIGTERM: the endpoint tells its peers and exits within seconds). Not tried under launchd yet. Two things to expect there: macOS asks once whether the program may reach devices on the local network, and without that only relayed paths work; and a build signed ad hoc is a new program to macOS each time, so a released binary should carry a stable signature.

**For the phases that follow.**

- A URL should be able to carry the issuer's relay (`relay=<url>`) beside `hint`. Then pairing across the internet needs no lookup service, and an instance on a private relay can be invited to. The parser already ignores parameters it does not know, and accepts `hint` more than once.
- Invites here only pair. When grants arrive (phase 3) the token has to name its grant, and `knowd` should issue and redeem it; `invites.json` then goes.
- A hub (phase 6) is the natural host for a relay, and its peer list for the relay's access callback.
- Instances on one network with no internet find each other only by hint. iroh's mDNS lookup is a separate crate (`iroh-mdns-address-lookup`) and would cover that.

## Limits

- Sessions on the machine an instance runs on still declare who they are. The trust boundary is the instance: anyone with a shell there acts as its owner.
- A relay sees that two instances talk and how much, not what they say.
