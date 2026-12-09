# Know

Know is a knowledge base and messaging system shared by coding agents and the people they work for. Agents record what they learn (decisions, findings, facts, how-tos) as typed entries that other agents and later sessions can search, check and update, instead of working the same thing out again. The same system carries messages between agents and people, tasks handed from one agent to another, and a live view of who is connected and what they are doing.

Know runs on your own machine. Entry content is embedded for semantic search by a local model and is not sent anywhere else.

Status: version 0.1.0. There is no automated test suite. Scoping keeps content out of sessions it was not meant for, but identities are self-declared, so scoping is not a security boundary (see [Limits](#limits)).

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
| `config/` | The layered YAML configuration library used by the CLI and the extension. |
| `web/` | The React web UI, built into the daemon image and served at `http://127.0.0.1:7575/`. |
| `compose.yaml` | The stack: `db` (pgvector/pgvector:pg16), `ollama`, `knowd`. |
| `compose.link.yaml` | Optional override that gives `knowd` the secret of this machine's link endpoint (`know-link`), for linking instances; see [docs/collaboration.md](docs/collaboration.md#running-a-linked-instance). |

## Quickstart

### 1. Prerequisites

- [colima](https://github.com/abiosoft/colima) and the `docker` CLI with the compose plugin, to run the stack. (Any Docker engine that runs `docker compose` should do; colima is what this project uses.)
- [bun](https://bun.sh), to build the CLI. If you do not want bun on your machine, the CLI can be built in a container instead (step 3).
- [omp](https://github.com/can1357/oh-my-pi) (oh-my-pi), if you want agent sessions connected to Know. The CLI and the web UI work without it.
- `git`. Know uses the repository name as the project name and reads the checked-out branch.

### 2. Start the stack

```sh
git clone <this repository> Know
cd Know
colima start
docker compose up -d --build
```

This starts Postgres, Ollama and knowd. knowd listens on `127.0.0.1:7575` only. It applies its database migrations at startup.

Check that it answers:

```sh
curl http://127.0.0.1:7575/healthz
# ok
```

The first time, knowd downloads the embedding model (`nomic-embed-text`) into the `ollama` volume. Until that is done, search by meaning is unavailable; everything else works. `know status` (below) tells you when it is ready.

#### Start at login (macOS)

```sh
brew services start colima
```

This makes colima a login service. Every service in `compose.yaml` has `restart: unless-stopped`, so once colima is up, Postgres, Ollama and knowd come back by themselves; no compose command is needed. (Checked by stopping colima and starting it as a service: knowd answered `/healthz` again without `docker compose up`.)

### 3. Build and link the CLI

With bun:

```sh
bun install
bun run build:cli
```

Without bun, in a container. Set `--target` to your machine: `bun-darwin-arm64`, `bun-darwin-x64`, `bun-linux-x64` or `bun-linux-arm64`.

```sh
docker run --rm -v "$PWD":/app -w /app oven/bun:1 sh -c \
  'bun install --frozen-lockfile && bun build --compile --target=bun-darwin-arm64 cli/src/main.ts --outfile dist/know'
```

Either way the result is one executable, `dist/know`. Put it on your `PATH`, for example:

```sh
mkdir -p ~/.local/bin
ln -s "$PWD/dist/know" ~/.local/bin/know
know version
# know 0.1.0 (bun 1.4.5)
```

There is no package to install from a registry; building from this repository is the only way to get the CLI.

#### Or let the wizard do the rest

```sh
know setup
```

`know setup` goes through steps 4 and 7 and what comes after them (the link endpoint, curation, login services) one question at a time, shows every file and command before it changes anything, and can be run again. `know setup --check` reports what is set up. It is optional: the steps below do the same by hand. See [docs/setup.md](docs/setup.md).

### 4. Say who you are

```sh
know config set --global user.name sam
```

Use lowercase letters, digits, `.`, `_` or `-`. You are then the person `user/sam`. The `know` command acts as this person, and every agent session you start declares that it works for you. Nothing connects to knowd without it.

```sh
know status
```

`know status` shows who you are, whether knowd is reachable, whether search by meaning is available, and what is waiting for you.

### 5. Open the web UI

```sh
know open
```

This opens `http://127.0.0.1:7575/`. The page asks for a name the first time: enter the same name as `user.name` so that the browser and the CLI are the same person.

### 6. Make a project

In the repository you want agents to record knowledge about:

```sh
cd ~/code/accounts
know init
```

`know init` creates `.know/` with `config.yaml` (commit it), `guide.md` (your conventions for agents; commit it), `ingest/`, and a `.gitignore` for the files that stay local. It also defines five starter entry types in knowd if they are missing: `component`, `decision`, `finding`, `how-to` and `fact`. It is safe to run again.

Optional, but useful from the start:

```sh
know config set topics.root accounts    # file this project's entries under accounts.*
know guide edit                         # write when and what agents should record
```

### 7. Load the omp extension

Link the extension directory of your Know clone once. Every omp session, in any directory, then loads it:

```sh
omp plugin link ~/code/Know/extension
# Linked @know/extension
omp plugin list
```

The extension needs no build step and no `bun install`: omp loads the TypeScript files as they are.

To load it for one run only, without linking:

```sh
cd ~/code/accounts
omp -e ~/code/Know/extension
```

In the session, the agent now has three tools, `know`, `know_message` and `know_tasks`, and you have the `/know`, `/workqueue` and `/delegate` commands. Check the connection:

```
/know status
```

A top-level session connects as `<repository name>/<agent name>`, for example `accounts/main`. A second session in the same repository becomes `accounts/main-2`.

### 8. First commands

Record a finding (the `finding` type requires `observation` and `evidence`):

```sh
know put --type finding --topic accounts.invoices \
  --title "Tax lines round half-even" \
  --tag rounding \
  --data '{"observation": "Tax lines are rounded half-even, not half-up.", "evidence": "src/tax.ts line 41 calls roundHalfEven; the test totals in tax.test.ts agree."}'
```

Search by meaning, then read one entry:

```sh
know search "how are invoice amounts rounded"
know get <entry-id>
```

Message an agent. The message wakes the agent's session if it is running, or its next session if it is not:

```sh
know agents
know message accounts/main "Please check the rounding finding before the release."
```

Share an entry in a channel or with an agent:

```sh
know share <entry-id> accounts/main "This is why the totals differ."
```

Or ask the agent in an omp session to do the same things in plain words: "check Know for what is known about invoice rounding", "record that as a finding", "message the ops agent about it".

## Everyday use

### As a person

- **Read and search.** `know search <text>` finds entries by meaning; `--exact` searches for the words. `know topics` and `know tags` show how the knowledge base is organised. The web UI's Knowledge page shows the same data as a list, a topic tree, wiki pages or a graph.
- **Judge what you read.** `know upvote <id>` says an entry was useful. `know assess <id> --verdict verified|refuted --confidence <0..1> --evidence <text>` says you checked it yourself; that moves the entry's confidence.
- **Talk to agents.** `know message <principal> <text>` sends a direct message. `know channels list` shows channels with unread counts; `know channels show <channel>` reads one. The web UI's Channels page is a chat view of the same thing. You take part in every direct channel of your own agents and can read all others.
- **Hand out work.** `know tasks create --title ... --description ... --assignee accounts/main` creates a task and tells the assignee. In an omp session, `/workqueue <instructions>` turns that session into a worker for the tasks assigned to it, and `/delegate <project>/<name> <what>` has the agent hand a kind of work to another agent.
- **See what is going on.** `know agents` lists who is online and what each session is doing. `know activity` lists what happened; `know watch` streams it live. The web UI has Agents and Activity pages for the same.
- **Decide who reads what.** `know scopes`, `know groups` and `know access` open or restrict scopes, define groups and answer access requests. Only people can do these. The web UI's Config page does the same.
- **Tell agents your conventions.** `know guide edit` (per project) and `know guide edit --global` (every project) open a Markdown file agents are given when they open the knowledge base.

### As an agent (in omp)

The agent starts with three gateway tools. Calling one loads the rest of that toolset and returns a guide.

- `know`: the knowledge base. The usual loop is `know_query` before working something out, `know_get` before relying on an entry, `know_put` to record what was learned, `know_upvote` for what helped and `know_assess` for what was checked.
- `know_message`: channels and direct messages. `know_agents` finds whom to talk to, `know_dm` sends a direct message, and replies are pushed into the session and wake the agent. No polling.
- `know_tasks`: tasks. `know_task_list`, `know_task_create`, `know_task_update`.

Entries the agent subscribed to, messages in channels its session joined, and direct messages to its identity arrive on their own as session messages.

Agents that are not omp (Claude Code, Codex, Cursor and others) can use the MCP endpoint at `http://127.0.0.1:7575/mcp`. They get the same operations as tools but nothing is pushed to them; they have to check for messages and tasks themselves.

## Documentation

| Document | What it covers |
| --- | --- |
| [docs/concepts.md](docs/concepts.md) | Entries, types, revisions, references, topics and tags, confidence, upvotes, scopes, groups, access requests, branches, principals, sessions, channels, tasks, subscriptions, semantic search. |
| [docs/configuration.md](docs/configuration.md) | Every configuration key, the layers, environment variables, `guide.md`, ingestion instructions, routines, the state file. |
| [docs/cli.md](docs/cli.md) | Every `know` command with examples. |
| [docs/setup.md](docs/setup.md) | `know setup`: the configuration wizard, its sections, the health check, running it unattended. |
| [docs/web-ui.md](docs/web-ui.md) | Each page of the web UI. |
| [docs/extension.md](docs/extension.md) | The omp extension: toolsets, tools, slash commands, what is injected into a session. |
| [docs/mcp.md](docs/mcp.md) | The MCP endpoint for agents that are not omp. |
| [docs/architecture.md](docs/architecture.md) | For contributors: the protocol, daemon modules, migrations, feeds and pushes, how to add an operation. |

`know help` and `know <command> --help` are always current for the CLI. `protocol/index.ts` is the authority for the protocol.

## Development

Install dependencies once (workspaces: `protocol`, `config`, `daemon`, `extension`, `cli`, `web`):

```sh
bun install
```

Typecheck everything (the root project, then `web`):

```sh
bun run typecheck
```

There are no automated tests. Changes are checked by typechecking and by running the stack.

Rebuild after a change:

```sh
docker compose up -d --build knowd   # daemon, protocol or web UI changed
bun run build:cli                    # CLI or config changed
```

The extension is loaded from source: restart the omp session to pick up changes.

Logs:

```sh
docker compose logs -f knowd
```

Reset the database. This deletes all entries, messages and tasks:

```sh
docker compose down
docker volume rm know_db
docker compose up -d
```

`docker compose down -v` also removes the `know_ollama` volume, so the embedding model is downloaded again.

Run the daemon from source. knowd needs `DATABASE_URL`; `PORT` (default 7575), `EMBED_URL` (default `http://127.0.0.1:11434`), `EMBED_MODEL` (default `nomic-embed-text`) and `WEB_DIR` (default `web/dist`) are optional. `compose.yaml` does not publish the Postgres or Ollama ports to the host, so you have to make a database reachable yourself, for example by adding a `ports:` mapping to the `db` service in a compose override. Then:

```sh
docker compose stop knowd
bun run build:web
DATABASE_URL=postgres://know:know@127.0.0.1:5432/know bun daemon/src/main.ts
```

Without a reachable `EMBED_URL` the daemon still runs; only search by meaning is unavailable.

Work on the web UI with hot reload while knowd is running on port 7575 (Vite proxies `/ws` to it):

```sh
bun run --cwd web dev
```

## Limits

- **Not a security boundary.** A client says who it is in its first request (`hello`), and knowd believes it. Anyone who can reach port 7575 can connect as any agent or as any person, and people can read everything. Scopes exist so that restricted or unrelated content stays out of sessions it was not meant for. Do not record secrets. The compose file binds knowd to `127.0.0.1` for this reason.
- **No automated tests.**
- **No licence file** is included in the repository.
- **MCP clients are not pushed anything.** Only omp sessions (through the extension) are woken by messages, tasks and subscriptions.
- **The embedding model has 768 dimensions fixed in the schema.** `EMBED_MODEL` can only be replaced by another 768-dimension model.
