# Configuration

Know's configuration says where knowd is, who you are, how agent sessions in a directory identify themselves, the default scopes of what they create, how a project records its knowledge, and what happens on feature branches. The `know` CLI and the omp extension read the same files through the same library (`config/`).

knowd itself is not configured by these files. It reads a handful of environment variables; see [The daemon's environment](#the-daemons-environment).

## Files and layers

There are two places, like git: one for you on this machine, one per project.

| Path | What | Commit it? |
| --- | --- | --- |
| `~/.know/config.yaml` | Global configuration: every project of this user on this machine. | not in a repository |
| `~/.know/guide.md` | Your conventions for agents, in every project. | |
| `~/.know/ingest/<name>.md` | Ingestion instructions for every project. | |
| `~/.know/state.yaml` | When global routines last ran. | |
| `<root>/.know/config.yaml` | Project configuration, shared by everyone who works on it. | yes |
| `<root>/.know/config.local.yaml` | Your personal settings for this project. | no |
| `<root>/.know/guide.md` | The project's conventions for agents. | yes |
| `<root>/.know/ingest/<name>.md` | The project's ingestion instructions. | yes |
| `<root>/.know/state.yaml` | When routines last ran and branches were last synced, on this machine. | no |
| `<root>/.know/.gitignore` | Written by `know init`; ignores `config.local.yaml` and `state.yaml`. | yes |

`<root>` is the project root: the nearest ancestor of the working directory that has a `.know/` directory. `know init` makes one. `~/.know` does not make your home directory a project. `KNOW_HOME` moves the global directory somewhere else.

Values are read from five layers, lowest to highest. A higher layer's value replaces a lower one's.

1. `default`: built-in defaults
2. `global`: `~/.know/config.yaml`
3. `project`: `<root>/.know/config.yaml`
4. `local`: `<root>/.know/config.local.yaml`
5. `env`: environment variables

The two keyed maps, `routines` and `types.map`, merge by name: a higher layer's entry replaces the lower layer's entry of the same name whole, and the other entries stay.

A bad value never stops the configuration from loading. It is reported, left out, and the rest applies. The CLI prints such problems on standard error; the extension shows them once as a warning.

## Reading and changing it

```sh
know config list --show-origin          # the effective configuration, and which layer each value comes from
know config get branches.mode
know config set topics.root accounts    # in the project's config.yaml when inside a project, else the global file
know config set --global user.name sam
know config set --local identity.name reviewer
know config set scope.search 'accounts/*' @security # a list: one value per word, or comma-separated
know config unset scope.search
know config edit --global               # open the file in $VISUAL or $EDITOR, then check it
know config path                        # where the files are
```

Layer flags are `--global`, `--project` and `--local`. Without one, a change goes to the project's file inside a project and to the global file outside one.

In the YAML files a key is nested: `daemon.url` is `url:` under `daemon:`.

```yaml
# <root>/.know/config.yaml
topics:
  root: accounts
types:
  use: [component, decision, finding, how-to, fact]
  map:
    - concept: adr
      type: decision
      topic: accounts.architecture
      tags: [adr]
      notes: One entry per ADR file in docs/adr; the ADR's status goes in `status`.
scope:
  entries: ["accounts/*"]
branches:
  mode: isolate
routines:
  sync:
    description: Reconcile branch marks with the repository
    every: 12h
    run: branches-sync
```

Quote selectors in YAML: `*` and `@team` are YAML syntax. `know config set` writes the file for you and keeps the comment block at the top, but no comments below it.

## Keys

`know config --help` prints this table from the same source (`config/keys.ts`).

### `daemon.url`

Where knowd listens for WebSocket connections.

- Type: a `ws://` or `wss://` URL.
- Default: `ws://127.0.0.1:7575/ws`.
- Environment: `KNOW_URL`.

`know open` derives the web UI's address from it (the same host, `http` or `https`).

### `user.name`

Who you are: the person `user/<name>`. The `know` command acts as this person, and the agents you start belong to them.

- Type: a name (lowercase letters, digits, `.`, `_`, `-`; at most 80 characters).
- **Required.** Without it the CLI cannot connect and omp sessions stay disconnected.
- Global only: set it in `~/.know/config.yaml`. A project file that sets it is reported and ignored.
- Environment: `KNOW_USER`.

```sh
know config set --global user.name sam
```

### `identity.project`

The project agent sessions here belong to, instead of the repository name.

- Type: a project name (a name other than `user`).
- Default: the repository name. Outside a repository, the directory name.
- Environment: `KNOW_PROJECT`.

### `identity.name`

The agent name sessions here take, instead of the one their client gives them.

- Type: a name.
- Default: the agent's name in its client (in omp, the agent definition's name, for example `main` or `explore`).
- Environment: `KNOW_AGENT`.

Naming the agent explicitly (here or with `KNOW_AGENT`) also changes how sessions share it: a top-level omp session normally asks for an identity of its own and gets `main-2` when `main` is taken, but a session whose name was given explicitly shares that principal with any other session that names it.

### `scope.entries`

The scope of entries recorded from here when none is named.

