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

Phase 3 took every decision out of the endpoint. What this section says of invites and `invites.json`, the peer store and `peers.json`, `link.pair`, the commands `invite`, `pair`, `peers` and `unpair`, one-way messages between instances, commands that start an endpoint of their own, and the connection to `/ws` no longer holds: see "Phase 3 as built (`know-link`)". The key, the framing, the two ALPNs and what was observed of iroh stand.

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

**Starting at login (macOS).** `know-link` runs on the host, not in the colima VM with `knowd`: inside the VM it would sit behind one more address translation and seldom get a direct path. A launch agent does it; see "Phase 3 as built (`know-link`)" for the file and how to install it.

**For the phases that follow.**

- A URL should be able to carry the issuer's relay (`relay=<url>`) beside `hint`. Then pairing across the internet needs no lookup service, and an instance on a private relay can be invited to. The parser already ignores parameters it does not know, and accepts `hint` more than once.
- Invites here only pair. When grants arrive (phase 3) the token has to name its grant, and `knowd` should issue and redeem it; `invites.json` then goes.
- A hub (phase 6) is the natural host for a relay, and its peer list for the relay's access callback.
- Instances on one network with no internet find each other only by hint. iroh's mDNS lookup is a separate crate (`iroh-mdns-address-lookup`) and would cover that.

### knowd ↔ know-link

The contract between the two processes of one instance. The types are in `protocol/index.ts` (`LinkRequest`, `LinkCommand`, `LinkSent`, `LinkPush`, `LinkPeer`, `LinkCode`, and `PeerRequest` for what travels inside); this section says how they are used. It replaces three things of phase 2: `know-link` no longer redeems invites (`invites.json` goes), no longer decides who is a peer (`peers.json` may stay as a cache of where a peer was reached, nothing more), and no longer answers `link.pair` itself.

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
| `link.hello` | `secret`, `version: 1`, `instance: { id, name }`, `hints: ["host:port", ...]`, `relays: ["https://...", ...]` | `{ version: 1, peers: LinkPeer[] }` |
| `link.update` | any of `name`, `hints`, `relays`, when they change | `{}` |
| `link.request` | `from: <instance id>`, `alpn: "pair" \| "link"`, `req: { op, ... }` | whatever the op answers |

`instance.id` is the public key in lowercase hex, 64 characters; `knowd` takes id and name as given and uses `hints` and `relays` for the `hint=` and `relay=` of the URLs it issues. `LinkPeer` is `{ id, name, hints, relays }`.

`link.request` is how a request from another instance reaches `knowd`. On either ALPN, when a request frame arrives on a stream whose op is not `link.ping` or `link.whoami`, `know-link` sends `link.request` with the frame's `req` unread and unchanged, `from` set to the id the TLS handshake authenticated, and `alpn` saying which protocol it came on. `knowd`'s response is the response for the instance: `know-link` writes it to the stream with the stream request's `id`, keeping `ok`, `result`, `error` and `code`. If `knowd` is away or has not answered within 30s, `know-link` answers the instance itself with code `internal`.

One-way: `{ "push": "link.peer", "peer": <instance id>, "connected": true | false }` whenever a connection to a peer comes up or goes away. `knowd` uses it for `PeerInfo.connected` and to deliver what it still owes a peer that came up.

**knowd → know-link**

| Request | Fields | Result |
| --- | --- | --- |
| `link.send` | `to: <instance id>`, `alpn`, `req: { op, ... }`, `hints`, `relays`, `timeout_ms` | `{ response }` |

`know-link` opens a stream to `to` on the ALPN named (using its connection, or dialling: `hints` and `relays` first, then by id), writes `{ id, req }`, reads one response frame and returns it without its `id` as `response`: `{ ok: true, result }` or `{ ok: false, error, code }`. A refusal by the other instance is thus a successful `link.send`. `link.send` itself fails only when no response was read, with one of four codes: `unreachable` (no connection; nothing was sent), `not_accepted` (the instance closed the connection with application code 1: this instance is not its peer), `timeout` and `lost` (the request went out; whether it was acted on is not known). On `pair`, `to` need not be in the peer list. A request is tried once; `knowd` repeats what is safe to repeat.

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

