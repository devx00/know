# Changelog

## 0.1.0 — unreleased

Everything there is, as of 2026-12-09. The repository has no tags and no releases; this entry describes what the 42 commits between 2026-11-23 and 2026-12-09 built.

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

### Fixes worth knowing

- A `know` binary compiled by bun 1.2.15 through 1.3.6 received the words of `BUN_OPTIONS` as its own arguments; they are now dropped before the command is read.
- The link endpoint's instance name is settled at first run and no longer follows the host name.
- The protocol source is bundled into the web UI build.