- Type: a list of scope selectors (at most 20).
- Default: everyone (`*`).

### `scope.tasks`

The scope of tasks created from here when none is named.

- Type: a list of scope selectors.
- Default: the creator's project for an agent, everyone for a person.

### `scope.channels`

The scope of channels created from here when none is named.

- Type: a list of scope selectors.
- Default: everyone (`*`).

### `scope.search`

Scopes searched in addition to the default (`*` and those that admit the searcher).

- Type: a list of scope selectors.
- Default: none.
- Each must be open or admit the searcher. If knowd refuses one, the omp extension leaves it out for the rest of the session and tells you once.

### `topics.root`

The topic this project's entries are filed under; their topics start with it.

- Type: a topic (dot-separated lowercase segments).
- No default.
- `know put` and `know bulk` use it as the topic when `--topic` is not given. The extension tells the agent to file entries under it.

### `types.use`

The knowledge-base types this project records.

- Type: a list of type names (at most 200).
- Default: none.
- `know init` and `know types starter` add the starter types to it. The extension tells the agent to prefer these types.

### `types.map.<concept>`

How a concept of this project maps onto a knowledge-base type. A keyed map: one entry per concept.

| Field | Required | Type | Meaning |
| --- | --- | --- | --- |
| `type` | yes | type name | The type the concept is recorded as. |
| `topic` | no | topic | The topic its entries are filed under. |
| `tags` | no | list of tags | Tags its entries carry. |
| `notes` | no | text, up to 2000 characters | How to fill the type's fields from the concept. |

In the file, `types.map` is a list of entries that each carry their `concept`. On the command line a whole entry is given as one YAML or JSON mapping, or one field at a time:

```sh
know config set types.map.adr '{type: decision, topic: accounts.architecture, tags: [adr]}'
know config set types.map.adr.notes "One entry per ADR file in docs/adr."
```

### `branches.mode`

What happens to knowledge written on a feature branch.

- `mark` (default): it carries the branch until that is merged.
- `isolate`: as `mark`, and searches leave out what other unmerged branches wrote.
- `off`: branches are ignored.

In an omp session, the built-in default `mark` applies only where Know is set up: the directory is in a project, or `~/.know/` exists.

### `branches.main`

The repository's main line: content written on it is never marked.

- Type: a branch name.
- Default: detected from the repository (what `origin/HEAD` points at, else `main` or `master`).

### `branches.on_gone`

What a branch sync does with a branch that no longer exists and whose recorded commit is not on the main line, as after a squash merge.

- `ask` (default): ask, and leave it when nobody can be asked.
- `merge`: treat it as merged.
- `retire`: treat it as abandoned and retire its entries.

### `routines.<name>`

Recurring work, due again once `every` has passed since it last ran. A keyed map: one entry per routine. Names are lowercase letters, digits, `_` or `-`.

| Field | Required | Type | Meaning |
| --- | --- | --- | --- |
| `description` | yes | text, up to 500 characters | What the routine is for. |
| `every` | yes | duration | How often it is due: a number and `m`, `h`, `d` or `w`, for example `12h` or `7d`. |
| `run` | yes | see below | What running it means. |

`run` is one of:

- `branches-sync`: reconcile the knowledge base's branch marks with the repository. The `know` command does this itself.
- `ingest:<name>`: an agent follows the ingestion instructions of that name.
- anything else (up to 4000 characters): instructions for an agent.

```sh
know config set routines.sync '{description: "Reconcile branch marks", every: 12h, run: branches-sync}'
know config set routines.sync.every 6h
know config set routines.adrs '{description: "Bring new ADRs in", every: 7d, run: "ingest:adr"}'
```

