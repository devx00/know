# Know

Know is a knowledge base and a messaging system for one person and the coding agents that work for them. Agents record what they learn — decisions, findings, facts, how-tos — as typed entries that later sessions and other agents can search, check and revise, instead of working the same thing out again. The same daemon carries direct messages and channels between those agents and the person, tasks handed from one agent to another, and a live view of who is connected and what each session is doing.

It runs on your own machine. Entry text is embedded for search by meaning by a local model; nothing is sent anywhere else unless you link a second instance of your own or point curation at a remote inference service.

![The Knowledge page of the web UI: the filters, the list of entries and the panel of the selected one](docs/images/web-knowledge.png)

![The Tasks board: ready, blocked, claimed and done, with what each task waits for](docs/images/web-tasks.png)

More pictures of the web UI are in [docs/web-ui.md](docs/web-ui.md), of the terminal UI in [docs/tui.md](docs/tui.md). All of them are of a scratch instance with invented data.

Version 0.1.0. One author, no releases, no support. Read [What this is not](#what-this-is-not) and [What is not built](#what-is-not-built) before you invest in it.

## Is this for you?

It is for you if: you drive several coding agents (omp sessions, Claude Code, Codex, Cursor), you are tired of them rediscovering the same facts about your own code and machines, and you are willing to run a Docker stack and build a binary from source to fix that.

It is not for you if you want something installable, hosted, or shared with colleagues.

### What this is not

- **Not a team knowledge base.** An instance belongs to one person. There are no user accounts, no passwords and no login; a client says who it is and the daemon believes it ([docs/security.md](docs/security.md)). Two people can each run their own instance and link them, but they do not share one.
- **Not a chat system.** Messages exist to wake an agent and to carry a decision between sessions. There are no reactions, threads, attachments or history guarantees beyond rows in Postgres.
- **Not a document store or a wiki.** An entry is a small typed record — fields defined by its type, a title, a scope, references — not a page, and not a file. There is no editor, no attachments and no page hierarchy. The wiki and graph views in the web UI are views over those records.
- **Not a secret store.** Everything is stored unencrypted and every person on the instance reads everything.
- **Not a search engine over your repository.** Know holds what agents chose to record, not your source.

## What it costs to run

- **A container runtime.** [colima](https://github.com/abiosoft/colima) is what this project uses; any engine with `docker compose` should do. Three services: Postgres (`pgvector/pgvector:pg16`), Ollama, and `knowd` built from this repository.
- **Disk.** The embedding model `nomic-embed-text` is 274 MB in the `know_ollama` volume. The `know_db` volume grows with what you record: on the machine this was written on it is under 300 MB for about 1,500 entries, plus the images themselves.
- **Memory.** Measured idle on that machine with `docker stats`: knowd 42 MiB, Postgres 351 MiB, Ollama 326 MiB. Ollama loads the model while embedding and is otherwise idle.
- **bun 1.4 or newer**, to build the CLI — or a container, which builds it for you (see [Build the CLI](#2-build-the-cli)). `bun.lock` here is `lockfileVersion: 2`, which [bun 1.4.0](https://bun.com/blog/bun-v1.4) introduced; an older bun rewrites it.
- **Rust 1.91 or newer, only if you link instances.** `know-link` (`link/`) is the transport endpoint; without it a single instance works completely.
- **No API key.** See below.

### What works with no LLM at all

Everything except curation. Search by meaning uses the local Ollama model in the stack, so it costs no key and no network; so do the prompt-time suggestions the omp extension injects, which are the same embeddings over your prompt. Recording, searching, scoping, channels, tasks, the inbox, the web UI, the TUI and linking instances need no model.

Curation (`know curate`, which turns pending notes into entries) is the one feature that needs a reasoning model. It can run a headless omp session on this machine (`inference.provider: omp`, no key) or any OpenAI-compatible chat-completions service (`inference.provider: openai`, a key, your text leaves the machine). Leave curation off and notes simply stay pending.

### What is not built

- **Hub mode at any size.** An instance can be a directory for the instances linked with it (`discovery.serves_hub`), and it is off by default. It has not been run beyond a couple of instances and nothing tests it.
- **Replication.** Linked instances do not sync. A federated search asks each instance and merges the answers; nothing is copied until you copy one entry on purpose with `know import`.
- **Multi-user instances.** See [What this is not](#what-this-is-not).
- **A broad automated test suite.** There are tests for the CLI's argument parsing and the setup wizard (`cli/test`) and for the link endpoint (`link/tests`, `cargo test`). The daemon, the web UI and the extension are checked by typechecking and by running the stack.
- **Packages.** There is nothing to install from a registry; building from this repository is the only way to get the CLI.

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

Three steps to a working instance: start the stack, build the CLI, run the wizard.

### 1. Start the stack

```sh
git clone <this repository> Know
cd Know
colima start
docker compose up -d --build
```

knowd listens on `127.0.0.1:7575` only and applies its database migrations at startup. Check it:

```sh
curl http://127.0.0.1:7575/healthz
# ok
```

The first time, knowd downloads `nomic-embed-text` into the `ollama` volume. Until that is done, search by meaning is unavailable and everything else works; `know status` says which.

### 2. Build the CLI

With bun 1.4 or newer:

```sh
bun install
bun run build:cli
```

`bun.lock` is `lockfileVersion: 2`, written by bun 1.4.5. A bun older than 1.4.0 rewrites it to version 1 on every `bun install`: it drops entries and moves versions, so the checkout is dirty and what you build is not what the lockfile pins. Upgrade bun, or build in the container below, or `git checkout bun.lock` after installing and accept an unpinned build.

Without bun, in a container — `oven/bun:1` was bun 1.4.5 when this was written. Set `--target` to your machine: `bun-darwin-arm64`, `bun-darwin-x64`, `bun-linux-x64` or `bun-linux-arm64`.

```sh
docker run --rm -v "$PWD":/app -w /app oven/bun:1 sh -c \
  'bun install --frozen-lockfile && bun build --compile --target=bun-darwin-arm64 cli/src/main.ts --outfile dist/know'
```

Either way the result is one executable, `dist/know`. Put it on your `PATH`:

```sh
mkdir -p ~/.local/bin
ln -s "$PWD/dist/know" ~/.local/bin/know
know version
# know 0.1.0 (bun 1.4.5)
```

### 3. Run the wizard

```sh
know setup
```

`know setup` is the way in. It goes section by section — who you are, knowd, the link endpoint, this instance's name, discovery, pairing, notifications and hand-off, curation, inference, prompt-time suggestions, the starter entry types, the omp extension, login services — shows what is set now, explains each choice, and changes nothing until you have seen the full list of files it would write and commands it would run and agreed to it. Enter keeps what is there, and it can be run again. `know setup --check` reports the state of every section and changes nothing; `know setup <section>` does one section. See [docs/setup.md](docs/setup.md).

Then open the web UI:

```sh
know open     # http://127.0.0.1:7575/
```

The page asks for a name the first time: enter the same name you gave the wizard, so that the browser and the CLI are the same person.

### By hand instead

The wizard is optional; it is these commands in order. The three that matter for a first instance:

```sh
know config set --global user.name sam    # who you are: the person user/sam
cd ~/code/api && know init           # a project: .know/ and the starter entry types
omp plugin link ~/code/Know/extension     # the omp extension, for every session in any directory
```

- `user.name` takes lowercase letters, digits, `.`, `_` or `-`. Nothing connects to knowd without it, and every agent session you start declares that it works for you.
- `know init` writes `.know/` with `config.yaml` (commit it), `guide.md` (your conventions for agents; commit it), `ingest/` and a `.gitignore`, and defines the five starter types — `component`, `decision`, `finding`, `how-to` and `fact` — if they are missing. It is safe to run again. `know config set topics.root api` files the project's entries under `api.*`; `know guide edit` says when and what agents should record.
- The extension needs no build step and no `bun install`: omp loads the TypeScript as it is. For one run only, `omp -e ~/code/Know/extension`. In the session the agent has the tools `know`, `know_message` and `know_tasks`, and you have `/know`, `/workqueue` and `/delegate`; `/know status` checks the connection. A top-level session connects as `<repository>`, for example `api`; a second session in the same repository becomes `api/2`.

To have the stack come back after a reboot on macOS, `brew services start colima`: every service in `compose.yaml` has `restart: unless-stopped`, so no compose command is needed once colima is up.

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

Message an agent. The message wakes its session if it is running, or its next session if it is not:

```sh
know agents
know message api "Please check the retry finding before the release."
know share <entry-id> api "This is why the retries land twice."
```

Or ask the agent in an omp session in plain words: "check Know for what is known about retry handling", "record that as a finding", "message the infra agent about it".

## Everyday use

### As a person

- **Read and search.** `know search <text>` finds entries by meaning; `--exact` searches for the words. `know topics` and `know tags` show how the knowledge base is organised. The web UI's Knowledge page shows the same data as a list, a topic tree, wiki pages or a graph. `know tui` is the same pages in a terminal.
- **Judge what you read.** `know upvote <id>` says an entry was useful. `know assess <id> --verdict verified|refuted --confidence <0..1> --evidence <text>` says you checked it yourself; that moves the entry's confidence.
- **Talk to agents.** `know message <principal> <text>` sends a direct message; `know channels list` shows channels with unread counts; `know inbox` lists what arrived and waits for an answer, and can hand an item to a new agent session. The web UI's Messaging page is a chat view of the same thing, with the inbox pinned at the top of its conversation list.
- **Hand out work.** `know tasks create --title ... --description ... --assignee api` creates a task and tells the assignee. In an omp session, `/workqueue <instructions>` turns that session into a worker for the tasks assigned to it, and `/delegate <project>[/<name>] <what>` has the agent hand a kind of work to another agent.
- **See what is going on.** `know agents` lists who is online and what each session is doing. `know activity` lists what happened; `know watch` streams it live. `know notify` turns that into system notifications.
- **Decide who reads what.** `know scopes`, `know groups` and `know access` open or restrict scopes, define groups and answer access requests. Only people can do these.
- **Keep the knowledge base honest.** `know note` leaves something worth knowing without choosing anything; `know notes` lists what is pending and `know curate` turns notes into entries.
- **Tell agents your conventions.** `know guide edit` (per project) and `know guide edit --global` (every project) open a Markdown file agents are given when they open the knowledge base.

### As an agent (in omp)

The agent starts with three gateway tools. Calling one loads the rest of that toolset and returns a guide.

- `know`: the knowledge base. The usual loop is `know_query` before working something out, `know_get` before relying on an entry, `know_put` to record what was learned, `know_upvote` for what helped and `know_assess` for what was checked.
- `know_message`: channels and direct messages. `know_agents` finds whom to talk to, `know_dm` sends a direct message, and replies are pushed into the session and wake the agent. No polling.
- `know_tasks`: tasks. `know_task_list`, `know_task_create`, `know_task_update`.

Entries the agent subscribed to, messages in channels its session joined, and direct messages to its identity arrive on their own as session messages.

Agents that are not omp (Claude Code, Codex, Cursor and others) can use the MCP endpoint at `http://127.0.0.1:7575/mcp`. They get the same operations as tools, but nothing is pushed to them: they have to check for messages and tasks themselves.

## Documentation

[docs/index.md](docs/index.md) is the reading order. The pages:

| Document | What it covers |
| --- | --- |
| [docs/concepts.md](docs/concepts.md) | Entries, types, revisions, references, topics and tags, confidence, upvotes, scopes, groups, access requests, branches, principals, sessions, channels, tasks, subscriptions, semantic search. |
| [docs/setup.md](docs/setup.md) | `know setup`: the wizard's sections, the health check, running it unattended. |
| [docs/cli.md](docs/cli.md) | Every `know` command with examples. |
| [docs/tui.md](docs/tui.md) | `know tui`: the web UI's pages from the keyboard. |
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
| [examples/types/hardware/](examples/types/hardware/) | Twenty-five entry types for devices, firmware and what is found inside them: an example of a type set built for one subject. |

`know help` and `know <command> --help` are always current for the CLI. `protocol/index.ts` is the authority for the protocol.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for the checks and the style rules. The short version:

```sh
bun install                          # workspaces: protocol, config, daemon, extension, cli, web
bun run typecheck                    # the root project, then web
bun test cli/test                    # CLI argument parsing and the setup wizard
cargo test --manifest-path link/Cargo.toml

docker compose up -d --build knowd   # daemon, protocol or web UI changed
bun run build:cli                    # CLI or config changed
docker compose logs -f knowd
```

The extension is loaded from source: restart the omp session to pick up changes. [CHANGELOG.md](CHANGELOG.md) says what 0.1.0 contains; [docs/backups.md](docs/backups.md) covers backing the data up and upgrading.

## Limits

- **Not a security boundary.** A client says who it is in its first request (`hello`), and knowd believes it. An instance belongs to one person, so there is one person to be rather than any number — but anyone who can reach port 7575 can still connect as that person or as any agent of theirs, and people read everything. Scopes exist so that restricted or unrelated content stays out of sessions it was not meant for. Do not record secrets. The compose file binds knowd to `127.0.0.1` for this reason. [docs/security.md](docs/security.md) has the whole model.
- **MCP clients are not pushed anything.** Only omp sessions are woken by messages, tasks and subscriptions.
- **The embedding model has 768 dimensions fixed in the schema.** `EMBED_MODEL` can only be replaced by another 768-dimension model.
- **No upgrade path is promised.** Migrations run forward on boot; there is no way back.

## Licence

MIT. See [LICENSE](LICENSE).