### Phase 3 as built (knowd)

Migration `017_peers.sql`; `daemon/src/link.ts` (the socket to `know-link`), `peers.ts` (peers, grants, invites, requests, log, discoverability) and `peering.ts` (what crosses between instances, both ways). Client ops and the peer protocol are in `protocol/index.ts`.

**Where things are kept.** One row `instance` (id, name, hints and relays as the endpoint reported them; the default for discoverability). `peers`: id, the name this instance calls it by, what it calls itself, tier, status, when accepted, last seen, whether the endpoint has a connection. `peer_grants`, `invites` (the SHA-256 of the token only), `contact_requests`, `peer_log`, `principal_cards`, `peer_outbox`.

**Peers.** A peer is `pending` (it asked), `requested` (this instance asked it), `accepted`, or removed. Two instances that each asked the other are linked. Tier `mine` may do everything and needs no grant; it is set by a person (`peer.set`, `peer.accept`, `peer.connect` with `tier: "mine"`) or by an invite issued with it. The person key of the Identity section does not exist yet, so "mine" is a person's word on each side, not something the instances prove to each other.

**Grants.** `peer.grant` records one grant for a peer or for one remote principal of it: `contact`, `agents` (all, or a list of local principals), `read` and `write` scopes with `write_mode`, `tasks`, an expiry. A request is allowed when one live grant covers all of what it needs. In this phase `contact` and `agents` are enforced; `read`, `write`, `write_mode` and `tasks` are stored and shown and wait for the ops that use them. Each request of a peer is logged with the grant that allowed it or the reason it was refused (`peer.log`).

**Invites and URLs.** `invite.create` returns `know://<instance id>[/<principal uuid>]?name=<handle>&hint=<host:port>&relay=<url>&invite=<token>`, hints and relays being what the endpoint reported; the token (160 random bits, base32) is in the URL and nowhere else. An invite names the tier and the grant it starts, optionally for the redeeming principal alone (`per_principal`), how often it can be redeemed, how long it can be redeemed (`valid_for`, a day unless said), and how long its grant lasts once started (`expires_in`) or until when (`expires`). With `principal`, the grant always includes contact with and reach of that principal. `peer.url` gives the same address without a token, to any caller. `peer.connect` takes a URL: with an invite the instances are linked at once; without, the other instance records a pending peer and a contact request, and its owner accepts with `contact.resolve` or `peer.accept`, on which it tells the asking instance (`peer.accepted`).

**Remote principals.** A principal of a peer is a row in `principals` with `home` set and the UUID its home issued; its handle is `<project>/<name>@<peer name>`, derived, so renaming the peer (`peer.set`) renames them all. It is made known when first seen: in a directory, in a URL's answer, or as a participant. Every place that takes a principal resolves it by UUID or by that handle. An instance vouches only for its own: a description whose `home` is not the sending instance, or whose id is known here under another home (a local principal included), is refused. No scope selector matches a remote principal and a remote person has none of a person's rights; `hello` cannot take a remote principal, scopes cannot be granted to one, tasks cannot be assigned to one, and only its home renames it.

**What a peer can ask** (`PeerRequest`): `peer.pair`, `peer.accepted`, `peer.directory`, `peer.direct`, `peer.message`. Nothing else: a peer's request never reaches the handlers of the client protocol.

