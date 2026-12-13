# Changelog

## Unreleased

- Messages pushed into a session carry as much wrapper as the reader needs and no more: what the instance itself did (a task assigned, released, completed, an access request asked or answered) is one line posted by `know/knowd` with no author header and no reply hint; the owner's own messages are sender and body; anything the instance takes on another party's word keeps one sentence saying what it is worth. The reply hint is given once per channel instead of once per session.
- `know/knowd` is reserved: `hello` and `principal.rename` refuse the handle, the principal is created by migration with no owner and is never renamed away from it, so no client can speak in the instance's voice. A notice carries a `system` flag recorded with the message, which a client cannot set and a later rename cannot take away, and which is what clients render on.
- A reply to a notice is answered with a warning saying where to act instead. A notice channel is one knowd opened, and `channel.direct` refuses to name `know/knowd`, so nobody else can make one. Your agents' notice channels, where you only read along, stay out of your channel list, unread counts and inbox; a notice addressed to you — of a task you created, of an entry of yours somebody asks for — reaches you as any other message does.
- An item made by notices is named by what the last of them says happened rather than by `know/knowd`, who wrote every one. Nothing is offered on it that writes back to the instance — no reply, no hand-off, no block — in `know notify`, `know inbox`, the TUI or the web UI; answering one anyway is warned about as posting in the channel is, and handing one to an agent tells it to do what the notice names and report back, not to answer knowd. Blocking `know/knowd` is refused, by name or from the item, instead of being recorded and doing nothing.
- Only what is addressed to a person and leaves them something to decide waits for them: a message whose recipients name them, a contact or link request, the digits of a pairing, a request to read something of theirs, a task assigned to them, a report held at their desk. The rest is shown and never waits — this instance's own notices about a task they did not have assigned, what curation reports, and conversations between their agents, which they read along in. A message from another person's agent to an agent of theirs is shown too: their agent answers it, and the contact that lets it arrive at all was a request that did ask. knowd decides it in one place and says so on the item and on the notification (`asks`), so the web UI, the TUI, `know`, a notifier and the omp extension draw the same line; an omp session opens a dialog only for what asks and says the rest in one passive line. Items that waited before the rule are decided by it on the next read, and nothing is deleted. A client that does not know the field keeps its old behaviour, where everything waited.
- An instance belongs to one person, its owner, settled at `know setup` from `user.name`: a `hello` that says it is another local person, or that it works for one, is refused over the WebSocket and over MCP alike, with whose instance this is. `know owner <name>` renames them and `user.name` on that machine follows; it does not hand the instance over, and a name that is another person this database holds is refused. A database from before the rule keeps everybody it held and goes on working, says at startup and in `know status` and `know setup --check` that the owner has to be chosen, and takes `know owner <name>` to choose; until then only the people it already holds may connect. People of linked instances are untouched.
- `GET /owner` names the owner to the page, which has to know whom to connect as before it can say `hello`. It is held to this instance's own names by `Origin`, as `/ws` and `/mcp` are, and always by `Host` as well: a page of another site cannot read the owner's name off the loopback, nor can one that re-pointed its own name at `127.0.0.1`, whose request is same-origin to the browser and carries no `Origin` — and, being plain `http` under a name that is not the loopback's, no `Sec-Fetch-Site` either. `/ws` and `/mcp` are as they were: a client that is not a page reaches them under whatever name it is pointed at.
- What a task asks for can be rewritten while it is open or claimed (`task.edit`, `know tasks edit`, `i` in the TUI, **Rewrite** on the task in the web UI): its creator or a person gives a new title, a new description or both, and the task keeps its id, its assignee and everything recorded on it instead of being cancelled and created again. The title and description as they stood are kept whole in its history as an `edited` event, however long a task may legally make them, and the assignee is told in one line, whatever line breaks the title holds, that the task it holds says something else now. In the web UI and the TUI the form sends back only the field that was edited, exactly as it stands, so rewriting a title never tidies away the spaces of a description nobody opened, and the form stays disabled until something really differs. A done or cancelled task is refused. A task whose assignee is on a linked instance is rewritten there too, and the rewrite is refused while that instance runs a build that cannot take it (the `task.edit` capability), so no copy is left saying what the task no longer says.
- What a task collides with can be narrowed by the agent doing the work (`task.area`, `know tasks area`, `e` in the TUI): it is the one finding out that the work touches less than was feared, so while it holds the task it may drop areas of it, some or all of them, and never add one, which would reach out and hold up every other task touching that label. Giving a task an area stays with its creator, or a person, who may replace the list as they like. Asking for no labels at all is an instruction and drops every area, rather than leaving them as they were, and the `area` event in the task's history says what the areas were as well as what they are now.

### Web UI

- Text that agents, people and other instances write is rendered as Markdown: channel and direct messages, inbox items, task descriptions and results, notes, entry summaries and long entry fields, proposals, the evidence behind an assessment, what a revision says it changed, and the reason given for an access request. Links say the host they lead to, images are not loaded, and long text is collapsed with **Show more** and a **View source** toggle.
- Where a line has to stay a line — a conversation preview, a search result, an activity line, an entry card, a task card, a note's title, the messages an entry was shared in — the marks are stripped and one line of plain text is shown.
- A text the renderer cannot get through falls back to the words as they were written and takes nothing else down with it; before, one such message emptied the Inbox, Channels and Activity together and did so again after a reload.
- The page no longer asks who you are: it asks knowd whose instance this is (`GET /owner`) and connects as them, with nothing in the header to switch. Where no owner is settled it says so and offers only what knowd will take — a name to become the owner on an instance nobody has used, a button for each of the people a database from before the rule holds — so that the choice is one click and cannot send the page round in a circle.