See [Routines](#routines).

## Environment variables

| Variable | Sets | Read by |
| --- | --- | --- |
| `KNOW_URL` | `daemon.url` | CLI, extension |
| `KNOW_USER` | `user.name` | CLI, extension |
| `KNOW_PROJECT` | `identity.project` | CLI, extension |
| `KNOW_AGENT` | `identity.name` | CLI, extension |
| `KNOW_HOME` | the global directory, instead of `~/.know` | CLI, extension |
| `VISUAL`, `EDITOR` | the editor `know config edit` and `know guide edit` open | CLI |
| `NO_COLOR` | turns off coloured CLI output | CLI |

Environment variables are the highest layer. An empty variable sets nothing.

One difference: the extension applies `KNOW_PROJECT` and `KNOW_AGENT` by its own, more lenient rule. A value that is not a valid name is turned into one (lowercased, other characters replaced by `-`), where the CLI's configuration layer would report it and ignore it.

## guide.md: conventions for agents

A guide is free Markdown written by a person for agents: when to record, what not to record, which topics and tags to use, what must be restricted.

- `~/.know/guide.md` applies to every project.
- `<root>/.know/guide.md` applies to one project. Commit it.

```sh
know guide                 # what agents are given here: yours, then this project's
know guide edit            # open the project's guide, from a template if there is none
know guide edit --global   # yours, for every project
know guide path            # where the files are, and whether each gives agents anything
```

Agents are given the file as written, with two exceptions that make a half-written file safe:

- HTML comments are removed. The template's prompts and examples are all comments.
- A heading with nothing under it is left out.

So an untouched template gives agents nothing. The template has four headings to write under: "What to record", "What not to record", "Topics and tags", "Scopes and sensitive material".

When agents get it: in omp, the guide is part of what the `know` gateway tool returns when the agent opens the knowledge base, and of what an ingestion or routine run is given. It is read from disk each time, so an edit applies to running sessions. (The CLI's help text says sessions read it "when they start". In the extension's code it is delivered at the first `know` call, not at session start.) Agents that connect over MCP are not given the guide.

## Ingestion instructions

An ingestion is a Markdown file that tells an agent how to bring one source of information into the knowledge base: documents, an inventory, a tracker.

- `<root>/.know/ingest/<name>.md` for a project.
- `~/.know/ingest/<name>.md` for every project.
- When both have the name, the project's file wins.

The file opens with YAML frontmatter; the rest is the instructions.

```markdown
---
description: Architecture decision records from docs/adr
types: [decision]
sources: ["docs/adr/*.md"]
---
Read every file in docs/adr. Record one `decision` entry per file under the topic
`accounts.architecture`, tagged `adr`. Search for the ADR's title first and update the
existing entry instead of recording it twice. Skip files marked "Draft".
Report how many entries were created, updated and skipped.
```

| Frontmatter | Required | Meaning |
| --- | --- | --- |
| `description` | yes | What it brings into the knowledge base, in one line (up to 500 characters). |
| `types` | no | The entry types it records. |
| `sources` | no | Where it reads from: paths, URLs, commands. |

```sh
know ingest new adr          # create .know/ingest/adr.md from a template
know ingest new adr --global
know ingest list
know ingest show adr
```

An agent runs it. In omp, `/know ingest adr` starts an agent turn with the instructions, and the agent can list and fetch them itself with the `know_ingest` tool. The agent is given the ingestion's instructions together with what the project configures for recording (`topics.root`, `types.use`, `types.map`) and the guides.

## Routines

A routine is recurring work defined under `routines.<name>`. Nothing runs by itself: a routine becomes **due** once `every` has passed since its last recorded run (or if it never ran here), and something has to start it.

```sh
know routines list           # each routine, when it last ran, whether it is due
know routines run sync       # run it and record that it ran
know routines mark adrs --result "12 ADRs checked, 2 updated"
```

What `know routines run` does depends on `run`:

- `branches-sync`: carried out by the CLI on the spot (the same as `know branches sync`).
- `ingest:<name>` or free text: the CLI prints the instructions for an agent to carry out. Report the outcome afterwards with `know routines mark`.

In omp:

- When a top-level session starts where routines are due, you get one notice naming them. Nothing is run.
- `/know routines` lists them. `/know routine <name>` runs one: a branch sync runs `know branches sync` (the `know` command must be on the `PATH`); the other kinds start an agent turn, and the agent records completion with the `know_routine_done` tool.

`know status` also lists routines that are due.

## The state file

`state.yaml` is machine-local and never committed. It records when each routine last ran and with what result, and when branch marks were last reconciled with the repository.

```yaml
# Written by Know: when routines last ran on this machine. Do not commit.
routines:
  sync:
    last_run: 2026-11-23T17:10:00.000Z
    result: 2 branches merged
branches:
  last_sync: 2026-11-23T17:10:00.000Z
```

- What a project's routines did is kept in `<root>/.know/state.yaml`.
- What routines of the global configuration did is kept in `~/.know/state.yaml`, except a `branches-sync` routine: a branch sync acts on the repository at hand, so its state is the project's wherever the routine is defined.
- A `know branches sync` run directly counts as a run of any `branches-sync` routine.
- A state file that is missing or unreadable reads as "never ran": the routines are due again and the next update replaces the file. Deleting it is safe.
- A result is cut to 2000 characters.

## Branches

With `branches.mode` set to `mark` or `isolate`, the CLI and the extension check the checked-out branch each time they record an entry. On a feature branch they attach the project, the branch and the commit to the write. On the main line, on a detached HEAD, or outside a repository they attach nothing. `know put --no-branch` records main-line content even though a feature branch is checked out.

`know branches sync` then reconciles the marks with the repository. Run it in the project's working copy, after fetching. For each branch with marked content:

| The branch... | Result |
| --- | --- |
| is on the main line (or the commit recorded for it is) | merged: the content loses the mark |
| still exists with commits of its own, or is checked out here | left as it is |
| is gone, and its commit is not on the main line | what `branches.on_gone` says |

`know branches list`, `know branches merge <name>` and `know branches abandon <name>` do the same by hand.

## The daemon's environment

knowd reads these from its environment. In the compose stack they are set in `compose.yaml`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | none; required | The Postgres database (with the pgvector extension available). |
| `PORT` | `7575` | The port knowd listens on. |
| `EMBED_URL` | `http://127.0.0.1:11434` | The Ollama service that computes embeddings. |
| `EMBED_MODEL` | `nomic-embed-text` | The embedding model. It must produce 768 dimensions. |
| `WEB_DIR` | `web/dist` in the repository | The built web UI to serve. |