- *Directory.* A peer sees the local principals that are listed (`discovery.set`: per principal, or the default, which starts as hidden) and those a live grant lets it reach; a `mine` peer sees all. Each comes with its card: description, whether it is connected, the state of its busiest session.
- *Direct channels.* `channel.direct` with a remote principal asks its home to open its copy first (`peer.direct`); that instance adds its owners, and both hold a channel of the same name with the same participants, since the name is derived from the participants' UUIDs. It needs a grant with `contact` that reaches every agent asked for. Without one, a contact request is recorded for the owner and the caller is told what is missing and who can grant it; nothing is opened.
- *Messages.* `channel.post` in such a channel delivers to the other instance first, under the message's id. Refused there, nothing is posted here and the poster is told why. Unreachable there, the message is posted here, reported as `undelivered`, and delivered in order when the peer is back (a repeated delivery changes nothing). The receiving instance pushes it to its participants' sessions like any message. A conversation a peer opened accepts its messages while a live grant still reaches the local participants, so expiry and revocation close it for the peer; the local side can keep writing into it. A conversation opened from here accepts the peer's replies as long as the instances are linked.

**Departures from the design text.**

- `handle@instance-name` uses the name this instance has for the peer (unique here, a slug of what the peer calls itself, changeable), not a name the peer chooses.
- A remote principal can only be named once this instance has seen it; there is no lookup of an unseen `handle@instance` at the time of naming. `peer.directory` or a URL makes it known.
- A direct channel spans this instance and one other; principals of two other instances in one channel are refused.
- Sharing an entry by id in a channel with remote participants is refused: the other instance does not hold the entry.
- Knowledge reads by peers (`entry.query`, `entry.get` under `read`), tasks and writes are not built; the grant already carries their settings.
- `peer.list`, `peer.directory`, `peer.url`, `peer.connect` (tier `peer`), `instance.get` and `discovery.list` are open to agents. Everything that decides about access is for people only.

**Limits of this phase.**

- Anyone who can dial `know/pair/1` can leave a pending peer, a contact request and descriptions of up to 50 principals. Nothing limits how often.
- An instance that comes back under a new key is a new instance: principals known here under its old id cannot be claimed by the new one.
- An instance learns that a peer removed it only when it next asks something (`not_accepted`), and its own record changes only when it connects again.
- A message refused by the peer after it was queued for later delivery stays posted here; it is kept in `peer_outbox` with the refusal, and only `peer.list`'s count of undelivered messages no longer includes it.
- Read positions are each instance's own; neither learns how far the other side has read.

**What running over the real endpoints changed** (two `knowd` on scratch databases, two `know-link` processes on one Mac, no relay and no lookup):

- `peer.pair` carries the sender's `hints` and `relays`. An instance that came by a URL was otherwise unreachable for the one it asked: that one had no address to say `peer.accepted` to.
- `peer.connect` with a URL that has no addresses uses those already known for the instance.
- An instance that is linked already may present the invite it was linked by again; the spent invite starts nothing and the link stands.
- An instance id has to be a public key: `peer.accept` with a full id and `peer.connect` refuse 64 hex characters that are none (about half of all are not). Before, one such id in the peer list made the endpoint drop the whole list and, after its next start, fail to attach at all. The endpoint now leaves out an entry it cannot read and keeps the rest (`listed_peers` in `link/src/knowd.rs`, with a test).
- A posted message waits 5s for the other instance, not the 20s of other requests, before it is posted here and queued.
- A queued request is tried again when the peer's endpoint answers `internal` (its `knowd` is away) and, up to six times, when it turns this instance away: an endpoint that has just started accepts nobody until its `knowd` has attached, which looks the same as having been removed.

### Running a linked instance

1. Build and start the endpoint on the host: `cargo install --path link --locked`, then `know-link run` (or the launch agent, see below). Its first start creates `~/.know/link/knowd.secret`.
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

**Commands.** `id`; `name [<name>]`, which also has the running endpoint tell `knowd` (`link.update`); `run [--knowd ws://127.0.0.1:7575/link]` (`KNOW_LINK_KNOWD`) with `--relay <url>`, `--no-relay`, `--no-lookup`, `--bind <addr>`; `ping <id | start of id | name> [--count N]` and `status [--json]`, both answered by the running endpoint and failing without one. A peer's name is the name `knowd` has for it. `status` shows the attachment (`attached`, `not connected (...)`, or `refused (<code>: ...)`), the relays and hints reported to `knowd`, and the peers `knowd` listed with which are connected.

