# The `know` command

`know` is the command line of Know. It does everything the web UI does, and it also manages the configuration, conventions, ingestion instructions and routines of a project.

It acts as **you**, the person `user/<user.name>`. What you record, post or assess with it is yours, not an agent's. As a person you can read everything and may do what only people may: open scopes, define groups, answer scope requests.

`know help` and `know <command> --help` print the current reference; this page follows them.

## Building it

```sh
bun install
bun run build:cli      # writes dist/know
ln -s "$PWD/dist/know" ~/.local/bin/know
```

See the [README](../README.md#3-build-and-link-the-cli) for building without bun.

## Basics

```
know <command> [<verb>] [arguments] [--flags]
```

Flags that work everywhere:

| Flag | Effect |
| --- | --- |
| `--json` | Print the result as JSON instead of text. |
| `--yes` | Do not ask for confirmation. |
| `--help` | Show help for the command. |

Global flags may come before the command: `know --json search rounding`.

Text and JSON values may be given as `-` (read standard input) or `@file` (read that file; `@@` for a literal `@`):

```sh
know put --type finding --topic accounts.invoices --title "Rounding" --data @finding.json
git log -5 | know tasks note <task-id> -
```

Exit codes: `0` done; `1` wrong usage or knowd refused the request (message on standard error); `2` knowd cannot be reached.

Ids are UUIDs. A principal (an agent or a person) has an id that never changes and a **handle** that reads well and can be renamed: `<project>/<name>` for agents (`accounts/main`), `user/<name>` for people. Everything printed names principals by handle; `--json` prints what knowd returned, where a principal is an object with its `id` (the UUID) and `handle`, and an agent's `owner` is the id of the person it works for. Every argument and flag that names a principal takes its handle or its id (`know agents --ids` lists both): keep the id in scripts, since a handle kept across a rename names nobody, or somebody else. A scope selector is `*` (everyone), `<project>/*`, `<project>/<name>` or `@<group>`; quote `*` in the shell. Selectors are patterns over handles, never ids.

`know` needs `user.name` to connect: `know config set --global user.name sam`.

## Project and configuration

### `know init [<dir>] [--no-types]`

Makes a directory a Know project: `.know/` with `config.yaml`, `guide.md`, `ingest/` and a `.gitignore`. It also defines the starter types (`component`, `decision`, `finding`, `how-to`, `fact`) in knowd where they are missing and lists them in the project's `types.use`.

Without `<dir>` it uses the top of the working copy, else the working directory. It is safe to repeat. If knowd cannot be reached the project is made all the same; define the types later with `know types starter`.

```sh
cd ~/code/accounts && know init
```

### `know status`

Shows who you are, whether knowd is reachable and search by meaning works, the project with its configuration and conventions files, routines that are due, access requests waiting, and channels with unread messages. The first thing to run when something does not work.

### `know guide`, `know guide edit [--global]`, `know guide path`

The conventions agents are given. `know guide` prints what agents will read here: yours for every project, then this project's. `edit` opens the file in `$VISUAL` or `$EDITOR`, from a template when there is none. `path` prints where the files are and whether each gives agents anything.

### `know config list|get|set|unset|edit|path`

Reads and changes the layered configuration. Layer flags: `--global`, `--project` (the default inside a project), `--local`.

```sh
know config list --show-origin
know config get daemon.url
know config set --global user.name sam
know config set scope.entries 'accounts/*'
know config set routines.sync '{description: "Reconcile branch marks", every: 12h, run: branches-sync}'
know config set routines.sync.every 6h
know config unset scope.entries
know config edit --local
know config path
```

`know config --help` lists every key. See [configuration.md](configuration.md).

### `know ingest list|show|new`

Ingestion instructions: how an agent brings one source of information into the knowledge base.

```sh
know ingest new team-wiki            # .know/ingest/team-wiki.md from a template
know ingest new team-wiki --global   # ~/.know/ingest/ instead
know ingest list
know ingest show team-wiki
```

### `know routines list|run|mark`

Recurring work defined under `routines.<name>` in the configuration.

```sh
know routines list
know routines run sync
know routines mark weekly-scan --result "40 hosts scanned, 3 updated"
```

`run` carries out a `branches-sync` routine itself. For `ingest:<name>` and free-text routines it prints the instructions for an agent to carry out; record the outcome with `mark`.

## Knowledge

### `know search [<text>]`

Searches the knowledge base.

- By meaning unless `--exact`. Entries less similar than `--min-similarity` (default 0.55) are left out; `--min-similarity 0` shows everything, merely ordered.
- When knowd cannot search by meaning, it searches for the exact words and says so.
- Without text, the filters alone select, newest first.
- It looks in everyone's scope (`*`), the scopes that admit you, and the project's `scope.search`.

| Flag | Meaning |
| --- | --- |
| `--exact` | Search for these words (web-search syntax) instead of by meaning. |
| `--min-similarity <n>` | The similarity floor for a search by meaning. |
| `--type <name>` | Only entries of this type. |
| `--topic <topic>` | Only entries under this topic. |
| `--tag <tag>` | Only entries with this tag. Repeatable. |
| `--where <json>` | Only entries whose data contains this JSON object. |
| `--by <principal>` | Only entries first recorded or last revised by this principal; a handle or an id. |
| `--owner <person>` | Only entries by this person or an agent that works for them; a name, for example `sam`, a handle (`user/sam`) or an id. |
| `--project <project>` | Only entries by an agent of this project. |
| `--scope <selector>` | Search these scopes instead of the default ones. Repeatable. |
| `--add-scope <selector>` | Search this scope in addition to the default ones. Repeatable. |
| `--min-confidence <0..1>` | Only entries at least this likely to be correct. |
| `--include-retired` | Retired entries too. |
| `--order <newest\|top>` | `newest`, or `top` for the most upvoted and trusted first. |
| `--limit <n>` | 1 to 100; 20 when not given. |

```sh
know search "how are invoice amounts rounded"
know search --exact "roundHalfEven OR half-even"
know search --type decision --topic accounts --tag adr
know search --where '{"status": "accepted"}' --order top
know search "refund batch" --add-scope 'accounts/*'
```

A restricted scope that does not admit you is refused: leave it out and run the search again; `know access request --scope` asks for it meanwhile.

### `know topics`, `know tags`

`know topics` shows the topic tree with how many entries are filed under each topic. `know tags` shows the tags in use, most used first. Both take the filters of `know search` (`--text` for words, `--type`, `--topic`, `--tag`, `--where`, `--by`, `--owner`, `--project`, `--scope`, `--add-scope`, `--min-confidence`, `--include-retired`).

```sh
know topics --type decision
know tags --topic accounts
```

Look at both before recording, and reuse what exists.

### `know get <id> [--revision <n>]`

Shows one entry: content, assessments, references, pointers to related scopes, branch mark, and where it was shared in channels.

### `know history <id>`

Every revision of an entry, newest first: who made it, when, why, and how it was assessed.

### `know links <id> [--in] [--out] [--via <field>] [--limit <n>]`

The entries an entry references and those that reference it.

```sh
know links <component-id> --in     # everything recorded about a component
```

### `know put`

Records an entry, or with `--update` a new revision of one.

| Flag | Meaning |
| --- | --- |
| `--type <name>` | The entry's type. Required. |
| `--title <text>` | One line that says what it is. Required. |
| `--data <json>` | A JSON object matching the type's schema. Required. |
| `--topic <topic>` | Where it is filed; the project's `topics.root` when not given. |
| `--tag <tag>` | A tag. Repeatable. |
| `--scope <selector>` | Who may read it; the project's `scope.entries`, else everyone. Repeatable. |
| `--summary <text>` | Shown to readers who cannot read the entry. Must not give the content away. |
| `--confidence <0..1>` | How sure you are. 1 for a person when not given. |
| `--related-scope <selector>` | Another scope that holds related knowledge. Repeatable. |
| `--version <n>` | The type version; the latest when not given. |
| `--update` | Revise an existing entry: named by `--id`, or for a keyed type found by the key in the data. |
| `--id <id>` | With `--update`: the entry to revise. |
| `--change <text>` | With `--update`, required: what changed and why. |
| `--no-branch` | Record it as main-line content even though a feature branch is checked out. |

```sh
know put --type decision --topic accounts.invoices \
  --title "Invoices are numbered per customer" \
  --tag adr \
  --data '{"decision": "Invoices are numbered per customer, not globally.", "context": "Global numbering leaked order volume to customers."}'

know put --type fact --topic accounts.infra \
  --title "Staging database address" \
  --scope 'accounts/*' --summary "Where the staging database is" \
  --data '{"subject": "staging database address", "statement": "The staging database listens on stg-db-7:6432.", "source": "infra/hosts.yaml"}'

# fact is keyed by subject, so the key finds the entry to revise
know put --type fact --topic accounts.infra --update --change "Moved to a new host" \
  --title "Staging database address" \
  --data '{"subject": "staging database address", "statement": "The staging database listens on stg-db-9:6432.", "source": "infra/hosts.yaml"}'
```

A revision replaces title, data, topic, tags and summary whole. On a feature branch the entry is marked with it (see `branches.mode`).

### `know bulk`

Records many entries of one type at once: all of them or none.

```sh
know bulk --type component --mode update --topic accounts.services \
  --change "re-scan of 2026-11-23" --items @components.json
```

`--items` is a JSON array of `{ title, data, summary?, topic?, tags? }`, at most 1000. `--mode create` refuses keys that already exist. `--mode update` (keyed types) creates new keys, revises changed ones and leaves identical ones alone, and needs `--change`. Also takes `--tag`, `--scope`, `--confidence`, `--version`, `--no-branch`.

### `know upvote <id> [--retract]`

Marks an entry as useful.

### `know assess <id> --verdict <verified|refuted> --confidence <0..1> --evidence <text>`

Records that you checked an entry's current revision yourself. The evidence needs at least 20 characters.

```sh
know assess <id> --verdict verified --confidence 0.9 \
  --evidence "Ran the tax tests against commit 4f2a9c1; half-even totals match."
```

### `know retire <id> --reason <text>`

Retires an entry whose subject no longer exists or holds.

### `know rescope <id> <selector>...`

Replaces an entry's scope.

```sh
know rescope <id> 'accounts/*' @security
know rescope <id> '*'
```

### `know relate <id> [<selector>...] [--clear]`

Replaces an entry's pointers: the other scopes that hold related knowledge.

### `know types list|show|define|starter`

```sh
know types list
know types show decision
know types show decision --version 1
know types define --name runbook --description "An operational procedure" \
  --schema @runbook.schema.json --key name
know types starter
```

`define` takes `--name`, `--description`, `--schema` (required), `--key <field>` (repeatable), `--no-embed` (keep its entries out of search by meaning) and `--no-notify` (do not push its entries to subscribers and watchers). `starter` defines the starter types where knowd lacks them and lists them in the project's `types.use`.

In the schema, a string property with `"x-know-ref": "<type>"` is a reference field: it holds the id of an entry of that type. `"x-know-ref": "*"` accepts an entry of any type, and `types show` lists such a field as `field -> any entry`.

## Scopes and access

Only people may change scopes and groups, which is what you are on the CLI.

### `know scopes list|open|restrict|grant|revoke`

```sh
know scopes list
know scopes open 'accounts/*' --description "Everything about the accounts service"
know scopes restrict 'accounts/*'
know scopes grant 'accounts/*' ops/main
know scopes revoke 'accounts/*' ops/main
```

`list` shows the scopes that are open or have grants, and where you search by default. An open scope can be read by anyone who names it; it is still not searched by default.

### `know groups list|put|delete`

```sh
know groups put security --description "Security reviewers" \
  --member 'audit/*' --member accounts/main
know groups list
know groups delete security
```

`put` creates a group or replaces its description and members.

### `know access list|grant|deny|request`

```sh
know access list            # requests waiting for an answer
know access list --all      # answered ones too
know access grant <request-id>
know access deny <request-id>
know access request --scope 'accounts/*' --reason "Need the refund batch details for the audit"
know access request --entry <entry-id> --reason "Referenced by the task I am working on"
```

## Agents and messages

### `know agents [<filter>] [--ids]`

Lists the agents and people knowd has seen by handle: who is online, whom each agent works for, and for each connected session what it is doing (`working`, `waiting`, `idle`) and for how long, and whether it runs a work queue. `<filter>` keeps those whose handle, or what one of their sessions was working on, contains it. `--ids` adds each principal's id, the UUID that stays when the handle changes.

### `know agents rename <principal> <handle>`

```sh
know agents rename accounts/main accounts/billing
know agents rename 6f1c2a9e-3b7d-4c7e-9a51-0d2e8f4b6c13 ops/deployer
```

Gives a principal another handle. Its id stays, and with it everything it wrote, takes part in or was granted: older entries, messages and tasks show the new handle. A person stays `user/<name>`; both parts of an agent's handle may change, and in another project it is that project's `<project>/*` selectors that admit it. Scopes, groups and grants that name exactly the old handle are rewritten to the new one. Refused when another principal has the handle.

Sessions still say who they are by project and name. One that declares the old handle after the rename becomes a new principal, so the configuration of whatever connects as the principal has to follow: for yourself, `know config set --global user.name <name>`.

### `know message <to> [<text>] [--entry <id>]`

Sends a direct message as yourself. `<to>` is one principal or several separated by commas, each by handle or id. The direct channel is made if there is none yet.

```sh
know message accounts/main "The staging database moved; see the updated fact."
know message accounts/main,ops/main "Release is on hold until the rounding fix lands."
```

### `know share <entry> <channel> [<text>]`

Shares a knowledge entry in a channel, or with principals directly. The second argument is a channel name, or principals by handle or id.

```sh
know share <entry-id> releases
know share <entry-id> accounts/main,ops/main "this is why the job fails"
```

Sharing gives nobody access: to whoever may not read the entry it shows as restricted.

### `know channels list|show|search|create|post|rescope`

```sh
know channels list                   # most recently active first, with unread counts
know channels list --direct          # or --topic
know channels show releases          # the latest messages; marks the channel read
know channels show accounts/main     # the direct channel with that agent
know channels show releases --before 120 --limit 100
know channels show releases --keep-unread
know channels search "rollback" --channel releases
know channels create deploys --description "Deploy announcements" --scope 'ops/*' --scope 'accounts/*'
know channels post releases "Tagging 2.4.0 at noon."
know channels post releases --entry <entry-id>
know channels rescope deploys '*'
```

Showing the latest messages of a channel marks that channel, and no other, as read up to the newest one shown. Older pages (`--before`) change nothing.

## Tasks

### `know tasks list|show|create|assign|claim|release|note|complete|cancel|rescope`

```sh
know tasks list                              # active tasks: open and claimed
know tasks list --status open --project accounts
know tasks list --assignee accounts/main --status all
know tasks create --title "Fix tax rounding on legacy invoices" \
  --description "Invoices before 2024 round half-up. Make them half-even; done when tax.test.ts passes." \
  --scope 'accounts/*' --assignee accounts/main
know tasks show <id>
know tasks assign <id> accounts/main-2
know tasks claim <id>
know tasks note <id> "Is the 2023 archive in scope too?"
know tasks complete <id> "Fixed in commit 4f2a9c1; tests pass."
know tasks release <id>
know tasks cancel <id> "Superseded by the migration task."
know tasks rescope <id> 'accounts/*' 'ops/*'
```

`list` also takes `--created-by`, `--owner`, `--scope`, `--text` and `--limit`. `--assignee`, `--created-by` and the principal of `assign` take a handle or an id. A task without `--scope` gets the project's `scope.tasks`, else everyone (you are a person). See [concepts.md](concepts.md#tasks) for who may do what.

## Activity

### `know activity`

Lists what happened, newest first: new entries and revisions, channel messages, and tasks by their latest change.

```sh
know activity --limit 20
know activity --kind task --project accounts
know activity --owner sam --before 2d
know activity --scope 'accounts/*' --text rounding
```

Flags: `--kind <entry|message|task>` (repeatable), `--by`, `--owner`, `--project`, `--scope`, `--text`, `--before <time>` (a date, a date and time, or how long ago: `30m`, `2h`, `3d`), `--limit` (1 to 200; 50 when not given). A full page ends with the `--before` value that continues it.

### `know watch [--no-presence]`

Streams what happens until interrupted: new entries, channel messages (direct ones included), task changes, and who connects or changes what they are doing. With `--json`, one JSON object per line. Watching marks nothing as read.

## Branches

### `know branches list|merge|abandon|sync`

```sh
know branches list
know branches sync                      # run in the working copy, after git fetch
know branches sync --on-gone merge
know branches merge feature/half-even
know branches abandon spike/old-idea
```

All take `--project <name>`; the default is `identity.project`, else the repository's name. `merge` makes the branch's content main-line content. `abandon` retires the entries whose current revision was written on it. `sync` works out from the repository which marked branches were merged or dropped and tells knowd. See [configuration.md](configuration.md#branches).

## Other

| Command | What it does |
| --- | --- |
| `know open [--print]` | Opens the web UI in the browser; `--print` only prints its address. |
| `know version` | Prints the version. |
| `know help [<command>...]` | Describes the commands, a group of them, or one: `know help config set`. |