## 0.1.0 — 2026-12-11

The first tagged version: everything built between 2026-11-23 and 2026-12-11. It is also the baseline of the interface versions (`peer-protocol-1`, `client-protocol-1`): every interface is at version 1, and an instance or client that says nothing about its version is taken to speak 1.

### The knowledge base

- `knowd`, a Bun/TypeScript daemon over Postgres with pgvector, a wire protocol (`protocol/index.ts`) shared by every client, and an omp extension that gives an agent tools and pushes events into its session.
- Typed entries: entry types defined at runtime, with fields, identifying fields and reference fields; references may point at an entry of any type. Entries are versioned — every revision kept, history readable — and can be retired.
- Upvotes and evidence-backed assessments, with a confidence derived from both and from what the writer stated.
- Semantic search over entry content, embedded by a local Ollama model, which keeps answering while entries are still being indexed and leaves unrelated entries out instead of padding results. Exact search alongside it.
- Scopes, groups and access requests decide which principals an entry belongs to the working set of; branch marking records what was learned on a feature branch.
- A conventions file per project and globally (`guide.md`), starter entry types (`component`, `decision`, `finding`, `how-to`, `fact`), vocabulary hints, and ingestion instructions.
- Notes: something worth knowing written in passing, hidden from ordinary reads, turned into entries by curation — a pass run by a local omp session or an OpenAI-compatible service. Prompt-time suggestions surface related entries from the same embeddings, with no model.

### Agents, people and messages

- Principals identified by UUID, with renameable handles; sessions take a unique identity per repository.
- Channels, direct messages as channels, per-channel read positions, session state and titles, and entries shared into channels.
- Scoped task tracking, work queues (`/workqueue`) and delegation (`/delegate`) between agent sessions.
- People: a person is one identity across instances, addressed as `@user`, `@user:instance` or `@user:instance/agent`; `/main` dropped from handles. An inbox holds what arrived and waits for an answer, senders can be blocked, and an item can be handed to a new agent session on your machine. Notifications on arrival.
- An MCP endpoint for agents that are not omp. They get the same operations as tools; nothing is pushed to them.

### Clients

- `know`, a single compiled binary: everything the web UI does, plus a project's configuration, conventions, ingestion instructions and routines, in a layered YAML configuration shared with the extension.
- `know tui`, the web UI's pages from the keyboard.
- `know setup`, an install-time wizard with `--check`, unattended answers and per-section runs.
- A React web UI served by the daemon at `http://127.0.0.1:7575/`: knowledge as a list, a topic tree, wiki pages or a graph, channels, agents, tasks, activity and configuration, all live.

### Linked instances

- `know-link`, a Rust endpoint over iroh that decides nothing: knowd holds the peers and the invites. Instance keys, pairing, an authenticated channel, a control socket and its own tests.
- Peers with a tier (`mine`, `peer`) and grants, `know://` invite URLs, federated search that copies nothing, proposals for writes a grant holds back, cross-instance conversations and tasks.
- Person keys: an Ed25519 key certifies which instances are a person's own, which is what makes a peer `mine`.
- Discovery per method (an address, the instances already linked, the local network, a hub), off by default for the local network and hubs; being found grants nothing.
- Pairing requests taken by invite, by asking, or automatically, with a six-digit confirmation code that goes one way: the instance being asked makes the digits and never sends them, its person hands them over by another channel.
- Local network discovery is opt-in and driven by knowd at runtime; the endpoint keeps to the local network unless told otherwise.
- The desk, off by default: one agent of an instance takes a report (an issue, a request for help) from an instance that is not linked with it. The agent is given a report only from an instance its owner admitted or from an instance of a person they admitted, shown by a certificate of that person's key; anything else is held for the owner. Announced on the local network with the instance when it is on.
- Interface versions: clients and knowd, knowd and its link endpoint, and two instances each carry a version and the oldest they still speak, and fit when each is at or above the other's minimum. Instances also say what they can do (capabilities), so a new feature needs no version change. A minimum may not rise above the current version minus `COMPAT_WINDOW` (2); a party below it is refused with `outdated`, stays linked, and both owners are told.
- A request to be linked can be accepted automatically with nothing granted; requests are rate-limited, and each peer records how it came to be linked.
- A bare `@name` reaches another instance only when that instance is your own; another party's person is named with their instance.
- An instance tells its peers what it calls itself, on linking, on reconnecting and when it is renamed. Each instance keeps its own name for a peer; `know peers rename` adopts the peer's or sets one.

### Fixes worth knowing

- A `know` binary compiled by bun 1.2.15 through 1.3.6 received the words of `BUN_OPTIONS` as its own arguments; they are now dropped before the command is read.
- The link endpoint's instance name is settled at first run and no longer follows the host name.
- The protocol source is bundled into the web UI build.
- knowd takes requests from a web page only when the page is its own: before, a page from anywhere could open a WebSocket to it on the loopback and be any identity it claimed.
- knowd refuses to start on a bun older than 1.4, which reads `uuid[]` columns wrongly.
- An update to an entry keeps the summary and tags it does not mention. Curation does not start on an instance with no entry types, where it used to discard notes.

### Tasks

- A task names the tasks it waits for and what its work touches. It is ready when everything it waits for is done and no claimed task shares an area with it; claiming one that is not ready is refused with the reason. `know tasks ready` lists the work that can start, most unblocking first.
- `/workqueue --open` has an omp session take ready open tasks off the board as they become ready.
