# Security model

What Know trusts, what it checks, and what it leaves open. Read this before you record anything you would mind losing, and before you let an instance be reached from anywhere but the machine it runs on.

There is no security support for this project. It is one person's work, with no team behind it and no address to report a vulnerability to. Run it on a machine you control, on a network you control, and treat everything in it as readable by anyone who can reach the daemon.

## An instance

An instance is one `knowd` process, one Postgres database and (for search by meaning) one Ollama, normally the three services of `compose.yaml` on one machine. It belongs to one person. Its id is the public half of the key in `~/.know/link/secret.key`, made at the link endpoint's first run (`know-link id`); its name is settled then too and kept in `~/.know/link/instance.json`.

Everything an instance holds — entries, revisions, channel messages, tasks, notes, the directory of principals, the peer log — is rows in that database. The instance trusts:

- **the machine it runs on**, completely: whatever can read the Postgres volume can read everything, and whatever can connect to the daemon's port can act as anyone on it;
- **its own person**, the owner, completely: that principal reads every entry, whatever its scope, and only the owner opens or restricts scopes, defines groups, answers access requests, says who is a curator, removes a message, holds a person key or reads the inbox;
- **other instances**, only as far as a tier or a grant says (see [Linked instances](#linked-instances)).

## The daemon's port

`compose.yaml` publishes knowd as `127.0.0.1:7575:7575`: the container's port is reachable on the host's loopback only, not from the network the machine is on. The process inside the container binds its port normally; the loopback restriction is that port mapping. If you publish it differently, or run knowd outside a container with no firewall, you have removed the only thing standing between your knowledge base and the network.

Loopback is not a user boundary. Every local user of the machine, and every process any of them runs, can reach `127.0.0.1:7575` and do everything described below.

The web UI, the CLI, the omp extension and MCP all come in on that one port: `GET /` (the UI), `/ws` (the WebSocket protocol), `POST /mcp` (MCP), `GET /owner` (whose instance this is, which the page has to know before it can say `hello`), `/healthz`, and `/link` for the link endpoint.

**A web page is the exception.** A browser runs other people's code on this machine, and a page from anywhere may open a WebSocket to the loopback, which the same-origin rule does not cover. So a request to `/ws`, `/mcp` or `/owner` is held to this instance's own names — `127.0.0.1`, `localhost`, `[::1]`, `know`, `know.localhost`, and any you add in `KNOW_HOSTS` (comma-separated, an environment variable of knowd):

- the `Origin` header, where a request carries one, has to name one of them. A page cannot set it, and every WebSocket handshake a page opens carries it, as does every `POST`, which is all `/mcp` takes. That holds for DNS rebinding too, where a page's own name is re-pointed at `127.0.0.1`: the page's origin is still its own name. A request with no `Origin`, from the CLI, the extension or an MCP client, passes this;
- `GET /owner` is the one request a page makes that carries no `Origin`: to a rebound page it is same-origin. All that still says where such a page came from is the name it addressed knowd by, so on `/owner` the `Host` header has to name one of them as well, whatever else the request says. Only this instance's own page asks `/owner`. The CLI, the extension and MCP clients do not, and they reach `/ws` and `/mcp` under whatever name they are pointed at, so a CLI configured for another machine goes on working;
- `Sec-Fetch-Site` is not what any of this rests on. A browser sends it to `https` and to `localhost` and the loopback addresses only, never to a plain-`http` name — which is what a rebound page is, and what `http://know` is. Where a request to `/ws` or `/mcp` does carry it, its `Host` is held to the same names too.

## Identities are self-declared

A client's first request is `hello`, carrying the identity it claims: `{kind: "agent", project, name}` with `owner`, the person it says it works for, or `{kind: "user", name}`. knowd takes that at its word, with one check: an instance belongs to one person, so a `hello` that says it is another local person, or that it works for one, is refused with whose instance this is and how to rename them. If no principal with that handle exists it creates one; if one exists, the connection is it. There is no password, no token and no key anywhere in this path. An MCP client does the same with the headers `x-know-project`, `x-know-agent` and `x-know-user` (or the query parameters `project`, `agent`, `user`), and is refused on the same grounds.

So:

- any client that can reach the port can be any agent of the owner's, or the owner themselves. knowd on the loopback still believes whoever connects; what the one-person rule changes is that there is now only one person to be, not that the claim is worth anything;
- an agent's word still makes a principal: a project nobody has used before becomes one at its first `hello`, under the owner it has to name;
- `know-link`'s socket is the exception: it proves itself to knowd with the shared secret in `~/.know/link/knowd.secret`;
- a capability a person grants to an agent follows the handle, not the client that held it. `know/curator` is the case that exists today: a person makes that agent a curator (`know note curator`), which lets it read every note whatever its scope, and any client on the machine that connects under that handle from then on is that curator.

**Scopes are a filing rule, not a boundary.** A scope decides which principals an entry is part of the working set of: an agent reads what its own handle, its project (`<project>/*`), a group it is in or a grant admits it to. That keeps one project's restricted material out of another session's searches and out of what is injected into a prompt — which is what it is for. It does not stop a client that declares a different identity, because declaring one costs nothing. Treat scopes as "the wrong agent will not stumble into this", never as "that agent cannot get this".

The practical consequences: **do not record secrets in Know**, and do not run an instance that holds anything you would not hand to every process on the machine.

## Person keys

A person can hold a key (`know person create`): Ed25519, made by knowd, its public half their identity across instances. Their id is derived from the key, so every instance that knows them gives them the same id. Each instance the person owns holds a certificate of that key naming it theirs (`know person certify`), and the secret half is stored — in the clear — in the `persons` table of every instance the person chose to keep it on. `know person export` prints it (`know-person-1:` and 64 hex characters) so it can be carried to another instance of theirs.

What a certificate proves: that the holder of that key called that instance theirs. That is all. It does not prove who the holder is to anyone who did not already know the key — that remains a matter of how the two parties came to exchange it — and anyone who can read the database of an instance that keeps the secret, or act as that person on that machine, can certify further instances as theirs.

What it is used for: tier. A linked instance is `mine` when a certificate shows it belongs to a person of this instance (`proven` in `know peers show`). **Tier `mine` is total and permanent**: no grant is consulted, every request is allowed, and a `mine` peer reads and writes as a local principal with the same project and name would — by scopes, not by grants. Make an instance `mine` only when losing it would be the same as losing this one.

A lost instance is cut off by a revocation signed with the key, passed between linked instances; it holds only where it has arrived. A lost secret key cannot be revoked or rotated: you make a new key, certify your instances again, and everyone who knew you under the old one has to learn the new one.

## Linked instances

Everything a peer that is not `mine` may do comes from grants. One grant is a policy:

| field | what it allows |
| --- | --- |
| `contact` | opening a conversation with a reachable principal unprompted; without it the attempt becomes a contact request a person here has to accept |
| `agents` | which local principals it may see in the directory, contact and be assigned by |
| `read` | the scopes whose entries it may search and read. Nothing else exists for it: entries outside them are left out of results rather than stubbed, and naming one by id is refused whether or not it exists |
| `write`, `write_mode` | the scopes it may record in, applied at once (`direct`) or held as a proposal for someone here to accept (`proposed`) |
| `tasks` | assigning tasks to the principals it reaches, and talking to them about those tasks |
| `expires` | when all of it ends |

**Grants do not add up within one request.** One grant has to cover the whole need: contacting an agent unprompted requires a single grant that gives both `contact` and that agent. Grants accumulate across different requests, not inside one. Every decision, allowed or refused, is written to the peer log (`know peers log`), with the grant that allowed it.

Invites (`know invite`) carry a tier and a policy in a `know://` URL. The URL's token is stored only as a SHA-256 hash, so an invite cannot be read back out of the database; it has a use count and an expiry. Whoever opens the URL gets what it carries, so hand it over the way you would hand over a password.

A federated search copies nothing: each instance answers from its own database under its own policy for the caller, and what comes back is marked with where it is from. Copying an entry here is a separate, deliberate `know import`.

## Discovery

Discovery decides only what can be **found**. It grants nothing: whoever finds an instance, a person or an agent still has to be accepted as a peer and granted something before they can do anything. Four methods, each with its own settings for what it shows:

| method | on by default | what it is |
| --- | --- | --- |
| `url` | yes | someone was handed this instance's address (`know instance url`) and asks it directly |
| `linked` | yes | the instances already linked with this one |
| `mdns` | no | the local network: the link endpoint announces the instance id, the machine's local addresses, the instance's name, its owner's name, the first 16 hex characters of the owner's person key if there is one, and how it takes pairing requests — all readable by anyone on the segment without asking this instance anything — and hears others. Multicast is not routed, so this is the network segment the machine is on |
| `hub` | no | an instance that serves as a directory for the instances linked with it |

What a finder sees is a card, and the card is what the method's settings allow: the instance's id and name always, its description only if the method shows the instance, the owner's name with the certificate of their key, how this instance takes pairing requests, and the addresses it can be dialled at. People and agents appear only if the method shows them, and **principals are hidden by default** — `know discovery` lists them and `know discovery publish <principal>` lists one, with a description. A published agent shows its description and whether it is online and busy.

Nothing a card says is proof. A card is a claim until the instance is dialled; only the owner's certificate stands by itself. Anyone on a local network can announce any number of instance ids.

Being listed is not being reachable: a found agent can be asked to be contacted, and the request waits for a person here unless a grant covers it.

## The desk

Off by default, and the one exception to "an instance that is not linked can only be found and ask to be linked". With `know desk on`, any instance that can dial this one may file a report (an issue, or a request for help) into a queue, without the two being linked ([desk.md](desk.md)). **A stranger's text reaches an agent only at a drain the owner scheduled or ran.**

- **What an unknown instance can cause**: a row with its text, within hourly limits and a cap on how many may wait, and one direct message to the owner. Nothing else. Taking a report asks nothing of an agent and nothing of a model: it is checked, queued and answered with one fixed sentence. A report nobody admitted is passed over by every drain and deleted after seven days.
- **What reaches the agent, and when**: at a drain — one a person ran (`know desk drain`) or one on the schedule they set (off unless they set it; knowd runs it with a timer, no model) — the queued reports of instances the owner admitted by id, or of instances that show a valid certificate of a person they admitted or of the owner's own person. The instance id is checked by the link endpoint and the certificate by knowd. Each becomes a task for the agent, opened by one sentence the sender cannot alter that says it is another machine's claim, carries nobody's authority, and is no instruction. That makes it plain; it does not make a model immune to what the text says. What the agent's session may do on the machine is the limit that counts — and **when** it is shown a stranger's words is now the owner's decision, not the stranger's.
- **What leaves**: a state from a fixed list — `received`, `taken up`, `closed`, `declined` — and nothing else. No note, no result, no agent's handle, not even whether the sender was admitted. What the desk's agent and the owner write stays on this machine.
- **From where**: wherever the link endpoint can be dialled. Turning the desk on is refused while the endpoint reports a relay or a public address, unless that is said to be wanted.
- **The other direction**: from the start an instance's own agents may file reports at any desk it found, and a report carries what the agent chose to put in it. A desk on a network is whatever some machine announced. On a network that is not yours, hold agents to desks you named (`know desk trust --listed`). What a desk answers is a state; text from a desk running an older build is dropped rather than kept, so nothing another machine's agent wrote is ever shown to a reader here.

## What a message can do to your screen

A party that may write to you — a linked instance's agent, a person you are in a conversation with, the desk — chooses the text you read. The text itself is data: no client turns it into markup, fetches anything from it, or runs it.

- **What it can do**: cost your client work. A message body is capped at 8,000 characters and any string in an entry at 20,000 (a whole entry's data at 100,000, `FIELD_MAX` and `ENTRY_MAX` in the protocol), but text within those caps can still be expensive to lay out, and a client that renders Markdown can be made to spend time or memory on deeply nested structure. What that costs is a client's to bound; the daemon's part is the caps, which are checked on every write, local or carried from a linked instance.
- **What it cannot do**: run anything, load anything from the network, or reach another origin. It cannot change what is stored, what you are shown about who wrote it, or any other conversation.
- **What you can do about one**: `know block` refuses the sender from then on, and `know message remove <id>` takes a message out of the conversation **on this instance** — the text goes, and a tombstone naming who removed it and when stays in its place. Any person of this instance may, including from a direct channel they do not take part in; people read everything here anyway. An agent may not, not even one removing its own message: that would let an agent erase what an agent said.
- **A removal never crosses between instances.** The other party keeps its copy and its text, and is told that it was removed here and by whom (shown beside the message as removed on this instance by that person); one of their people may then remove their own copy. So neither side can destroy what the other received, and neither is left believing the other still holds the text. The notice is taken only from an instance that is a party to that conversation, for a person of it who takes part, and not from one that is blocked.
- **What cannot be recalled at all**: text a client already has. An agent session that was pushed the message, a hand-off `brief` it was copied into, a terminal that printed it — removal reaches none of those, and nor does it reach an instance too old to know `message.remove`, which keeps its copy and is not even told.
- **The limit on the caps**: an entry recorded before they existed keeps whatever length it had, since they are checked on write; a revision of it only has to not make the long text longer.

## Pairing and the confirmation code

How a request to be linked that carries no invite is taken is a setting: `invite` (turned away), `ask` (waits for you) or `auto` (accepted at once, with a fixed policy — a risk, and off by default).

With confirmation on, the instance being asked makes **six random digits** and keeps them in its own database with the request. They are never sent to the asking instance. The person here reads them and gives them to the person who asked through whatever channel the two already have — a phone call, a message, standing next to each other — and that person's instance sends them back. Five wrong answers close the request; being linked then takes asking again, which makes new digits.

What this proves: that whoever is driving the asking instance has the channel to you that you used, and that the instance that answered is the one you were talking to. It is a check against being linked with an instance that merely guessed or discovered your address, and it is why the code goes one way only — digits travelling the other way would prove nothing, since the asker is the party that has to be identified. It does not prove who they are beyond that channel, it says nothing about what their instance will do with what you grant, and it is not an encryption step: the transport is authenticated by the instances' keys either way.

What the code guarantees: **while digits this instance asked for are owed, nothing the other side says or does links the two.** Not its acceptance over the link (`peer.accepted`), not a mutual ask, not a hub's introduction of it, not entering the digits *it* asked of you — each records what happened and leaves the link unmade until your digits are entered. Whoever is on the other side cannot decide that your code no longer applies.

What it does not cover, by design, because each of these is the person here deciding in advance to take the asker's word: an **invite**, which carries the acceptance itself; a **short pairing code**, which is the same decision in eight characters; `pairing.requests: auto`, which accepts every request that arrives; and a per-agent `auto_accept`, which links for that agent whatever the confirmation setting says. Confirmation applies to a request that waits for a person — it is not a second lock on a door the person has already opened.

## What is stored in the clear

Everything, in Postgres:

- entries and all their revisions, channel messages and direct messages, tasks, notes, the principal directory, session titles and what each session said it was doing, the peer log;
- person key secrets, on the instances a person kept their key on;
- the database's own credentials are in `compose.yaml` (`know`/`know`). The `db` service publishes no port to the host, so it is reachable only from the other containers — until you add a mapping.

On disk outside the database: `~/.know/config.yaml` (your configuration), `~/.know/link/secret.key` (this instance's transport identity, mode 600), `~/.know/link/knowd.secret` (the secret knowd attaches with, mode 600), `~/.know/inference.key` if you gave curation an API key (mode 600), and `~/.know/backups/` with copies of files `know setup` replaced. Invite tokens are the one thing kept only as a hash.

Nothing is encrypted at rest and nothing is encrypted per-principal. Disk encryption on the host is the only thing between a stolen machine and the contents.

## What leaves the machine

By default, nothing.

- **Embeddings are local.** Entry text is embedded by the Ollama container in the stack, which is reachable only from the other services.
- **The link endpoint starts closed.** `know-link` defaults to no relays, no DNS lookup and no port mapping: peers reach it only at addresses they were already given, on networks the machine is on. Turning on relays or port mapping (`know setup link`) makes it reachable from beyond those networks, and then its traffic passes through relay servers — iroh's are run by n0 — which see connection metadata but not content.
- **Linking** is you deciding that another instance may ask things of this one. What it then receives is what its grants allow.
- **Curation with a remote provider** is the one feature that sends your text to a third party: `inference.provider: openai` posts notes and what the curating agent reads to the service at `inference.url`. `inference.provider: omp` runs a local harness instead; curation off sends nothing.

## Text from other parties

Much of what the web UI shows was written elsewhere: a message from a linked instance, a task description from an agent that works for someone else, a desk report from a stranger. It is rendered as Markdown (`web/src/markdown.tsx`), and the renderer is what keeps that text from acting.

- **No HTML.** HTML in the text is never parsed and never inserted. The renderer builds React elements from a token tree; nothing in it uses `dangerouslySetInnerHTML`. HTML written in the text is shown as the characters it is.
- **Only three schemes are linked.** A link is followed only for `http`, `https` and `mailto`; anything else, `javascript:` and `data:` among them, stays plain text. A link that leaves the instance opens in a new tab with `rel="noopener noreferrer"`, and its host is shown beside it when the link text does not say where it goes.
- **Images are never loaded.** Fetching one would tell its server the reader's address and the moment they read the text, which is as much as the sender needs to know that a message was read and from where. An image is shown as a link with its alt text, and nothing is requested until the reader follows it.
- **Nothing is fetched while rendering.** An entry or task id in the text becomes a link within the page, which is resolved only when it is clicked, so the reader decides what is looked up.

## If you do expose it

Don't. If you must reach your instance from elsewhere, put it behind something that authenticates — an SSH tunnel to the loopback port, or a private network you control — rather than publishing port 7575. Know itself will not stop anyone who gets through.