**Port.** The endpoint binds UDP 7576 on every interface, so that the hints in URLs outlive a restart and the port can be forwarded. If the port is taken (a second instance on one machine) it logs a warning and takes a free one. `--bind` names exact addresses instead, one per address family, and fails if they are taken.

**What `knowd` is told.** `hints`: the addresses the endpoint is bound to and the public one the relay observed, as `ip:port`, the address of the default route first, then other private ones, then public ones; loopback only when there is nothing else; link-local IPv6 never. `relays`: the home relay's URL, once connected to one. Both are in `link.hello` as they are at that moment, and a `link.update` follows a second after they change (so the relay usually arrives in an update a few seconds after start).

**Dialling.** For `link.send` on `link` the endpoint uses the connection it has to the peer, whichever side dialled it. With none, it dials the addresses of the `link.send`, those `knowd` listed for the peer, those in `reached.json`, and looks the instance up by id unless `--no-lookup`. On `pair` it dials a connection of its own with the addresses of the `link.send` (and lookup by id), sends the one request, and closes.

**The gate.** Until `knowd` has attached once after a start, nobody is accepted on `know/link/1`: the list is not kept on disk. From then on the last list holds while `knowd` is away. On `know/pair/1` 32 instances are served at a time; each has 10s to send its one request.

**Codes `link.send` fails with.** Besides the four of the contract: `bad_request` when `to` is not in the peer list (on `link`), is this instance, or the request cannot be read (`alpn`, `req` without `op`, `timeout_ms` of 0); `unsupported` for an op that is not `link.send`. `timeout_ms` is capped at five minutes. An instance that closes its connection while shutting down, or whose connection breaks, is `lost`.

**Starting at login (macOS).** `link/macos/dev.know.link.plist` is the launch agent, usable as it is:

```sh
cargo install --path link --locked        # the binary goes to ~/.cargo/bin/know-link
cp link/macos/dev.know.link.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.know.link.plist
```

It starts the endpoint now and at every login, restarts it if it exits, and logs to `~/Library/Logs/know-link.log`; `knowd` need not be up first. `launchctl bootout gui/$(id -u)/dev.know.link` stops it. Tried under launchd with a copy that runs on loopback only: it started, `know-link status` answered, and `bootout` ended it with a clean shutdown in the log. Not tried: across a login, and with the network, where macOS may ask once whether the program may reach devices on the local network (without that, only relayed paths work). A build signed ad hoc is a new program to macOS each time, so a released binary should carry a stable signature.

**Checked.** Against a stand-in `knowd` that speaks the contract (`link/tests/it/`): a request carried from one `knowd` to the other and the response back, unread; the gate following `link.peers`, with a removed peer cut; `know/pair/1` passing a stranger through and the gate open before the answer leaves; each failure code; `link.peer` pushes; reattaching after `knowd` restarts, with the gate rebuilt; a refused secret. Over the public relays (`cargo test -- --ignored`): an instance reached with only its relay URL and no lookup, and one found by its id alone. Against the `knowd` of this phase (two of them on a scratch database, two endpoints on one Mac): `link.hello` with the secret file's content, `invite.create` giving a URL with the reported `hint=` and `relay=`, `peer.connect` redeeming it, both `peer.list`s showing the other `accepted` and `connected`, `peer.remove` cutting the peer (`not_accepted` at the other side), and the endpoint reattaching half a second after `knowd` restarted.

## Limits

- Sessions on the machine an instance runs on still declare who they are. The trust boundary is the instance: anyone with a shell there acts as its owner.
- A relay sees that two instances talk and how much, not what they say.
