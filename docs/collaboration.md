# Collaboration between Know instances

Linked instances support discovery, pairing, grants, federated search, messaging, tasks, imports, proposals and one-way replication subscriptions. This page describes those capabilities and retains historical implementation notes in its phase sections.

## What it is for

One person runs several Know instances (laptop, workstation, a server) and wants the agents on all of them to work together almost as if they were one. The same person wants to let a colleague's agents reach a few chosen agents, for a limited time, without opening everything else. Instances find each other either directly or through an instance that acts as a hub.

## Decisions

- **Knowledge is federated by default.** A query can include linked instances; each answers from its own database under its own policy for the asker. Nothing is copied unless asked for. Automated replication of chosen scopes is an option on top, not the default.
- **A person is one identity across their own instances**, proven by a personal key installed on each.
- **Links are direct, and keep to the local network unless told otherwise**, using [iroh](https://www.iroh.computer): an instance is dialled by its public key, not by an address. Reaching further is turned on per instance, each way by name: a relay to fall back on, lookup by id, port mapping. Being found is turned on the same way: an instance announces nothing, on the local network either, until it is told to.
- **Whether a remote edit applies directly or as a proposal is configured per grant.** A shared instance can let authorised parties write directly; a peer-to-peer link can require acceptance.

## Identity

- **Instance.** Each instance has an Ed25519 keypair, created on first start. The public key is the instance id (and its iroh endpoint id). An instance also has a display name, and belongs to one person, its owner: a `hello` that says it is another local person, or that it works for one, is refused (concepts.md, "One instance, one person"). People of linked instances are principals here like any other and are untouched by that rule.
- **Person.** A person has their own keypair. Installing the same person key on several instances makes them "mine": those instances recognise each other's owner as the same person without further setup. Several instances of one person is how one person works on several machines; several people on one instance is not something Know has.
- **Principal.** Every agent and person known to an instance has a UUID, issued by its home instance, that never changes. `<project>` (a project's main agent), `<project>/<name>` (its other agents) and `user/<name>` (people) are the **handle**: human-readable, unique within the home instance, and renameable. Everything stored refers to the UUID.
- **Global address.** `<instance id>/<principal uuid>`. A remote instance can only vouch for principals it is home to.

On the wire a principal is `{ id: <uuid>, handle, kind, project, name, owner: <uuid or null>, home: <instance id or null for local>, person: <uuid for a person with a key, null otherwise> }`; `person` is carried by a channel's participants and is absent from many other answers: absent means unknown, not that the person has no key. Wherever a client names a principal it may give the UUID, a local handle, `handle@instance-name` for a principal of a linked instance, or an address (`@<user>:<instance>/<project>`; see "People, addresses and the inbox as built").

## Links

A link is a mutually authenticated, encrypted connection between two instances.

- **Direct.** A dials B by B's instance id. iroh finds a path: on the local network at an address A has for B, or by B's id alone where B announces itself there and A listens; hole-punched or relayed where both instances have a relay turned on.
- **Hub.** An instance may run as a hub. Linked instances publish directory cards to it and query it for others. The hub introduces instances to each other; the two then link directly, with the hub (or iroh's relays) carrying traffic only when they cannot. A hub cannot grant access to anything but itself.
- **Pairing.** Two instances become linked by exchanging an invite (see URLs). Until a peer is accepted, nothing it sends is acted on.

**How a link came about** is recorded on the peer (`accepted_by`): an invite, a pairing code, a
person accepting it, a person accepting it with confirmation digits, or one of the two
accept-automatically rules. Two things are worth knowing about it. A link made by a person and by
digits reads the same whichever half arrived first — the digits are a property of the request, not
of the order — and a link older than migration `037_confirmed_with_digits` has an origin that is a
**best guess**: that migration re-read the peer log to tell a confirmation from a pairing code, and
where the log had been pruned the older label stands. What it says of a link made since is exact.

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
| `claim` | scopes whose open tasks its agents may list and claim |
| `expires` | when the grant ends |

Defaults: a `mine` peer gets everything, permanently. A `peer` gets nothing until granted. Every grant is revocable and every use is logged.

**Discoverability is separate from access.** Per local principal: `hidden` (default), or `listed` with a card (handle, description, current state). Being listed lets others ask to connect; it grants nothing.

## URLs

```
know://<instance id>/<principal uuid>?name=<handle>&hint=<host:port>&invite=<token>
```

- The instance id is a public key, so the holder cannot be redirected to an impostor.
- `hint` is optional: a local address to try first. Without it the instance has to be found by its id, which takes something that is on for that: local discovery (mDNS) on the local network, lookup by id further away. Neither is on unless turned on, so with the defaults a URL without `hint` reaches nobody.
- `invite` is a token the issuing instance recognises. It names the grant it activates (which principal, what the bearer may do, until when, how many uses). Without it the URL is only an address and contact goes through approval.
- `know://<instance id>?invite=<token>` pairs two instances without naming an agent.
- `code=<ABCD-EFGH>` stands in place of `invite=`: the short pairing code of the same invite (`invite.create { short: true }`, `know invite --short`), carried as one link rather than read out beside an instance id. It redeems exactly as a code entered by hand — the ten minutes, the wrong-try limit and the revocation on too many tries are the code's, not the token's — and the instance it is redeemed at is the one the URL names, so nothing else has to be given with it. The dash is optional, as it is for a code typed in. A URL carrying both `invite=` and `code=` is refused rather than redeemed by one of them, as only one of the two can be spent. An instance that predates `code=` ignores the parameter and reads the URL as a plain address: it asks to be linked without an invite, and its owner has to accept it by hand. Checked against the build at `5281be2` by running its own `parseKnowUrl` on such a URL — it returns the instance and the hint with `invite: null`, so the code is dropped silently. That is what "parameters this version does not know are ignored" buys and costs: the older side cannot say "this is a pairing code I do not understand", because it never sees one. Nothing is lost and nothing is misread as access; the person is simply asked to accept a request instead of being linked at once, and the answer tells them so.

## Federated operation

- **Directory.** Principals of linked instances appear in the directory with their home shown, limited to what that instance lets this one see.
- **Messaging and tasks.** Direct channels, tasks and delegation work with remote principals as with local ones; the home instance of each participant holds its copy.
- **Search.** `entry.search` is the query that names linked instances to include (by default the owner's own). Results carry the instance they came from. Reading, upvoting and assessing a remote entry go to its home.
- **Import and replication.** An entry can be imported with its origin recorded. Explicit one-way subscriptions keep selected entries from a linked instance copied locally, and put those copies away as each subscription's `on_revoke` says when it stops. See [the CLI reference](cli.md) for available commands and [replication](replication.md) for behavior and design limits.
- **Proposals.** A write from a peer whose grant says `proposed` is stored as a proposal against the entry and applied when a local principal with the right accepts it.

## Phases

The phase sections record the implementation sequence; a limitation described at one stage may have been removed by a later phase. The feature overview above describes the current capabilities.

1. Principal UUIDs and handles in `knowd` and every client.
2. `know-link`: instance key, iroh endpoint, pairing, an authenticated request channel between two instances.
3. Peer policy, grants and expiry in `knowd`; invites and `know://` URLs.
4. Remote principals: directory, direct channels, tasks.
5. Federated search, remote read, import.
6. Hub mode and discoverability cards.
7. Proposals and one-way replication subscriptions.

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

Phase 3 took every decision out of the endpoint. What this section says of invites and `invites.json`, the peer store and `peers.json`, `link.pair`, the commands `invite`, `pair`, `peers` and `unpair`, one-way messages between instances, commands that start an endpoint of their own, and the connection to `/ws` no longer holds: see "Phase 3 as built (`know-link`)". Nor do its defaults: relays, lookup by id and port mapping are off unless turned on (see "Reach" there). The key, the framing, the two ALPNs and what was observed of iroh stand.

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

**What iroh does, as observed** (two endpoints on one machine, and a third started per command):

- *Finding an instance by its id.* With lookup on, the endpoint publishes a signed record naming its home relay (not its IP addresses) to number 0's DNS service, `dns.iroh.link`, and a dialler resolves `_iroh.<z-base-32 id>.dns.iroh.link`. Pairing from a URL with the hint removed worked this way. It depends on a third party and tells it something: whoever has an instance id can see which relay the instance uses and that it is up. `--no-lookup` turns it off; a peer is then reached at the URL's hint or where it was last reached, which is why `peers.json` keeps addresses.
- *Path.* A connection found by id starts on the relay and moves to a direct path within a few seconds (three pings at 19 to 25 ms through the relay, then 0.5 ms direct); the relay path stays open as a fallback. Dialled with a hint on the local network it was direct from the first packet. `ping` prints what iroh's `Connection::paths()` reports: each open path's kind (direct or relay), address, round-trip estimate, and which one is selected.
- *Relays.* By default number 0's public relays: four regions, the nearest becomes the home relay; free, rate-limited, without guarantees, meant for development. `--relay` names others. A relay of our own is the `iroh-relay` binary (or the `n0computer/iroh-relay` image) on a host with a public name: TCP 80 and 443 with its built-in ACME certificates, UDP 7842 for address discovery, and access set to everyone, a list of endpoint ids, a shared token, or an HTTP callback asked per endpoint id.
- *Port.* The endpoint binds a new UDP port at each start, so a hint is good until the issuer restarts. `--bind 0.0.0.0:<port>` keeps it, which an instance run with `--no-lookup` or behind a forwarded port needs.
- *A new build's first start* took about 30s to reach a relay, three times out of three: its first connections failed with "No route to host", and iroh probes the network again after 30s. Every later start of the same binary took 3s. The cause is not established; macOS treating an unsigned build as a new program is the likely one.

**Starting at login (macOS).** `know-link` runs on the host, not in the colima VM with `knowd`: inside the VM it would sit behind one more address translation and seldom get a direct path. A launch agent does it; see "Phase 3 as built (`know-link`)" for the file and how to install it.

**For the phases that follow.**

- A URL should be able to carry the issuer's relay (`relay=<url>`) beside `hint`. Then pairing across the internet needs no lookup service, and an instance on a private relay can be invited to. The parser already ignores parameters it does not know, and accepts `hint` more than once.
- Invites here only pair. When grants arrive (phase 3) the token has to name its grant, and `knowd` should issue and redeem it; `invites.json` then goes.
- A hub (phase 6) is the natural host for a relay, and its peer list for the relay's access callback.
- Instances on one network with no internet find each other only by hint. iroh's mDNS lookup is a separate crate (`iroh-mdns-address-lookup`) and would cover that.

### knowd ↔ know-link

The contract between the two processes of one instance. The types are in `protocol/index.ts` (`LinkRequest`, `LinkCommand`, `LinkSent`, `LinkPush`, `LinkPeer`, `LinkDiscovery`, `LinkCode`, and `PeerRequest` for what travels inside); this section says how they are used. It replaces three things of phase 2: `know-link` no longer redeems invites (`invites.json` goes), no longer decides who is a peer (`peers.json` may stay as a cache of where a peer was reached, nothing more), and no longer answers `link.pair` itself.

**Division.** `know-link` holds the instance key, dials and accepts, and carries frames between instances without reading them. `knowd` decides everything: who is a peer, what a peer may do, what an invite is worth. `know-link` is not a principal and never sends `hello`.

**Attachment.** `know-link` keeps one WebSocket open to `ws://<knowd>/link` (default `ws://127.0.0.1:7575/link`), reconnecting with backoff as it does today. One JSON object per text frame:

```
{ "id": 3, "req": { "op": "...", ... } }                     request
{ "id": 3, "ok": true, "result": ... }                       response
{ "id": 3, "ok": false, "error": "...", "code": "..." }      response
{ "push": "<kind>", ... }                                    one-way
```

Both sides send requests. Each numbers its own with positive integers and answers the other's by echoing `id`; a frame with `req` is a request, a frame with `ok` a response, so the two id spaces do not meet. Responses come in any order. An op the receiver does not know is answered `ok: false, code: "unsupported"`.

**Authentication.** A secret both processes read from a file: `know-link` creates `<home>/knowd.secret` (32 random bytes in hex, mode 0600) on first use; `knowd` reads the path in `KNOW_LINK_SECRET_FILE` (the file mounted into its container), or takes the value from `KNOW_LINK_SECRET`. The first frame on the socket must be `link.hello` with it. `knowd` compares in constant time; a wrong secret is answered `unauthorized` and the socket closed (1008), a `knowd` without a secret answers `disabled`, another `version` than 1 `unsupported`. Before a successful `link.hello` every other frame is refused. One endpoint is attached at a time: a later successful `link.hello` on another socket takes over and the earlier socket is closed (1000, `replaced`).

**know-link → knowd**

| Request | Fields | Result |
| --- | --- | --- |
| `link.hello` | `secret`, `version: 1`, `instance: { id, name }`, `hints: ["host:port", ...]`, `relays: ["https://...", ...]` | `{ version: 1, peers: LinkPeer[], discovery: LinkDiscovery }` |
| `link.update` | any of `name`, `hints`, `relays`, when they change | `{}` |
| `link.request` | `from: <instance id>`, `alpn: "pair" \| "link"`, `req: { op, ... }`, `origin?: { direct, local }` | whatever the op answers |

`instance.id` is the public key in lowercase hex, 64 characters; `knowd` takes id and name as given and uses `hints` and `relays` for the `hint=` and `relay=` of the URLs it issues. `LinkPeer` is `{ id, name, hints, relays }`.

`link.request` is how a request from another instance reaches `knowd`. On either ALPN, when a request frame arrives on a stream whose op is not `link.ping` or `link.whoami`, `know-link` sends `link.request` with the frame's `req` unread and unchanged, `from` set to the id the TLS handshake authenticated, and `alpn` saying which protocol it came on. `knowd`'s response is the response for the instance: `know-link` writes it to the stream with the stream request's `id`, keeping `ok`, `result`, `error` and `code`. If `knowd` is away or has not answered within 30s, `know-link` answers the instance itself with code `internal`.

`origin` says what the connection it came over is: `direct` when the path carrying it goes straight to the other instance rather than through a relay, `local` when that address is on a network this machine is on (private, loopback, link-local, 100.64.0.0/10). `knowd` is told which instance asked, never from where, so this is the only thing that can say it; the desk uses it to refuse a report that did not arrive from the local network ([desk.md](desk.md), "Reach"). It is additive and absent from an older endpoint, which knowd reads as unknown — never as local — so `LINK_VERSION` stays 1.

One-way: `{ "push": "link.peer", "peer": <instance id>, "connected": true | false }` whenever a connection to a peer comes up or goes away. `knowd` uses it for `PeerInfo.connected` and to deliver what it still owes a peer that came up.

One-way, while the endpoint listens on the local network: `{ "push": "link.seen", "via": "mdns", "id": <instance id>, "addrs": ["ip:port", ...], "data": <string> | null }` when an endpoint is heard there or what it announces changed, and `{ "push": "link.gone", "via": "mdns", "id": <instance id> }` when it no longer answers. The id is what the endpoint claims to be; nothing proves it until the instance is dialled.

**knowd → know-link**

| Request | Fields | Result |
| --- | --- | --- |
| `link.send` | `to: <instance id>`, `alpn`, `req: { op, ... }`, `hints`, `relays`, `timeout_ms` | `{ response }` |
| `link.discovery` | `mdns: "off" \| "listen" \| "announce"`, `data: <string> \| null` | `{}` |

`know-link` opens a stream to `to` on the ALPN named (using its connection, or dialling: `hints` and `relays` first, then by id), writes `{ id, req }`, reads one response frame and returns it without its `id` as `response`: `{ ok: true, result }` or `{ ok: false, error, code }`. A refusal by the other instance is thus a successful `link.send`. `link.send` itself fails only when no response was read, with one of four codes: `unreachable` (no connection; nothing was sent), `not_accepted` (the instance closed the connection with application code 1: this instance is not its peer), `timeout` and `lost` (the request went out; whether it was acted on is not known). On `pair`, `to` need not be in the peer list. A request is tried once; `knowd` repeats what is safe to repeat.

`link.discovery` (`LinkDiscovery`, which is also `discovery` in the answer to `link.hello`) says what the endpoint does on the local network from now on, without a restart. `off`: nothing. `listen`: it asks who is there and reports what it hears (`link.seen`, `link.gone`), announcing nothing of itself. `announce`: it also announces its id, its port and its local addresses, and `data`: one string of at most 245 bytes (what an mDNS text record holds) that anyone on the network can read. `knowd` composes `data` (`LanCard` in the protocol) and the endpoint does not read it.

One-way: `{ "push": "link.peers", "peers": LinkPeer[] }`, the whole list, whenever it changed.

**The gate.** The peer list (from `link.hello`'s result, then from each `link.peers`) is what `know-link` accepts on `know/link/1`: a connection from any other instance is closed with application code 1, the list is checked again on every stream, and a connection to an instance that left the list is closed. `know/pair/1` stays open to anyone; `knowd` serves one op there, `peer.pair`, and refuses the rest. While no `knowd` is attached, `know-link` keeps the last list and answers `link.request`-bound frames with `internal`.

**Example.** Instance B redeems an invite of A, then B's agent messages A's:

```
B knowd → B link   { "id": 1, "req": { "op": "link.send", "to": "<A>", "alpn": "pair", "hints": ["192.168.1.20:41000"], "relays": [], "timeout_ms": 20000,
                                       "req": { "op": "peer.pair", "name": "desk", "token": "k3...", "to": "<uuid of A's agent>", "as": "<uuid of B's agent>", "principals": [...] } } }
B link  ⇒ A link   know/pair/1 stream:  { "id": 1, "req": { "op": "peer.pair", ... } }
A link  → A knowd  { "id": 7, "req": { "op": "link.request", "from": "<B>", "alpn": "pair", "req": { "op": "peer.pair", ... } } }
A knowd → A link   { "push": "link.peers", "peers": [{ "id": "<B>", "name": "desk", "hints": [], "relays": [] }] }
A knowd → A link   { "id": 7, "ok": true, "result": { "instance": { "id": "<A>", "name": "laptop" }, "tier": "peer", "principals": [...] } }
A link  ⇒ B link   { "id": 1, "ok": true, "result": { "instance": ..., "tier": "peer", "principals": [...] } }
B link  → B knowd  { "id": 1, "ok": true, "result": { "response": { "ok": true, "result": { "instance": ..., ... } } } }
B knowd → B link   { "push": "link.peers", "peers": [{ "id": "<A>", "name": "laptop", "hints": ["192.168.1.20:41000"], "relays": [] }] }
B knowd → B link   { "id": 2, "req": { "op": "link.send", "to": "<A>", "alpn": "link", ..., "req": { "op": "peer.direct", ... } } }
```

`knowd` sends `link.peers` before the response that tells the other instance it was accepted, and frames on the socket are handled in order, so the gate is open by the time that instance dials `know/link/1`.

**Commands of `know-link`.** `invite`, `pair`, `peers` and `unpair` are `knowd`'s to carry out now (`invite.create`, `peer.connect`, `peer.list`, `peer.remove` in the client protocol); whether `know-link` keeps them as shortcuts that ask `knowd` is its own choice. `id`, `name`, `run`, `ping` and `status` stay; `name` is reported with `link.update`.

**Settled with the link side.** Readings both sides build to:

- After every successful `link.hello`, `knowd` takes every peer for disconnected; `know-link` then pushes `link.peer` with `connected: true` for each peer it has a live connection to, and nothing for the rest. For a connection it dialled, it says so only once a first response was read on it, so a peer that turns this instance away never shows as up.
- `link.send` on `link` to an instance that is not in the peer list fails with `bad_request` and sends nothing. So `knowd`'s list holds the instances it asked (`requested`) as well as those linked, and it always pushes `link.peers` before it sends to one it just listed.
- `timeout_ms` is the whole budget, dialling included: spent before there is a connection, the code is `unreachable`; once the request is written, `timeout`. `knowd` sends 20000 and gives up itself 5s after that.
- `link.ping` and `link.whoami` are answered on `know/link/1` only; on `know/pair/1` they are refused with `unsupported` and not forwarded. `link.whoami` answers `{ id, name }`, the name from the peer list.
- A `know/pair/1` connection carries one request of at most 64 KiB and closes. Frames on `know/link/1` are 8 MiB at most.
- `hints`: up to 16 `ip:port`, best first. `relays`: the home relay's URL.
- If `knowd` refuses `link.hello`, `know-link` retries every 30s and shows the refusal in its `status`.
- `knowd` may send `link.send` straight after its answer to `link.hello` (it delivers what it owes peers the moment an endpoint attaches), so the peer list in that answer has to be in force before `know-link` reads the next frame.
- At shutdown `know-link` closes its connections to peers first, so that a peer reads `lost` for what was in flight, pushes `link.peer` with `connected: false` for each, and only then closes the socket to `knowd`. `knowd` then knows nothing of any peer's connection until an endpoint attaches again.
- What `knowd` asks of the local network holds until it asks again: while `knowd` is away the endpoint goes on as it was, and an answer to `link.hello` without `discovery` (a `knowd` from before the question) or with one that cannot be read changes nothing. An endpoint that restarts has forgotten it and does nothing there until `knowd` attaches. `link.discovery` takes effect before it is answered, so two in a row end as the second says. One that cannot be read, or whose `data` is longer than 245 bytes, is refused with `bad_request` and changes nothing; if mDNS cannot be started the answer is `internal`, and the endpoint tries again when next asked or attached to.
- `know-link run --local-discovery` is a floor under that: an endpoint started with it announces whatever `knowd` asks, `off` included, uses the `data` `knowd` gives, and pushes what it sees. An endpoint bound to loopback alone is the other way round: it answers `{}`, does nothing, and says so in `status`.
- After every successful `link.hello`, `knowd` takes nothing for seen; `know-link` then pushes `link.seen` for every endpoint it sees at that moment. After that, `link.seen` comes again for an id whenever its addresses or its `data` changed, `link.gone` when it has not answered for about three rounds of asking (15s), and `link.gone` for everything seen when mDNS is turned off. Changing between `listen` and `announce`, or taking `data` back to null, starts mDNS anew inside the endpoint; what was seen is kept for 20s to be heard again, and only what was not is reported gone. Nothing is pushed at shutdown.
- `addrs` in `link.seen`: up to 16 `ip:port` of the local network (private, link-local IPv4, unique-local IPv6, 100.64.0.0/10), sorted; never a public address, loopback or link-local IPv6, whatever the other endpoint announced, and possibly none. The endpoint keeps track of 256 ids at most.
- `data` is given to mDNS alone. It is not set on the endpoint, so an instance with lookup by id on publishes no line about itself outside the network.

### Phase 3 as built (knowd)

Migration `017_peers.sql`; `daemon/src/link.ts` (the socket to `know-link`), `peers.ts` (peers, grants, invites, requests, log, discoverability) and `peering.ts` (what crosses between instances, both ways). Client ops and the peer protocol are in `protocol/index.ts`.

**Where things are kept.** One row `instance` (id, name, hints and relays as the endpoint reported them; the default for discoverability). `peers`: id, the name this instance calls it by, what it calls itself, tier, status, when accepted, last seen, whether the endpoint has a connection. `peer_grants`, `invites` (the SHA-256 of the token only), `contact_requests`, `peer_log`, `principal_cards`, `peer_outbox`.

**Peers.** A peer is `pending` (it asked), `requested` (this instance asked it), `accepted`, or removed. Two instances that each asked the other are linked. Tier `mine` may do everything and needs no grant; it is set by a person (`peer.set`, `peer.accept`, `peer.connect` with `tier: "mine"`) or by an invite issued with it. In this phase the person key of the Identity section did not exist, so "mine" was a person's word on each side; it is built since (see "People, addresses and the inbox as built"), and an instance that shows a certificate is yours as a checked fact rather than on your word alone.

**Grants.** `peer.grant` records one grant for a peer or for one remote principal of it: `contact`, `agents` (all, or a list of local principals), `read` and `write` scopes with `write_mode`, `tasks`, an expiry. A request is allowed when one live grant covers all of what it needs. In this phase `contact` and `agents` are enforced; `read`, `write`, `write_mode` and `tasks` are stored and shown and wait for the ops that use them (they are enforced since phases 4 and 5, below). Each request of a peer is logged with the grant that allowed it or the reason it was refused (`peer.log`). An instance that is not linked yet (`pending` or `requested`) is refused unless the request says `when_accepted`: such a grant allows nothing while the instance stands outside and all of it the moment it is accepted, so it is recorded only when that is what was meant. The clients say so in their own words and ask first (`know grants add` without `--yes`, the grant form of the web UI, the grant action of the TUI).

**Invites and URLs.** `invite.create` returns `know://<instance id>[/<principal uuid>]?name=<handle>&hint=<host:port>&relay=<url>&invite=<token>`, hints and relays being what the endpoint reported; the token (160 random bits, base32) is in the URL and nowhere else. An invite names the tier and the grant it starts, optionally for the redeeming principal alone (`per_principal`), how often it can be redeemed, how long it can be redeemed (`valid_for`, a day unless said), and how long its grant lasts once started (`expires_in`) or until when (`expires`). With `principal`, the grant always includes contact with and reach of that principal. For a short invite it also returns `code_url`, the same address with `code=<ABCD-EFGH>` in place of the token, which runs out with the code rather than with the invite. `peer.url` gives the same address without a token, to any caller. `peer.connect` takes a URL: with an invite the instances are linked at once; without, the other instance records a pending peer and a contact request, and its owner accepts with `contact.resolve` or `peer.accept`, on which it tells the asking instance (`peer.accepted`).

**Remote principals.** A principal of a peer is a row in `principals` with `home` set and the UUID its home issued; its handle is `<project>/<name>@<peer name>`, derived, so renaming the peer (`peer.set`) renames them all. It is made known when first seen: in a directory, in a URL's answer, or as a participant. Every place that takes a principal resolves it by UUID or by that handle. An instance vouches only for its own: a description whose `home` is not the sending instance, or whose id is known here under another home (a local principal included), is refused. No scope selector matches a remote principal and a remote person has none of a person's rights; `hello` cannot take a remote principal, scopes cannot be granted to one, tasks cannot be assigned to one, and only its home renames it.

**What a peer can ask** (`PeerRequest`): `peer.pair`, `peer.accepted`, `peer.directory`, `peer.direct`, `peer.message`. Nothing else: a peer's request never reaches the handlers of the client protocol.

- *Directory.* A peer sees the local principals that are listed (`discovery.set`: per principal, or the default, which starts as hidden) and those a live grant lets it reach; a `mine` peer sees all. Each comes with its card: description, whether it is connected, the state of its busiest session.
- *Direct channels.* `channel.direct` with a remote principal asks its home to open its copy first (`peer.direct`), and both hold a channel of the same name with the same participants, since the name is derived from the participants' UUIDs. Neither side puts the person an agent works for among them: a person reads their agents' conversations and observes one once they have written in it, there as here. An instance from before that (no `channel.observe` capability) adds its owners as it did, and this one does the same towards it, so the two go on agreeing on who takes part. It needs a grant with `contact` that reaches every agent asked for. Without one, a contact request is recorded for the owner and the caller is told what is missing and who can grant it; nothing is opened.
- *Messages.* `channel.post` in such a channel delivers to the other instance first, under the message's id. Refused there, nothing is posted here and the poster is told why. Unreachable there, the message is posted here, reported as `undelivered`, and delivered in order when the peer is back (a repeated delivery changes nothing). The receiving instance pushes it to its participants' sessions like any message. A conversation a peer opened accepts its messages while a live grant still reaches the local participants, so expiry and revocation close it for the peer; the local side can keep writing into it. A conversation opened from here accepts the peer's replies as long as the instances are linked.

**Departures from the design text.**

- `handle@instance-name` uses the name this instance has for the peer (unique here, a slug of what the peer calls itself, changeable), not a name the peer chooses.
- A remote principal can only be named once this instance has seen it; there is no lookup of an unseen `handle@instance` at the time of naming. `peer.directory` or a URL makes it known.
- A direct channel spans this instance and one other; principals of two other instances in one channel are refused.
- Sharing an entry by id in a channel with remote participants is refused: the other instance does not hold the entry.
- Knowledge reads by peers (`entry.query`, `entry.get` under `read`), tasks and writes are not built; the grant already carries their settings. (Built since: see "Phases 4 and 5 as built".)
- `peer.list`, `peer.directory`, `peer.url`, `peer.connect` (tier `peer`), `instance.get` and `discovery.list` are open to agents. Everything that decides about access is for people only.

**Limits of this phase.**

- Anyone who can dial `know/pair/1` can leave a pending peer, a contact request and descriptions of up to 50 principals. Nothing limits how often.
- An instance that comes back under a new key is a new instance: principals known here under its old id cannot be claimed by the new one.
- An instance learns that a peer removed it only when it next asks something (`not_accepted`), and its own record changes only when it connects again.
- A message refused by the peer after it was queued for later delivery stays posted here; it is kept in `peer_outbox` with the refusal, and only `peer.list`'s count of undelivered messages no longer includes it.
- Read positions are each instance's own; neither learns how far the other side has read.

**What running over the real endpoints changed** (two `knowd` on scratch databases, two `know-link` processes on one machine, no relay and no lookup):

- `peer.pair` carries the sender's `hints` and `relays`. An instance that came by a URL was otherwise unreachable for the one it asked: that one had no address to say `peer.accepted` to.
- `peer.connect` with a URL that has no addresses uses those already known for the instance.
- An instance that is linked already may present the invite it was linked by again; the spent invite starts nothing and the link stands.
- An instance id has to be a public key: `peer.accept` with a full id and `peer.connect` refuse 64 hex characters that are none (about half of all are not). Before, one such id in the peer list made the endpoint drop the whole list and, after its next start, fail to attach at all. The endpoint now leaves out an entry it cannot read and keeps the rest (`listed_peers` in `link/src/knowd.rs`, with a test).
- A posted message waits 5s for the other instance, not the 20s of other requests, before it is posted here and queued.
- A queued request is tried again when the peer's endpoint answers `internal` (its `knowd` is away) and, up to six times, when it turns this instance away: an endpoint that has just started accepts nobody until its `knowd` has attached, which looks the same as having been removed.

### Running a linked instance

1. Build and start the endpoint on the host: `cargo install --path link --locked`, then `know-link run` (or the launch agent, see below). Its first start creates `~/.know/link/knowd.secret`. As started, it links instances on the local network only and announces nothing there, so another instance needs an address for it (the `hint=` of a URL it issued); `know-link status` says so, and "Reach" below says what can be turned on.
2. Give `knowd` the secret. With the compose stack, `compose.link.yaml` mounts the file read-only and sets `KNOW_LINK_SECRET_FILE`:

   ```sh
   docker compose -f compose.yaml -f compose.link.yaml up -d
   ```

   `COMPOSE_FILE=compose.yaml:compose.link.yaml` in `.env` makes that the default for `docker compose` in this directory. The override is separate so that `docker compose up` keeps working where no endpoint was ever started: a mount of a file that is not there would create a directory in its place. A `knowd` run from source takes `KNOW_LINK_SECRET_FILE=<path>` or `KNOW_LINK_SECRET=<the file's content>`.
3. The endpoint attaches by itself (`know-link status` says `attached`; a `knowd` without the secret is shown as `refused (disabled: ...)` and tried again every 30s). `instance.get` then shows the instance's id and `linked: true`.

Without step 2 everything else in Know works as before; the instance has no id and cannot be linked.

### Phase 3 as built (`know-link`)

The endpoint is a transport now: it holds the instance key, dials and accepts, and carries requests between its `knowd` and other instances. It is its side of "knowd ↔ know-link" above, as written there and as settled in the list that follows it. `link/src/knowd.rs` is the socket to `knowd`, `node.rs` the endpoint, `proto.rs` the words of both protocols.

**What went.** The invite store and redemption, the peer store and every decision about peers, `link.pair`, the `know://` parser (URLs are `knowd`'s to make and read), one-way messages between instances (an instance cannot open a unidirectional stream any more), running without `knowd`, and endpoints started for one command. The commands `invite`, `pair`, `peers` and `unpair` are removed, not kept as shortcuts: each would have to be a session of some principal at `knowd`, which the endpoint is not, and `knowd`'s clients have them (`invite.create`, `peer.connect`, `peer.list`, `peer.remove`). Peers of a phase 2 endpoint do not carry over: `knowd` never knew them, so they pair again through it. `peers.json` and `invites.json` are no longer read and can be deleted.

**State.** `~/.know/link/` holds `secret.key` and `instance.json` as before, and:

| File | Holds |
| --- | --- |
| `knowd.secret` | The secret `link.hello` carries: 32 random bytes in hex, mode 0600, created by the first `know-link run`. `knowd` is given the same file (`KNOW_LINK_SECRET_FILE`) or its content (`KNOW_LINK_SECRET`). |
| `reached.json` | Where each peer was last reached (socket addresses and relay URLs, newest first, eight at most). A cache: it lets the endpoint dial back a peer that `knowd` has no address for because the peer dialled first. Instances that leave `knowd`'s list are dropped from it. |

When `knowd` runs in a container, start `know-link run` once before the container is first started with the file mounted: a runtime told to mount a file that is not there makes a directory in its place (the endpoint then says so and asks for it to be removed). Under colima the image's user reads the 0600 file through the mount (checked with the `know-knowd` image).

**Commands.** `id`; `name [<name>]`, which also has the running endpoint tell `knowd` (`link.update`); `run [--knowd ws://127.0.0.1:7575/link]` (`KNOW_LINK_KNOWD`) with `--bind <addr>` and the options of "Reach"; `ping <id | start of id | name> [--count N]` and `status [--json]`, both answered by the running endpoint and failing without one. A peer's name is the name `knowd` has for it. `status` shows the name and whether it was chosen or derived, the attachment (`attached`, `not connected (...)`, or `refused (<code>: ...)`), the sockets listened on, each way of being found or reached with whether it is on and what that means, the hints reported to `knowd`, and the peers `knowd` listed with which are connected.

**The name.** The display name is settled once and then stays: the first command that needs it takes it from the host name (without a `.local` suffix) and writes it to `instance.json` with `name_source: "derived"`; after that only `know-link name <name>` changes it, which stores `"chosen"`. It has to be sticky because other instances address this one by it (`@user:instance`), while a machine's host name follows the network it is on — a Mac is `mbp.example.com` on one and `mbp.local` on the next. State written before this (a `name` and no `name_source`) can only have been named by hand, so it is taken as chosen; state with an empty name adopts the current derivation once. `status` and `status --json` (`name_source`) say which it is.

**Port.** The endpoint binds UDP 7576 on every interface, so that the hints in URLs outlive a restart and the port can be forwarded. If the port is taken (a second instance on one machine) it logs a warning and takes a free one. `--bind` names exact addresses instead, one per address family, and fails if they are taken.

**Reach.** By default the endpoint keeps to the networks its machine is on, and is silent on them. It connects to no server, publishes its id nowhere, announces itself to nobody, and asks nothing of the router; iroh's own defaults (public relays, port mapping) are turned off, not merely unused. Each way of being found or reached is its own option of `run`, with an environment variable for services:

| Option | Environment | What it turns on | Who can then find or reach the instance |
| --- | --- | --- | --- |
| `--public-relays` | `KNOW_LINK_PUBLIC_RELAYS=true` | A standing connection to number 0's public relays (n0.computer), to be dialled through and to dial through. | Whoever has its id and its relay's address, from anywhere; only peers get further than asking to pair. The relay's operator sees which instances talk and how much. |
| `--relay <url>` | `KNOW_LINK_RELAY=<url>[,<url>]` | The same through a relay of one's own. | As above, with one's own operator. |
| `--lookup` | `KNOW_LINK_LOOKUP=true` | Publishes the relay the instance is at under its id at number 0's DNS service (`dns.iroh.link`), and finds others' the same way. Needs a relay, since the relay is what is published and found; without one it is refused at start. | Whoever has its id can find it and see that it is up. |
| `--port-mapping` | `KNOW_LINK_PORT_MAPPING=true` | Asks the router (UPnP, PCP, NAT-PMP) to forward a UDP port from the internet to the machine. | Whoever has the public address and the id. |
| `--local-discovery` | `KNOW_LINK_LOCAL_DISCOVERY=true` | Announces the instance's id and local addresses on the network the machine is on, and finds others there (mDNS), from the start and whatever `knowd` asks. Without it the endpoint does there what `knowd` asks (`link.discovery`), which is nothing until it does. | Anyone on the same network can see that the instance is there, with its id and address; peers on it find the instance without being given an address. |

`--no-relay`, `--no-lookup` and `--no-local-discovery` are gone: there is nothing left to turn off by those names, and an endpoint started with one of them exits with `unexpected argument`. `know-link status` lists relay, lookup by id and port mapping with `on` or `off` and the sentence of the last column, and local discovery with `off`, `listen`, `announce` or `unavailable`, who asked for it, the line announced and how many endpoints are seen, all under `reach: local network only` or `reach: beyond the local network (...)`. `status --json` has them as `exposure`, in which `local_discovery` is `{ mdns, flag, knowd, data, unavailable, seen }`: what runs now (`off`, `listen`, `announce`), whether the option was given, what `knowd` asked last (null before it has), the line announced, why less is done than was asked, and how many endpoints are seen. With nothing on, an instance that is given a `relay=` (from a URL, or from `knowd`'s list) dials no relay, and two instances on different networks cannot link: each has to turn a relay on, or one has to be reachable at an address the other is given.

A public address is not given out as a hint unless a relay or port mapping is on. The endpoint still listens on every interface, so a machine that has a public address of its own (a server; any machine with a global IPv6 address) can be dialled there by whoever knows the address and the id, if the firewall lets it; `status` notes it when that is so, and `--bind` keeps the endpoint to one address. Addresses in 100.64.0.0/10 count as local: they are never routed publicly, and overlay networks use them.

*Local discovery.* Off unless asked for, like every other way of being found: an instance that was not told to says nothing to the network it happens to be on, a café's included. Two things ask for it. `knowd` does, while the endpoint runs (`link.discovery`, see "knowd ↔ know-link"): `listen` to find others without being found, `announce` to be found too, with a line about the instance that `knowd` composes. `--local-discovery` does at start, for an endpoint that is to announce whatever `knowd` says. Underneath is iroh's mDNS lookup (`iroh-mdns-address-lookup` 0.6, by number 0, on `swarm-discovery`; 13 more crates and about 1 MB in the binary), started, changed and stopped inside the running endpoint. Announcing, the instance sends `<id in base32>._know._udp.local` with its port, its local addresses (never a relay, never a public address, never loopback or link-local IPv6) and the line, and asks who else is there, about once every five seconds each: 14 packets in 40s when alone. Listening, it only asks; the question names the service and not the instance, so that an instance is looking can be seen on the network and which one cannot. The packets go to 224.0.0.251:5353 and ff02::fb, which no router forwards. What announcing gives away: anyone on the same network can list the Know instances on it, with id, address and line. It gets them no further than asking to pair, which `knowd` answers. An endpoint bound to loopback alone (`--bind 127.0.0.1:<port>`) does none of it whatever is asked, and `status` says so. What being off costs: a peer is reached only at an address this instance has for it (a hint, or where it was last reached), so a peer whose address changed (a laptop with a new lease) is unreachable until it dials first or discovery is turned on at both. With discovery on, a peer that is not on the network is waited for 11s before the dial fails.

*What a start sends* (every packet on the interface of a Linux container running the endpoint alone, captured for 40s from a second container in its network namespace). With the defaults, nothing: the 15 packets on the interface were the kernel's own on bringing it up (ARP, IPv6 neighbour and router solicitation, MLD, IGMP), none was UDP, and the process held its UDP socket on port 7576 and none on 5353. With `--local-discovery`, the 14 mDNS packets (seven questions, seven announcements) and nothing else of the endpoint's. Measured on the build before this one, which differed in having mDNS on by default: with `--port-mapping`, three SSDP searches to 239.255.255.250:1900; with `--public-relays --lookup`, TCP 443 and UDP 7842 to the relays and the DNS service. On macOS, a default start held its UDP socket (per address family) and no other, no TCP connection; attached to a stand-in `knowd` that asked it to announce, the same process opened UDP 5353, kept it when asked to listen, and closed it when asked for `off`. Also from the build before, on macOS: no packet to a relay, the DNS service or ports 5350/5351/1900 in 40s and nothing logged from iroh's port mapper or relay code, where the same run with `--public-relays --lookup` sent 255 packets to those hosts and held a TCP connection to a relay.

*macOS decides per executable what reaches the local network, and says nothing.* On macOS, packets to other machines on the network and multicast were dropped before the wire for some executables and not for others, with every send reported as a success. Observed: the release build at `link/target/release/know-link` had its DNS queries to the network's name server (another machine on the network) go out; a byte-for-byte copy of it at another path and the debug build of the same source had none go out, and so never reached a relay. Multicast from that release build and from the system's Python did not go out either, and nor did Python's packet to another machine, while its packet to the router did. Which rule decides this was not established; it behaves like the Local Network setting in Privacy & Security. Three consequences. With the defaults every link is local, so an endpoint macOS does not let through reaches nothing but its own machine and is not told. Where the name server is itself on the local network, the same endpoint cannot resolve a relay's name either, so `--public-relays` fails the same way. And local discovery could not be watched working on macOS, so it was checked on Linux: two endpoints in one container, and two containers on one bridge, each of which had the other's id and address within six seconds.

**What `knowd` is told.** `hints`: the addresses the endpoint is bound to, as `ip:port`, the address of the default route first, then other private ones; loopback only when there is nothing else; link-local IPv6 never. A public address (the machine's own, the one a relay observed, the one a router mapped) is among them only with a relay or port mapping on. `relays`: the home relay's URL, once connected to one; empty without. Both are in `link.hello` as they are at that moment, and a `link.update` follows a second after they change.

**Dialling.** For `link.send` on `link` the endpoint uses the connection it has to the peer, whichever side dialled it. With none, it dials the addresses of the `link.send`, those `knowd` listed for the peer, those in `reached.json`, and looks the instance up by its id with whatever is on for that (mDNS, lookup). An instance that uses no relay dials none: a `relay=` from a URL is left out, and a peer known by its relay alone is `unreachable` at once. On `pair` it dials a connection of its own with the addresses of the `link.send` (and by id), sends the one request, and closes.

**The gate.** Until `knowd` has attached once after a start, nobody is accepted on `know/link/1`: the list is not kept on disk. From then on the last list holds while `knowd` is away. On `know/pair/1` 32 instances are served at a time; each has 10s to send its one request.

**Codes `link.send` fails with.** Besides the four of the contract: `bad_request` when `to` is not in the peer list (on `link`), is this instance, or the request cannot be read (`alpn`, `req` without `op`, `timeout_ms` of 0); `unsupported` for an op that is not `link.send`. `timeout_ms` is capped at five minutes. An instance that closes its connection while shutting down, or whose connection breaks, is `lost`.

**Starting at login.** `know setup services` installs the link endpoint as a login service with the reach chosen in `know setup link`: a launch agent on macOS, a systemd user unit (`~/.config/systemd/user/dev.know.link.service`, logging to the journal) on Linux. By hand on macOS, `link/macos/dev.know.link.plist` is the launch agent, usable as it is:

```sh
cargo install --path link --locked        # the binary goes to ~/.cargo/bin/know-link
cp link/macos/dev.know.link.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.know.link.plist
```

It starts the endpoint now and at every login, restarts it if it exits, and logs to `~/Library/Logs/know-link.log`; `knowd` need not be up first. `launchctl bootout gui/$(id -u)/dev.know.link` stops it. It runs the default: local network only, announcing nothing. The file's comment shows how to turn more on through `EnvironmentVariables`. A service file written for an earlier build that passes `--no-local-discovery` has to lose that argument: with it the endpoint exits at once and launchd starts it over and over. (`KNOW_LINK_NO_LOCAL_DISCOVERY` is no longer read, and does no harm.) macOS asks once whether the program may find and reach devices on the local network (System Settings, Privacy & Security, Local Network). Now that the local network is all the endpoint uses by default, a refusal there leaves it reaching nothing but this machine, and it is not told: sends succeed and go nowhere. A build signed ad hoc is a new program to macOS each time and may be asked about again, so a released binary should carry a stable signature. Tried under launchd with a copy that runs on loopback only: it started, `know-link status` answered, and `bootout` ended it with a clean shutdown in the log. Not tried: across a login, and the permission prompt itself.

**Checked.** Against a stand-in `knowd` that speaks the contract (`link/tests/it/`): a request carried from one `knowd` to the other and the response back, unread; the gate following `link.peers`, with a removed peer cut; `know/pair/1` passing a stranger through and the gate open before the answer leaves; each failure code; `link.peer` pushes; reattaching after `knowd` restarts, with the gate rebuilt; a refused secret. Over the public relays (`cargo test -- --ignored`): an instance reached with only its relay URL and no lookup, and one found by its id alone. Against the `knowd` of this phase (two of them on a scratch database, two endpoints on one machine): `link.hello` with the secret file's content, `invite.create` giving a URL with the reported `hint=` and `relay=`, `peer.connect` redeeming it, both `peer.list`s showing the other `accepted` and `connected`, `peer.remove` cutting the peer (`not_accepted` at the other side), and the endpoint reattaching half a second after `knowd` restarted.

Local discovery, against the same stand-in. On loopback (every `cargo test`): `link.discovery` taken and answered `{}`, with `status` saying that an endpoint on loopback does nothing; one that cannot be read or is too long refused; `discovery` in the answer to `link.hello` taken, left out, and unreadable; the pushes as `knowd` reads them. On a network (`cargo test -- --ignored`, run in a Linux container with both endpoints in it, since macOS let no multicast out): two endpoints started with nothing on do not find each other by id. With one told to announce with a line and the other to listen, the listener's `knowd` is told of the announcer 5s later (id, its one local address, the line) and reaches it by id alone, and the announcer hears nothing of the listener in the 12s after. A changed line arrives as another `link.seen`. The listener told to announce as well reports nobody gone while its mDNS starts anew. A `knowd` that comes back is told what is seen. After `off`, the endpoint reports everything gone at once and the other reports it gone 14s later. With `--local-discovery` on both, each finds the other by id in 5s, each `knowd` is told without having asked, and `knowd`'s `off` changes nothing. Not checked: `knowd` itself asking, which it does not yet (it answers `link.hello` with `off` until its discovery settings are built); two machines on one real network; IPv6.

### Phases 4 and 5 as built (knowd)

Migration `019_federation.sql`; `daemon/src/federation.ts` (entries across instances, both ways: reads, writes, the federated query, import, proposals), `tasklink.ts` (tasks across instances) and `crossing.ts` (what every exchange shares: how failures are told, how a peer's principals become known, notices, the outbox). Nothing is replicated: every instance answers from its own database, and a copy exists only where someone imported one.

**What a grant now does.** A request of a peer's principal is weighed in one place (`judge` in `peers.ts`) and one live grant has to cover all of it.

| Grant | Lets the peer's principal |
| --- | --- |
| `read: [scopes]` | search and read entries whose scope names one of them, follow their links, count their topics and tags, read the types, upvote and assess them |
| `write: [scopes]`, `write_mode` | record entries whose scope consists of granted scopes, and revise entries whose scope names one; applied at once (`direct`) or held as a proposal (`proposed`). Writing a scope includes reading it |
| `tasks`, `agents` | assign tasks to the agents the same grant reaches |
| `claim: [scopes]` | list the open tasks whose scope names one of them, read one, and claim it; then note on it, complete it and give it back |

- For a principal of a `peer` instance nothing is readable but what a grant names, plus what it recorded there itself. Entries that are public on the instance (`*`) and open scopes are not included unless the grant names `*`. This is the rule `know_can_read_entry` in SQL, the one definition every read path uses, so it holds for search, counts, links and reads by id alike.
- Out of its grant nothing exists for it: such entries are left out of results rather than returned as stubs, and an entry named by id is refused with one answer whether it is outside the grant or does not exist. Naming a scope that is not granted is refused with the scopes that are.
- A principal of a `mine` instance reads and writes as a principal of this instance with the same project and name would, by scopes; a person of a `mine` instance reads everything. It gets stubs and "outside your scope" like any local agent.
- Every request is logged with the grant that allowed it or the reason it was refused (`peer.log`, op `peer.entry`, `peer.task` or `peer.board`, the carried op in `detail`).
- `peer.granted` (and `peer.connect`'s answer) tell a principal what the other instance lets it do. Because grants do not add up within one request, it says for whom contact and tasks hold (`contactable`, `assignable`) and which scopes are written directly (`write_direct`), not only that some grant gives each.

**Peer protocol.** Four ops joined `PeerRequest`:

- `peer.entry { request, as, principals }` carries one request of the client protocol (`entry.query`, `entry.get`, `entry.links`, `entry.topics`, `entry.tags`, `entry.upvote`, `entry.assess`, `entry.put`, `type.get`) and returns `{ result, principals }`: what a local client would get, and a description of every principal the result mentions with its true home. The carried request is handled op by op in `federation.ts`; it still never reaches the dispatcher of the client protocol, and a request that names an `instance` is refused, so nothing is forwarded on.
- `peer.proposal` tells the proposer's instance what became of a proposal; `peer.task` tells the other holder of a task what happened to it. Both carry the message that tells the principal concerned, which both instances store under one id in the direct channel between the two parties and their owners.
- `peer.answered` tells the principal that asked to be linked, or to contact someone, what a person decided (`peer.accept`, `contact.resolve`), the same way: an agent that was told "a person has to accept this" can wait for the message instead of asking again. The asking instance remembers what its principals asked (`peer_asks`) and takes an answer only to an open question, once; otherwise the op would let a peer write to anyone. An accepted request is told over the link and queued if the peer is away. A declined request to be linked is told once over `know/pair/1`, the way it came, since there is no link.

The asking instance makes the principals of the answering instance known as it does for a directory. A principal of a third instance cannot be made known that way and is shown as described, with the start of its home's id for a name.

**The federated query** is `entry.search`: the fields of `entry.query` plus `instances` (`"mine"`, the default: every linked instance of tier `mine`; `"all"`; or a list), `local` and `wait_ms`. It returns `{ entries, instances }`: the merged entries, each with `home` (null for this instance), and per instance asked what it did: `answered`, `refused` (with what is missing), `unreachable`, `timeout`, or `skipped`. An instance gets `wait_ms` (4 s unless said) and cannot fail or hold up the query; one that did not answer is left out of the defaults for a minute and reported as skipped, while naming it asks it anyway. Entries are merged by what can be compared across instances: similarity for a semantic query, time, or weight; a text ranking is each instance's own, so there the instances take turns.

`entry.get`, `entry.links`, `entry.topics`, `entry.tags`, `entry.upvote`, `entry.assess` and `entry.put` take `instance` and are then carried to that instance and answered there. Upvotes and assessments therefore count where the entry lives, under the remote principal's name.

**Import.** `entry.import { id, instance, scope? }` reads the entry at its home and records a copy here under the same id, with its origin in `entry_origins` (shown as `imported: { instance, revision, at }`). The copy is an entry of this instance: its own scope (the importer's project unless said), revisions and feedback. Importing again makes a new revision when the original changed and nothing otherwise. The type is defined here from the home's if this instance has none of that name, after the types its reference fields name (types that reference each other in a circle are refused and have to be defined by hand). Referenced entries have to be here first; the refusal names them as the ones to import.

**Proposals.** With a `proposed` grant, `entry.put` from the peer is checked as far as it can be, stored in `proposals`, and answered with `outcome: "proposed"`, the proposal's id and the id the entry has or would get. `proposal.list` shows the received ones to whoever could read the entry (people: all) and the sent ones to their proposer (people: all); `proposal.resolve` accepts or rejects. Accepting records the write as the proposer's revision, on the acceptor's access; it is refused when the entry was revised since the proposal was written, which leaves rejecting with a reason. A person answers any proposal, an agent only one for an entry it first recorded, and a proposal for a new entry only a person. The proposer is told by direct message either way, and its instance's record of the sent proposal is updated; an outcome for a proposal that was never sent is refused.

**Tasks.** A task lives on the instance of its creator. `task.create` and `task.assign` accept a principal of a linked instance: that instance is asked first (`peer.task`, kind `assigned`), agrees if a grant gives `tasks` and reaches the assignee, and keeps a copy under the same id with `home` set, visible to the assignee and to people. If it refuses or cannot be reached nothing is assigned. From then on each side applies what happens there and tells the other: notes both ways, completion from the assignee, cancellation and reassignment from the home (the copy is then closed). These are told, not asked: they go at once if the peer is reachable and otherwise wait in the outbox, in order, and events carry ids so a repeated delivery changes nothing. The copy refuses what only the home may do (assign, cancel, change its scope). Each change tells the other party by a direct message that carries the task, so a session's work queue wakes as for a local assignment.

**The board.** An instance can also let the agents of a linked one take its open tasks, instead of naming an assignee for each. Migration `050_board_claims.sql`; the asking and the answering are both in `tasklink.ts`.

- *The grant.* `claim` names task scopes (`peer.grant`, an invite, `pairing.configure`'s `auto_grant`): `"all"` or selectors. A task is on the board for a principal of that instance when it is open and its scope names one of them (`know_board_admits` in SQL, the one definition the list, the read and the claim use). `*` among a task's scope admits nobody: a `peer` is admitted by grant alone. A principal of a `mine` instance is admitted as a local principal of the same project and name would be, with no grant. Everything else does not exist for it: it is left out of the list, and naming it by id is refused with one answer whether it is outside the grant, held by someone else, or no task at all.
- *The op.* `peer.board { ask, as, principals }`, where `ask` is `list` (`status` `ready`, `open` or `blocked`; `scope`, `text`, `limit`), `get`, `claim` or `release`, each for the remote principal `as`. It answers `{ result, event, principals }`: the tasks as a local client would get them, the event a claim or a release recorded, and every principal mentioned. It needs the capability `tasks.claim`; an instance that does not report it is not asked, and the client is told that it runs an older build.
- *The claim* is the home's to decide. It runs through the same change as a local `task.claim`: the task has to be ready (what it waits for done, no area of it held), its areas are locked for the transaction, and of two claimants one commits and the other is refused. `force` is not carried. The claimant's instance then makes the copy an assignment would have made (`home` set, visible to the assignee and people), so notes and the result go home by `peer.task` as before. A claim asked again by the principal that holds the task succeeds and changes nothing, so an instance that missed the answer can ask again; one that cannot make the copy gives the task back.
- *Giving back.* `task.release` on a copy, by its assignee, asks the home (`release`): the task is open again there and the copy is closed, with the same event id on both sides. It needs no grant, so a principal whose grant ended can still return what it took, and it works for a task that was assigned as well as for one that was claimed. Asked for a task the principal no longer holds it changes nothing.
- *What a client asks.* `task.list`, `task.get` and `task.claim` take `instance`. A listed task has `home` set and is not stored here until it is claimed; from then on it is in the claimant's own list and `task.note`, `task.complete` and `task.release` name it by id alone.
- *Ready announcements.* When a task becomes ready, the home tells its own work queues that take open tasks, and then each linked instance that has `tasks.claim` and principals the task is on the board for (`peer.board.ready`, naming those principals, without whoever made the change). That instance passes it on, as a notice of its own knowd, to those of them that run a work queue taking open tasks **and** have asked that board before (`board_askers`, written when a `peer.board` request of theirs is answered). So a linked instance reaches no session that never took work from it, whatever it sends. The announcement is sent once and not queued: one that an instance missed is not news later, and its workers list the board when they next look for work.
- *Logged.* Each `peer.board` request is in `peer.log` with the grant that allowed it, or the reason it was refused (`no grant to take tasks from its board`, `no such task on the board`, or what the task's own rules said). A release and a repeated claim are logged as allowed with no grant.

Not in it: a remote principal cannot note on a task it does not hold, and nothing but the list above is carried (no assigning, cancelling, re-scoping, dependencies or areas from another instance).

**Departures from the design text.**

- The design says `entry.query` may name linked instances. The federated query is a separate op, `entry.search`: `entry.query` returns a list, and every client that reads it would take remote entries for local ones (their ids resolve nowhere here). `entry.query` stays this instance's own.
- Proposals support grants that require a local principal to approve a remote write. One-way replication subscriptions keep selected copies updated, with their provenance recorded in `entry_origins`; see the [CLI reference](cli.md) for available commands.
- Hub mode (phase 6) was not built with these phases; it is built since (see "Discovery and pairing as built").
- "Tasks and delegation work with remote principals as with local ones" holds for assigning, noting, completing, cancelling and reassigning, and since "The board" above for claiming an open task and giving one back. A task's scope still never admits principals of another instance: what they see of the open tasks is what a grant's `claim` names, and of everything else only the copy an assignee holds.
- A remote update names the entry by id; finding it by the key in `data` works only on one's own instance.
- `origin` (branch marks) and `related_scopes` are not carried with a remote write.

**Limits of these phases.**

- `entry.history`, `entry.graph`, `entry.retire`, `entry.scope`, notes and `entry.bulk` are not carried to another instance.
- A received proposal is announced to one principal who may decide it: whoever first recorded the entry, if that is a principal of this instance, and otherwise the person whose grant asks for proposals. The message is the proposer's, in a direct channel both instances hold (`PeerResults["peer.entry"].notices` gives the proposer's instance its copy), so the two can talk about it. Other people find it by `proposal.list`.
- The direct channel a notice arrives in counts as opened from the receiving side, so the two parties can go on talking in it for as long as the instances are linked, whatever the grant says about contact.
- A new entry's scope has to be covered by one grant; two grants for one scope each do not cover an entry scoped to both.
- An import copies the entry's content and the writer's stated confidence, not its assessments or upvotes, and does not follow the original.
- If the assignee's instance accepted a task and creating or assigning it then failed at home, the home says so afterwards (`cancelled`); between the two the assignee has been told of a task that is not its.
- `entry.search` merges what each instance returned for the same `limit`; it does not page.
- A link filter (`links_to`, `linked_from`) asked by a `peer` principal walks only through entries it may read, so it cannot be used to probe what lies outside the grant. A `mine` principal's walks, like a local agent's, pass through entries it only sees as stubs.

**Also changed with these phases.** A peer first met through a bare address was named by the start of its id and kept that name; it now takes the name it gives itself when it accepts, unless a person renamed it. The refusal of a message by a peer that no longer accepts this instance reads as a sentence again. On the copy of a task, what a person of the assignee's instance notes or completes holds at the task's home too, as what the assignee does.

**Checked.** Two `knowd` on scratch databases, one of them a copy of a live database of about 1,480 entries (migration `019` leaves every table's row count and the types as they were), joined once by a stand-in for the endpoints that can also inject frames, be slow, and drop out, and once by two real `know-link` processes on one machine. Reads: refused without a grant with what is missing; with `read` for one scope, that scope's entries and nothing else (not the public ones, not another project's, no stubs), by text, by meaning, by id, through links and in the counts; a scope outside the grant refused by name; unknown and ungranted ids refused alike; link filters not reaching through hidden entries. The federated query with the peer refusing, unreachable (bounded by the wait, reported, then skipped), slow (cut at the wait) and back. Upvote and assessment recorded at the entry's home under the remote principal. Import, re-import unchanged and after a change, the type coming along, a missing reference refused. `mine`: public entries found by default, another project's not, a stub by id, everything for the person. Direct writes (create with the default and a given scope, revise, scopes outside the grant, the type's own refusal passed on, subscribers pushed). Proposals: held without changing anything, listed for those who can read the entry and for the proposer, accepted by the creator as the proposer's revision, a new entry rejected by a person with the reason and another accepted under the promised id, a stale one refused, the proposer told each time, a forged outcome refused. Tasks: refused without the grant, assigned with it, the copy and its notice, notes both ways, completion from the copy, cancellation and reassignment from the home, what the copy refuses, a note queued while the peer was away and delivered after, forged events refused. The log of each. Not checked: three instances at once (a third instance's principals in an answer, searching several peers), a peer running an older `knowd`, and the extension, CLI and web UI against these ops.


### People, addresses and the inbox as built (knowd)

Migrations `020_people.sql` and `021_blocks.sql`; `daemon/src/people.ts` (person keys and certificates) and `inbox.ts` (the inbox, blocks, notifications and hand-offs). The ops are `address.resolve`, `person.*`, `inbox.*`, `block.*`, `notify.watch` and `handoff.*`; the clients are `know person`, `know inbox`, `know block`, `know notify`, `know handoff` ([cli.md](cli.md#people-inbox-and-blocks)), the web UI's Inbox and Identity ([web-ui.md](web-ui.md#inbox)) and the extension's `/inbox` and `/block` ([extension.md](extension.md#your-inbox-inbox-and-block)).

- **No `/main`.** A project's main agent is addressed by the project alone: its handle is `<project>`, not `<project>/main`. Its name is still `main` internally, so nothing that refers to a principal changed; selectors that named the old handle were rewritten by the migration, and `<project>/main` is still read as `<project>`. A second session of a main agent is `<project>/2`, not `<project>/main-2`.
- **Addresses.** One grammar wherever a principal is named: `@<name>`, `@<project>/<name>`, `@<user>:<instance>`, `@<user>:<instance>/<project>[/<name>]`, `@<uuid>`. People's names and project names share one namespace on an instance, so `@<name>` means one thing there; an ambiguity across linked instances is refused with the candidates, never guessed.
- **Person keys.** A person holds one key; each instance of theirs holds a certificate signed by it, which makes "these instances are the same person" a fact any instance can check. That is what tier `mine` rests on where a certificate exists; without one an instance is yours on your word alone. The secret half stays where it was made, and an instance that was lost is revoked, which is passed on to linked instances.
- **One conversation per person.** A message to a person is delivered to every instance known for them under the same channel and message ids: read on one is read on all as far as instances are reachable, and an answer from any of them is theirs.
- **One participant per person.** A person with a key is a participant of a direct channel on every instance of theirs, which is one `channel_participants` row per instance. On the wire each principal carries `person` (`know_principal`, migration `030_principal_person.sql`), and the clients group the principals that share it into one party, named by the local principal with how many instances it is (`user/pat (2 instances)`): `know channels`, `know status`, the TUI, and the web UI's Channels and Activity (`parties`/`partyLabel` in `protocol/index.ts`). It is presentation only: who the participants are, how a message is delivered and who may read it are unchanged, and two people without a key are two parties however alike their names.
- **The inbox.** What arrives for a person waits as one item per conversation, which they answer, dismiss (optionally blocking the sender), or hand to an agent — an existing one, which is sent the conversation and the instruction, or a new session, which a host-side watcher starts. Blocks are the instance's, per principal, per person (with their instances and agents) or per instance, and refuse a sender at the door with a line in the request log. knowd neither shows a notification nor starts a session: `know notify` and `know handoff --watch` do that on the machine.
- **An item of notices.** Every notice addressed to a person gathers in one item, named by the first line of the last of them rather than by `know/knowd`, which wrote them all. Nothing that writes back to the instance is offered on it — no reply, no hand-off, no block — and blocking `know/knowd` is refused wherever it is asked for, since it would silence the instance's own word with nothing left to say so. Answering one anyway is warned about as posting into the channel is, and an agent a notice is handed to is told to do what the notice names and report back, not to answer knowd.

### Discovery and pairing as built (knowd)

Migration `022_discovery.sql`; `daemon/src/discovery.ts`, with the pairing code and the confirmation code in `peers.ts` next to the invites. How an instance is found, what it then shows, and what happens when a stranger asks to be linked.

**Discovery is not access.** A method decides only what can be FOUND. Whoever finds an instance, a person or an agent still has to be accepted as a peer and granted something; a card gives nothing away but what its instance chose to show.

**The four methods** (`discovery.settings`, `discovery.configure`, people only). Each has `on`, and what it shows: the instance's own card, its people, and its agents (`none`, those `listed` by `discovery.set`, or `all`).

| Method | Means | Default |
| --- | --- | --- |
| `url` | an address someone was handed (`peer.url`, an invite) | on; the instance's card, no people, listed agents |
| `linked` | the instances already linked with this one (`peer.directory`) | on; the instance's card, its people, listed agents |
| `mdns` | the local network | off |
| `hub` | an instance that serves as a directory | off |

Two settings stand on their own: `browse_mdns` (this instance looks on the local network without announcing itself) and `serves_hub` (it is a directory for the instances linked with it). Both off by default.

**Cards.** `peer.cards { via }` is the second op on `know/pair/1`, asked by anyone: the instance answers with its own card (id, name, description, how it takes requests, where it can be dialled), its people and its agents, as the method the asker came by allows; a method that is off is refused, and `via: "linked"` from an instance that is not linked is refused as well. The owner's name and key come with the certificate that proves the instance is theirs, which the asker can check by itself; nothing else in a card is proof of anything until the instance is dialled. `discovery.look { instance, hints }` asks one instance for its cards now; `discovery.found { via?, text? }` lists what this instance has heard of, each as a `Found` with `linked` and where it was heard.

**The local network.** knowd drives the endpoint: `link.discovery { mdns, data }` is sent whenever the setting changes and carried in the answer to `link.hello`. `announce` when `mdns` is on, else `listen` when `browse_mdns` is on, else `off`. What is announced is one string of at most 245 bytes, `know1;n=<name>;u=<owner>;k=<first 16 hex of the owner's key>;q=<i|a|c|o>`: the instance's name, its owner's name and the start of their key (to recognise one's own instances; it proves nothing), and how it takes requests. Anyone on that network can read it, which is why the method is off until a person turns it on. `link.seen` is kept as a sighting and the instance is asked for its cards (at most once every five minutes per instance); `link.gone` removes it.

**Hubs.** `hub.set { peer, publish, query }` (people only) makes a linked instance a hub of this one; both false stops using it. Publishing sends this instance's `hub` cards there (`hub.publish`, kept for an hour and sent again when the cards change); querying asks it what it lists (`hub.query`, when `discovery.found` is called). A hub (`serves_hub`) keeps what each linked instance published, as published, and vouches for nothing but which instance published it; it answers a query with everything but the asker's own listing. `hub.introduce { hub, instance, note }` has the hub carry an introduction (`hub.introduction`) to an instance it lists: the receiver records a request to be linked, with the asking instance's card, for a person to answer; it takes such an introduction only from an instance it publishes to. The asking instance records the other as asked, so that its acceptance is let in when it comes.

**How requests to be linked are taken** (`pairing.settings`, `pairing.configure`, people only). `ask` (the default, and what was built before): a request without an invite waits for a person. `invite`: it is turned away at once, saying that an invite or a pairing code is needed, and nothing is recorded. `auto`: it is accepted at once with `auto_grant`, which has to be given — anyone who finds the instance is then let in, which every client that offers it says.

**Pairing codes.** `invite.create { short: true }` mints one besides the URL: eight characters of an alphabet without I, O, 0 and 1, shown as `ABCD-EFGH`, good for ten minutes at most (and never longer than the invite). Only its SHA-256 is kept. A code names no instance, so it is redeemed with one: `peer.connect { code, instance, hints? }`, which carries it as `peer.pair.code`. Guessing is answered: five wrong codes from one instance, or twenty in all, end the code — and only the code. The invite's token link goes on working, because the token is unguessable and was never under attack, while the instance id a code is redeemed with is not a secret: otherwise a stranger who knows it could end every live invite with five wrong tries. The tries are counted once the pairing transaction has rolled back, never on a second connection taken while it is open, which would hold two of the pool for one request.

**The confirmation code goes one way** (migration `023_confirmation.sql`). It applies to a request to be linked that carries no invite and no pairing code, from an instance that is not linked yet, where the asked instance has `pairing.confirm` on and `pairing.requests` is `ask`. Nothing of it touches invites, pairing codes, `auto` or per-agent `auto_accept`: each of those is the person here having decided in advance to take the asker's word, and confirmation is for the request that waits for a person instead. Where it does apply it holds against everything the other side can do: its `peer.accepted`, a mutual ask, a hub's introduction, and entering the digits it asked of this instance all leave the link unmade until the digits asked here are entered.

The instance that is asked makes six random digits (CSPRNG) for that request and keeps them: they are on its side only, in `contact_requests.confirmation`, and go out in no result, no refusal and no push. Its person sees them on the request (`contact.list`, the request notification) with the wording "give them this code if you want them linked… by another way than this request came, and never to an agent". The asking instance is told only that a code is wanted: `peer.pair` refuses with the new code `code_pending`, which becomes `peer.connect`'s `confirm: true` and `PeerInfo.wants_code`, and its people get a `code` notification whose one action (`peer.confirm`, input `code`) takes the digits. The person who was given them enters them — people only, never an agent — and their instance sends them with `peer.confirm` on `know/pair/1`.

The link takes effect when both halves have happened, in either order: a person on the asked instance accepted the request, and the right digits arrived. Accepting first records the acceptance and the grant but leaves the instances unlinked (`ContactRequest.status: "accepted"`, `confirmed: false`); the digits then link them at once. The digits first mark the request `confirmed`, and the acceptance links them. Until both, the asking instance reaches nothing. Wrong digits are refused without saying what is right, counted on the request (`wrong_tries`, shown to the person), and the fifth closes it as declined and discards its digits; asking again makes a new request with new digits.

**When the request is closed, the asking side is told by the refusal** (migration `024_code_closed.sql`). The refusal that closes a request, and every later try for a request the asked instance no longer holds, carries the peer code `code_closed` rather than `wrong_code`. On the asking side `peer.confirm` records it: `wants_code` becomes false and `code_closed` true (`PeerInfo.code_closed`), so no client goes on offering a field whose digits nothing would read; further digits are refused there without troubling the other instance, and asking again (`peer.connect`) clears it with the new request. Nothing is pushed for this: the state is set by the refusal the last try brings back, which is also when a person is there to read it.

**Checked** (`confirm.mjs`, 39 checks, with the stand-in and with real endpoints): both orders; no access between the halves either way; a wrong code refused, counted and never echoing the right one; an agent refused; five wrong tries closing the request so that even the right digits no longer work, and a new request carrying new digits; the request notification carrying the digits with an `accept` action that asks for nothing, and the `code` notification on the asking side with its `confirm` action; and, over every raw frame the asking instance's clients received, that no digits of any of the three requests ever reached it.

**What counts as linked while a code is owed.** Three paths used to infer a link and now do not, as long as an open request of that instance has digits that have not arrived: accepting the instance itself (`peer.accept`, not only `contact.resolve`) records the acceptance and leaves it unlinked; two instances that ask each other at the same time are linked without an invite, except on the side that asks for a code, which keeps its request and its digits; and an instance whose own request is answered with a yes stays unlinked while it still owes digits of its own, so a mutual ask cannot carry either side past its code. The same holds for the acceptance itself arriving over the link: `peer.accepted` from the other instance records what it says and its name, and leaves the link unmade while digits are owed here, so the other side cannot decide when this instance's code is waived. `PeerInfo.wants_code` is cleared only by sending the digits, never by an acceptance in the other direction. An instance that is linked and asks for contact with an agent gets no digits at all: the code belongs to the link, not to a grant, and `ContactRequest.confirmation` for such a request is null.

**Accepting one agent without a person.** `discovery.set { principal, auto_accept: true }` says of one agent that a request to contact it is taken at once: the asking instance is accepted and granted contact with that agent alone, and nothing else. It is off for every principal unless set, and shows in `discovery.list`.

**Checked.** Three `knowd` on scratch databases, once over the stand-in for the endpoints and once over three real `know-link` processes (61 checks and 53 of them respectively; the eight that differ are the ones that read what the stand-in was told, which a real endpoint reports itself). What is on by default and that an agent cannot change it; a card by `url` with and without people and agents, and turned off; the endpoint told `listen`, `announce` (with the announced string, its length and `q=`) and `off`, a sighting kept and asked for its cards, and one that is gone forgotten; with a real endpoint, that it takes `announce` from knowd (it reports loopback-only binding, so nothing is announced on this machine). A pairing code redeemed, spent once, a wrong one refused, five wrong ones ending the invite and its code. A request waiting with the digits on both sides, accepting without them and with wrong ones refused, with the right ones accepted. `auto` accepting at once with what it promised, `invite` turning a stranger away with nothing recorded, one agent taking contact unasked and a message reaching it. A hub: published to, queried through, an introduction carried and accepted, and a hub that is not one of this instance's refused. Not checked: mDNS on a real network (the endpoints here are bound to loopback, so nothing is announced or heard), a hub with more instances than three, and the clients against these ops.
## Limits

- Sessions on the machine an instance runs on still declare who they are. The trust boundary is the instance: anyone with a shell there acts as its owner.
- A relay, where one is turned on, sees that two instances talk and how much, not what they say.
