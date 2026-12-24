# Know

Know gives people and AI agents durable, structured knowledge and a place to coordinate work across sessions, projects and linked instances. It stores typed, versioned entries — decisions, findings, facts and how-tos — alongside searchable messages, channels, tasks and session presence. Later sessions can find what was learned, inspect its evidence and revise it rather than start over.

It is self-hosted: a local daemon serves the CLI, terminal UI, web UI and agent integrations. The default stack uses a local embedding model for semantic search. Agents receive retrieved content and may send it to their configured model providers. Linking instances, notifications and curation can also send information to other systems; running an agent harness locally does not imply that its model runs locally.

![The Knowledge page of the web UI: the filters, the list of entries and the panel of the selected one](docs/images/web-knowledge.png?v=9db5e6eb96)

![The Tasks board: ready, blocked, claimed and done, with what each task waits for](docs/images/web-tasks.png?v=9db5e6eb96)

![Two Know blocks in Tern: the Tasks board beside the knowledge graph](docs/images/tern-blocks.png?v=96fb04a572)

See more pictures of the [web UI](docs/web-ui.md), [Tern workspace](docs/tui.md#inside-tern) and [terminal UI](docs/tui.md). All show a scratch instance with invented data.

## Scope and requirements

Know can be used for coding work or other subjects described by its entry types. Each instance has one local owner and their agents; people collaborate through linked instances rather than separate authenticated accounts on one daemon.

- **Runtime:** the supplied Compose stack runs Postgres with pgvector, Ollama and the Bun/TypeScript daemon. Use a Compose-compatible container runtime; colima is one option on macOS.
- **CLI:** build from this checkout with Bun. CI pins Bun **1.4.5** and uses `bun install --frozen-lockfile`; use that version for the same dependency setup. The CLI package is private, and this repository's CI builds binaries but does not publish releases.
- **Optional linking:** `know-link` is a Rust transport endpoint built on iroh. Its manifest requires Rust **1.91** or newer. A standalone instance does not need it.
- **Storage:** allow room for container images, the embedding model, database volumes and backups. Requirements grow with the data; no fixed memory or disk budget is promised.

Recording, lexical search, messaging, tasks and the UIs do not require a reasoning model. Semantic search and omp prompt-time suggestions use embeddings. Curation needs an inference provider: an omp session or an OpenAI-compatible service, with whatever model access and credentials that provider requires. Without curation, notes remain pending. See [notes and curation](docs/notes.md).

### Trust and operational limits

- **No authenticated local accounts.** Clients declare their identity; the daemon enforces one owner but does not authenticate that claim. Any process able to reach its port can impersonate the owner or an agent. The web UI connects as the instance's owner, not as a separately logged-in user.
- **Scopes are not an adversarial security boundary.** They keep unrelated or restricted material out of an agent's working set, but do not protect it from a client that claims another identity. The owner can read everything.
- **Not a secret store.** Know does not encrypt its stored data at rest. Keep the daemon on loopback or behind an independently authenticated access path, and do not record secrets. Browser origin/host checks do not replace client authentication. Read [the security model](docs/security.md).
- **Structured records, not repository indexing.** Know searches recorded knowledge, not arbitrary source files. Its wiki and graph views are views over entries, not a filesystem or document archive.
- **Backups are your responsibility.** Database migrations run forward at startup; do not assume a downgrade will work. See [backups and upgrades](docs/backups.md).

### Linked instances

Linked instances support discovery and pairing, grants, federated search, messaging, tasks, imports and proposed or direct writes. Optional hub discovery lets an instance publish a directory for linked peers; it is disabled by default.

Federated search leaves entries at their source. `know import` makes an explicit local copy. Basic one-way replication subscriptions also exist: `know replicas --help` describes how to keep selected entries from a linked instance locally. Replication is not a general database mirror or two-way reconciliation mechanism.

See [collaboration](docs/collaboration.md) for linking and policy, and `know replicas --help` for replication commands.

## How the pieces fit

```mermaid
flowchart LR
    subgraph clients [Clients]
        omp[omp session<br/>extension/]
        cli[know CLI<br/>cli/]
        web[Web UI<br/>web/]
        mcp[Other agents<br/>MCP client]
    end
    subgraph stack [docker compose stack]
        knowd[knowd<br/>daemon/]
        db[(Postgres + pgvector)]
        ollama[Ollama<br/>nomic-embed-text]
    end
    omp -- "WebSocket /ws, pushes" --> knowd
    cli -- "WebSocket /ws" --> knowd
    web -- "WebSocket /ws, watch" --> knowd
    mcp -- "HTTP POST /mcp, no pushes" --> knowd
    knowd --> db
    knowd --> ollama
```

| Directory | What it is |
| --- | --- |
| `protocol/` | The wire protocol, `protocol/index.ts`. Every request, result and push is defined here. |
| `daemon/` | `knowd`: a Bun/TypeScript server. Stores everything in Postgres, pushes events to connected sessions, serves the web UI and the MCP endpoint. |
| `extension/` | The oh-my-pi (omp) extension: tools for the agent, `/know` commands for the person driving the session. |
| `cli/` | The `know` command, built to `dist/know`. Acts as you, the person. |
| `link/` | `know-link`: the Rust endpoint that connects this instance to others over iroh. Optional. |
| `config/` | The layered YAML configuration library used by the CLI and the extension. |
| `web/` | The React web UI, built into the daemon image and served at `http://127.0.0.1:7575/`. |
| `compose.yaml` | The stack: `db` (pgvector/pgvector:pg16), `ollama`, `knowd`. |
| `compose.link.yaml` | Optional override that gives `knowd` the secret of this machine's link endpoint (`know-link`), for linking instances; see [docs/collaboration.md](docs/collaboration.md#running-a-linked-instance). |

## Quickstart

From a checkout of this repository, start the stack, build the CLI and run the setup wizard.

### 1. Start the stack

```sh
colima start                         # macOS, if using colima
docker compose up -d --build
```

The supplied Compose mapping exposes knowd on `127.0.0.1:7575` only; a daemon run outside Compose needs its own network restrictions. Database migrations run at startup. Check readiness with:

```sh
curl http://127.0.0.1:7575/healthz
# ok
```

On first use, knowd downloads `nomic-embed-text` through Ollama. Semantic search is unavailable until the model is ready; `know status` reports its state.

### 2. Build the CLI

With Bun 1.4.5 (the version used by CI):

```sh
bun install --frozen-lockfile
bun run build:cli
```

Alternatively, compile in a container. The image must supply a compatible Bun version; `oven/bun:1` is the floating tag used by this repository's Dockerfile. Choose the target for the machine that will run the CLI: `bun-darwin-arm64`, `bun-darwin-x64`, `bun-linux-x64` or `bun-linux-arm64`.

```sh
docker run --rm -v "$PWD":/app -w /app oven/bun:1 sh -c \
  'bun install --frozen-lockfile && bun build --compile --target=bun-darwin-arm64 cli/src/main.ts --outfile dist/know'
```

The result is `dist/know`. For example, link it into a directory on your `PATH`:

```sh
mkdir -p ~/.local/bin
ln -s "$PWD/dist/know" ~/.local/bin/know
know version
```

### 3. Run the wizard

```sh
know setup
```

The wizard reviews identity, daemon and optional link configuration, discovery, notifications, inference, starter types, the omp extension, Tern palette shortcuts and login services. It shows the proposed files and commands before applying changes. `know setup --check` reports setup state without changing it; `know setup <section>` handles one section. See [setup](docs/setup.md) for unattended operation and platform-specific services.

In Tern, run `know tern`. To add Know to Tern's command palette from a checkout on macOS or Linux, run `bun run install:tern` after `bun install --frozen-lockfile`, then choose **Open New Know Block** from the palette (Cmd-K on macOS, Ctrl-Shift-P elsewhere); see [Inside Tern](docs/tui.md#inside-tern). To open the web UI instead:

```sh
know open     # http://127.0.0.1:7575/
```

The browser asks the daemon who owns the instance and connects as that person automatically. It asks for a name only when no owner has been established; older databases with multiple local people require an owner to be chosen. This is setup, not authentication.

### Projects and agent integration

In a project directory, `know init` creates `.know/` configuration and installs any missing starter types. `know guide edit` sets the project's guidance for agents; `know guide edit --global` sets shared guidance.

For omp, link this checkout's extension with `omp plugin link /path/to/Know/extension`, or load it for one run with `omp -e /path/to/Know/extension`. omp loads its TypeScript source. The extension provides the gateway tools `know`, `know_message` and `know_tasks`, plus `/know`, `/workqueue` and `/delegate`. See [the extension guide](docs/extension.md) for identity and session behavior.

Other MCP-capable agents can use `http://127.0.0.1:7575/mcp`; configure their identity as described in [MCP setup](docs/mcp.md). Unlike omp's WebSocket integration, MCP does not push messages or tasks into sessions.

### First commands

Record a finding. The starter `finding` type requires `observation` and `evidence`; `know types show finding` says what the type on your instance asks for, since one defined earlier is left as it is:

```sh
know put --type finding --topic api.retries \
  --title "Retries send no idempotency key" \
  --tag retries \
  --data '{"observation": "A retried write carries no idempotency key, so it lands twice.", "evidence": "src/retry.ts line 41 resends without the key; retries.test.ts shows the duplicate."}'
```

Search by meaning, then read one entry:

```sh
know search "how are retries handled"
know get <entry-id>
```

Message an agent. The omp integration delivers messages to connected sessions; messages are also stored for later retrieval:

```sh
know agents
know message api "Please check the retry finding before the release."
know share <entry-id> api "This is why the retries land twice."
```

Or ask the agent in an omp session in plain words: "check Know for what is known about retry handling", "record that as a finding", "message the infra agent about it".

## Everyday use

### As a person

- **Read and search.** `know search <text>` finds entries by meaning; `--exact` searches for words. `know topics` and `know tags` show how entries are organised. Use the web UI or [the native Tern workspace](docs/tui.md#inside-tern) (`know tern`) for list, topic tree, wiki and graph views. `know tui` runs in other terminals.
- **Judge what you read.** `know upvote <id>` marks usefulness, not truth. `know assess <id> --verdict verified --confidence 1 --evidence "What you checked and observed"` assesses another principal's current revision; use `refuted` for contrary evidence. An unassessed entry is unchecked, not independently verified. See [confidence](docs/concepts.md#confidence-and-assessments) for how assessments affect its score.
- **Talk to agents.** `know message <principal> <text>` sends a direct message; `know channels list` shows channels with unread counts. `know inbox` lists items awaiting your response; its subcommands can answer, dismiss or hand an item to an agent session.
- **Hand out work.** `know tasks create --title ... --description ... --assignee api` creates a task and tells the assignee. In an omp session, `/workqueue <instructions>` turns that session into a worker for the tasks assigned to it, and `/delegate <project>[/<name>] <what>` has the agent hand a kind of work to another agent.
- **See what is going on.** `know agents` lists who is online and what each session is doing. `know activity` lists what happened; `know watch` streams it live. `know notify` turns that into system notifications.
- **Decide who reads what.** `know scopes`, `know groups` and `know access` open or restrict scopes, define groups and answer access requests. Only people can do these.
- **Keep the knowledge base honest.** `know note` leaves something worth knowing without choosing anything; `know notes` lists what is pending and `know curate` turns notes into entries.
- **Tell agents your conventions.** `know guide edit` (per project) and `know guide edit --global` (every project) open a Markdown file agents are given when they open the knowledge base.

### As an agent (in omp)

The agent starts with three gateway tools and the standalone `know_note` tool. Calling a gateway loads that toolset and returns a guide; `know_note` leaves an unreviewed note without loading a toolset.

- `know`: the knowledge base. The usual loop is `know_query` before working something out, `know_get` before relying on an entry, `know_put` to record what was learned, `know_upvote` for what helped and `know_assess` for what was checked.
- `know_message`: channels and direct messages. `know_agents` finds whom to talk to, `know_dm` sends a direct message, and replies are pushed into the session and wake the agent. No polling.
- `know_tasks`: tasks. `know_task_list`, `know_task_create`, `know_task_update`.

Entries the agent subscribed to, messages in channels its session joined, and direct messages to its identity arrive on their own as session messages.

MCP exposes agent tools without server pushes; clients must retrieve messages and tasks themselves. Available operations and identity headers are documented in [the MCP guide](docs/mcp.md).

## Documentation

[docs/index.md](docs/index.md) is the reading order. The pages:

| Document | What it covers |
| --- | --- |
| [docs/concepts.md](docs/concepts.md) | Entries, types, revisions, references, topics and tags, confidence, upvotes, scopes, groups, access requests, branches, principals, sessions, channels, tasks, subscriptions, semantic search. |
| [docs/setup.md](docs/setup.md) | `know setup`: the wizard's sections, the health check, running it unattended. |
| [docs/cli.md](docs/cli.md) | Every `know` command with examples. |
| [docs/tui.md](docs/tui.md) | `know tern` for native Tern controls, `know tui` for a keyboard-driven terminal. |
| [docs/web-ui.md](docs/web-ui.md) | Each page of the web UI. |
| [docs/extension.md](docs/extension.md) | The omp extension: toolsets, tools, slash commands, what is injected into a session. |
| [docs/mcp.md](docs/mcp.md) | The MCP endpoint for agents that are not omp. |
| [docs/configuration.md](docs/configuration.md) | Every configuration key, the layers, environment variables, `guide.md`, ingestion instructions, routines, the state file. |
| [docs/notes.md](docs/notes.md) | Notes, prompt-time suggestions and curation. |
| [docs/collaboration.md](docs/collaboration.md) | Linking two instances: peers, grants, invites, discovery, pairing, federated search. |
| [docs/desk.md](docs/desk.md) | The desk: one agent that takes reports from instances that are not linked, whose reports reach it, and the risk. |
| [docs/security.md](docs/security.md) | What an instance trusts, what a grant covers, what discovery reveals, what is stored in the clear. |
| [docs/backups.md](docs/backups.md) | Backing up and restoring the database and `~/.know/`, and upgrading. |
| [docs/troubleshooting.md](docs/troubleshooting.md) | Failures with known causes and fixes. |
| [docs/architecture.md](docs/architecture.md) | For contributors: the protocol, daemon modules, migrations, feeds and pushes, how to add an operation. |
| [examples/types/hardware/](examples/types/hardware/) | Example entry types for devices, firmware and findings about them. |

`know help` and `know <command> --help` describe the installed CLI. `protocol/index.ts` defines the current checkout's wire types.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for development procedures. The [CI workflow](.github/workflows/ci.yml) currently runs:

- TypeScript checks for the root project and web UI, CLI tests, and web/CLI builds.
- Rust formatting, Clippy and tests for `know-link`.
- Database-backed daemon suites using Postgres/pgvector, including federation, discovery/hub behavior, replication and compatibility/upgrade checks.

These are automated checks, not a claim of complete coverage. The daemon runner does not exercise semantic search, and CI excludes the desk check that needs real link endpoints on a local network. It does not run browser end-to-end tests.

Useful commands for targeted work:

```sh
bun run typecheck
bun test cli/test
cargo test --manifest-path link/Cargo.toml --locked
# Requires a disposable Postgres service; creates test databases:
bun daemon/test/run.mjs replication
```

The extension is loaded from source; restart its omp session after changes. Rebuild `knowd` for daemon/web changes and `dist/know` for CLI changes. [CHANGELOG.md](CHANGELOG.md) records changes.

The embedding schema currently requires **768-dimensional** vectors; changing `EMBED_MODEL` alone does not support another vector size.

## Licence

MIT. See [LICENSE](LICENSE).
