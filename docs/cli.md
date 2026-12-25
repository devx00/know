# The `know` command

`know` is the command line of Know. It does everything the web UI does, and it also manages the configuration, conventions, ingestion instructions and routines of a project.

It acts as **you**, the person `user/<user.name>`. What you record, post or assess with it is yours, not an agent's. As a person you can read everything and may do what only people may: open scopes, define groups, answer scope requests.

`know help` and `know <command> --help` print the current reference; this page follows them.

Run `know tern` in a Tern pane for a native workspace, or `know tui` in any terminal for the
keyboard-driven interface. See [the terminal UI](tui.md).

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

Global flags may come before the command: `know --json search retries`.

Text and JSON values may be given as `-` (read standard input) or `@file` (read that file; `@@` for a literal `@`):

```sh
know put --type finding --topic api.retries --title "Retry storm" --data @finding.json
git log -5 | know tasks note <task-id> -
```

Exit codes: `0` done; `1` wrong usage or knowd refused the request (message on standard error); `2` knowd cannot be reached.

Ids are UUIDs. A principal (an agent or a person) has an id that never changes and a **handle** that reads well and can be renamed: `<project>` for a project's main agent (`api`), `<project>/<name>` for its other agents (`api/review`), `user/<name>` for people. There is no `/main`: the main agent is addressed by the project alone, and `api/main`, where it is still written, is read as `api`. Everything printed names principals by handle; `--json` prints what knowd returned, where a principal is an object with its `id` (the UUID) and `handle`, and an agent's `owner` is the id of the person it works for.

Wherever a command takes the id of something a listing beside it prints — an inbox item, a block, a contact request, a grant, an invite, a proposal, an access request, a note, a task — the start of that id is enough, as long as it names one of them. A start that fits several is refused with the candidates named, so that more of it can be given; a whole id always works. Entry ids are the exception and are given whole: an entry is found by searching, not by a listing that could be matched against.

Every argument and flag that names a principal takes an **address**, a handle or an id:

| Address | Names |
| --- | --- |
| `@<name>` | the person of that name on this instance, or the main agent of the project of that name (people and projects share one namespace, so it is one or the other); else the one person of that name on an instance of **your own** (tier `mine`) |
| `@<project>/<name>` | another agent of a project here |
| `@<user>:<instance>` | that person at a linked instance, by the name the instance has here |
| `@<user>:<instance>/<project>[/<name>]` | an agent of theirs there |
| `@<uuid>` | any principal, by id |

A bare name never crosses to someone else's instance. Only instances of yours are one person, so only those are looked in; a person of any other linked instance is named with the instance (`@dana:theirs`), and a bare name that matches only such people is refused with the full addresses to use. Nothing is guessed: a name that fits several people of yours is refused the same way. Without the `@`, a bare name is tried as a handle first and then as `@<name>`. [`know resolve`](#know-resolve-address) shows whom anything names. Keep the id in scripts (`know agents --ids`), since a handle kept across a rename names nobody, or somebody else.

A scope selector is `*` (everyone), `<project>` (its main agent), `<project>/*` (every agent of the project, the main one included), `<project>/<name>` or `@<group>`; quote `*` in the shell. Selectors are patterns over handles, never ids.

`know` needs `user.name` to connect: `know config set --global user.name sam`.

## Project and configuration

### `know setup [<section>] [--check] [--yes] [--answers <file>] [--dry-run]`

Sets Know up on this machine, or checks what is set up: who you are, knowd, the link endpoint and its reach, discovery, notifications, curation and inference, suggestions, starter types, the omp extension, login services. As a wizard it asks section by section (Enter keeps what is there), then lists every file it would write and command it would run, and changes nothing before you agree. `<section>` goes through one section.

`--check` reports the state of every section, changes nothing, and exits with 1 when something is broken. `--yes` asks nothing: the answers are flags (`--link-relays public`) or the same names in a YAML file (`--answers`), and what has no answer is left as it is. `--dry-run` prints the steps and stops.

```sh
know setup
know setup --check
know setup --yes --user sam --link-service install --curator-service install
```

[setup.md](setup.md) describes each section and every answer; `know setup --help` lists the flags.

### `know init [<dir>] [--no-types]`

Makes a directory a Know project: `.know/` with `config.yaml`, `guide.md`, `ingest/` and a `.gitignore`. It also defines the starter types (`component`, `decision`, `finding`, `how-to`, `fact`) in knowd where they are missing and lists them in the project's `types.use`.

Without `<dir>` it uses the top of the working copy, else the working directory. It is safe to repeat. If knowd cannot be reached the project is made all the same; define the types later with `know types starter`.

```sh
cd ~/code/api && know init
```

### `know status`

Shows who you are, whether knowd is reachable and search by meaning works, the project with its configuration and conventions files, routines that are due, access requests waiting, how many notes are pending and since when (and "Curation is failing: …" when the curator left that behind), this instance with the instances it is linked with and how many of their contact requests and proposals wait for you, and channels with unread messages. The first thing to run when something does not work.

### `know guide`, `know guide edit [--global]`, `know guide path`

The conventions agents are given. `know guide` prints what agents will read here: yours for every project, then this project's. `edit` opens the file in `$VISUAL` or `$EDITOR`, from a template when there is none. `path` prints where the files are and whether each gives agents anything.

### `know config list|get|set|unset|edit|path`

Reads and changes the layered configuration. Layer flags: `--global`, `--project` (the default inside a project), `--local`.

```sh
know config list --show-origin
know config get daemon.url
know config set --global user.name sam
know config set scope.entries 'api/*'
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

Searches the knowledge base: this instance and, at the same time, every [linked instance](#linked-instances) that is your own.

- By meaning unless `--exact`. Entries less similar than `--min-similarity` (default 0.55) are left out; `--min-similarity 0` shows everything, merely ordered.
- When knowd cannot search by meaning, it searches for the exact words and says so.
- Without text, the filters alone select, newest first.
- It looks in everyone's scope (`*`), the scopes that admit you, and the project's `scope.search`.
- Notes are left out: they are unreviewed. A search with text says how many pending notes also match ("2 notes not shown also match"); `--notes include` shows them among the entries, marked `[note, unreviewed]`, and `--notes only` shows nothing else. With `--json` that line goes to standard error.
- An entry held by another instance is marked `[on <instance>]`, and its id is printed as `<id>@<instance>`: `know get`, `links`, `upvote`, `assess` and `import` take it as printed. Its scope and the principals named are that instance's.
- Other instances cannot hold the search up or fail it. Each has four seconds (`--wait`), and the line under the results says what each did: answered, refused (it has not granted you reading), could not be reached, did not answer in time, or was skipped because it could not be reached a moment ago. With `--json` the result stays the list of entries (each with its `home`), and what an instance did not deliver goes to standard error.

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
| `--notes <exclude\|include\|only>` | What to do with notes: leave them out (when not given), show them with the entries, or show nothing else. |
| `--order <newest\|top>` | `newest`, or `top` for the most upvoted and trusted first. |
| `--limit <n>` | 1 to 100; 20 when not given. |
| `--instance <peer>` | Ask this linked instance, whoever it belongs to, instead of your own ones. Repeatable. |
| `--all-instances` | Ask every linked instance, other people's included; each answers with what it granted you to read. |
| `--local` | Search this instance alone. |
| `--remote-only` | Leave this instance out. |
| `--wait <seconds>` | How long each other instance has to answer, 0.2 to 20; 4 when not given. |

```sh
know search "how are retries handled"
know search --exact "roundHalfEven OR half-even"
know search --type decision --topic api --tag adr
know search --where '{"status": "accepted"}' --order top
know search "retry budget" --add-scope 'api/*'
know search "bench supply current limit"                 # here and on my other instances
know search "retry budget" --all-instances                # and on colleagues' instances, as far as they let me read
know search --type decision --instance acme --remote-only --scope 'shared/*'
know search "retries" --local
```

A restricted scope that does not admit you is refused: leave it out and run the search again; `know access request --scope` asks for it meanwhile. The filters mean on each instance what they mean there: `--scope` and `--by` name scopes and principals of the instance asked, so a search that uses them is best put to one instance.

### `know topics`, `know tags`

`know topics` shows the topic tree with how many entries are filed under each topic. `know tags` shows the tags in use, most used first. Both take the filters of `know search` (`--text` for words, `--type`, `--topic`, `--tag`, `--where`, `--by`, `--owner`, `--project`, `--scope`, `--add-scope`, `--min-confidence`, `--include-retired`, `--notes`). `--instance <peer>` shows what one linked instance holds instead, as far as it lets you read: the vocabulary to reuse when you record there.

```sh
know topics --type decision
know tags --topic api
```

Look at both before recording, and reuse what exists.

### `know get <id> [--revision <n>] [--instance <peer>]`

Shows one entry: content, assessments, references, pointers to related scopes, branch mark, and where it was shared in channels.

`know get <id>@<instance>` (or `--instance`) reads an entry held by a linked instance, there, as far as it lets you: it answers "holds no entry that it lets you read" for one outside what it granted. A copy made with `know import` says which instance and revision it was copied from.

### `know history <id>`

Every revision of an entry, newest first: who made it, when, why, and how it was assessed.

### `know links <id> [--in] [--out] [--via <field>] [--limit <n>]`

The entries an entry references and those that reference it. Takes `<id>@<instance>` or `--instance <peer>` for an entry held by a linked instance.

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
| `--tag <tag>` | A tag. Repeatable. With `--update`: the tags the revision has; left out, the entry keeps its own. |
| `--scope <selector>` | Who may read it; the project's `scope.entries`, else everyone. Repeatable. |
| `--summary <text>` | Shown to readers who cannot read the entry. Must not give the content away. With `--update`: left out it is kept, `--summary ""` clears it. |
| `--confidence <0..1>` | How sure you are. 1 for a person when not given. |
| `--related-scope <selector>` | Another scope that holds related knowledge. Repeatable. |
| `--version <n>` | The type version; the latest when not given. |
| `--update` | Revise an existing entry: named by `--id`, or for a keyed type found by the key in the data. |
| `--id <id>` | With `--update`: the entry to revise. |
| `--change <text>` | With `--update`, required: what changed and why. |
| `--no-tags` | With `--update`: the revision has no tags, clearing the entry's. |
| `--no-branch` | Record it as main-line content even though a feature branch is checked out. |

```sh
know put --type decision --topic api.retries \
  --title "Retries carry an idempotency key" \
  --tag adr \
  --data '{"decision": "Every retried write carries an idempotency key.", "context": "A retried write without one landed twice."}'

know put --type fact --topic api.infra \
  --title "Staging database address" \
  --scope 'api/*' --summary "Where the staging database is" \
  --data '{"subject": "staging database address", "statement": "The staging database listens on db-staging.example:6432.", "source": "infra/hosts.yaml"}'

# fact is keyed by subject, so the key finds the entry to revise
know put --type fact --topic api.infra --update --change "Moved to a new host" \
  --title "Staging database address" \
  --data '{"subject": "staging database address", "statement": "The staging database listens on db-staging-2.example:6432.", "source": "infra/hosts.yaml"}'
```

A revision replaces title, data and topic whole. What it leaves out it keeps: without `--tag` the entry keeps its tags (`--no-tags` clears them), without `--summary` it keeps its summary (`--summary ""` clears it). On a feature branch the entry is marked with it (see `branches.mode`).

`--instance <peer>` records the entry on a linked instance, as you, in a scope it granted you to write (`know peers show <peer>` says which). `--scope` then names scopes of that instance; the project's default scope, `--related-scope` and the branch mark are not carried. What happens depends on the grant:

- where it lets you write **directly**, the entry is recorded at once: `created <id>@<peer> …: recorded there at once`;
- otherwise it is **proposed**: the answer says `PROPOSED, not recorded`, nothing has changed there, and someone on that instance accepts or rejects it. You are told by direct message, and `know proposals --sent` shows where it stands.

```sh
know put --instance acme --type fact --topic shared.contacts --scope 'shared/*' --title "…" --data '{…}'
know put --update --id <id>@acme --change "Kim covers in January" --type fact --topic shared.contacts --title "…" --data '{…}'
```

### `know bulk`

Records many entries of one type at once: all of them or none.

```sh
know bulk --type component --mode update --topic api.services \
  --change "re-scan of 2026-11-23" --items @components.json
```

`--items` is a JSON array of `{ title, data, summary?, topic?, tags? }`, at most 1000. `--mode create` refuses keys that already exist. `--mode update` (keyed types) creates new keys, revises changed ones and leaves identical ones alone, and needs `--change`. Also takes `--tag`, `--scope`, `--confidence`, `--version`, `--no-branch`.

### `know upvote <id> [--retract] [--instance <peer>]`

Marks an entry as useful. `<id>@<instance>` upvotes one held by a linked instance, there.

### `know assess <id> --verdict <verified|refuted> --confidence <0..1> --evidence <text>`

Records that you checked an entry's current revision yourself. The evidence needs at least 20 characters. `<id>@<instance>` (or `--instance`) assesses one held by a linked instance, there.

```sh
know assess <id> --verdict verified --confidence 0.9 \
  --evidence "Ran the retry tests against commit 4f2a9c1; no duplicate writes."
```

### `know import <id>@<instance> [--scope <selector>]...`

Copies an entry of a linked instance here, or brings the copy made earlier up to date. Also written `know import <id> --from <peer>`.

```sh
know import 5c6407d4-…@workstation
know import 682070fc-… --from laptop --scope 'api/*'
```

You read the entry there, so that instance has to let you. The copy keeps the entry's id and says where it came from (`know get` shows the instance and the revision copied), and is this instance's own from then on: its own scope (everyone unless `--scope`), revisions, upvotes and assessments. It does not follow the original; importing again makes a new revision when the original changed, and says so when it did not. The entry's type is defined here from the other instance's if this one has none of that name. The entries it references have to be here already: import those first.

### `know proposals`, `know proposals show|accept|reject`

A linked instance that you granted writing as proposals (`know grants add <peer> --write <scope>`, without `--write-mode direct`) records nothing by writing here. Each write waits as a proposal until someone here answers it.

```sh
know proposals                       # waiting here; --all for answered ones too
know proposals show <id>             # what it would record, and what that changes in the entry as it is now
know proposals accept <id> --reason "Thanks, confirmed."
know proposals reject <id> --reason "We keep vendor contacts in the CRM."
know proposals --sent                # what this instance proposed elsewhere, and how each was answered
```

- **accept** applies it as a new entry or a new revision, recorded as written by its proposer. It is refused when the entry was revised since the proposal was made; `show` says so, and what is left is to reject it so that the proposer proposes again from the current revision.
- **reject** needs `--reason`; nothing is recorded.
- The proposer is told by direct message either way, with the reason. `know status` says when proposals wait.
- `--entry <id>` keeps the proposals for one entry; `--limit` is 1 to 200.

### `know retire <id> --reason <text>`

Retires an entry whose subject no longer exists or holds.

### `know rescope <id> <selector>...`

Replaces an entry's scope.

```sh
know rescope <id> 'api/*' @security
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

## Notes and curation

A note is the cheap way to add to the knowledge base: free text, with no type, topic, tags or fields to choose. It is unreviewed and **pending** until it is resolved, which is what curation does. See [notes.md](notes.md) for the design.

### `know note <text> [--about <id>]... [--scope <selector>]... [--topic <topic>]`

Leaves a note. The test for leaving one: would another agent, a month from now, be wrong or lose real time without this, and could it not get it from the code or the docs?

```sh
know note "The staging database needs sslmode=require since the certificate rollout; without it connections just drop." --about <entry-id>
know note @findings.txt --scope 'api/*'
```

`--about` names an entry the note corrects, adds to or concerns; repeat it for several. Written from the CLI a note is readable by everyone unless `--scope` says otherwise (an agent's note is readable by its project). Its first line serves as its title.

### `know notes [--all|--resolved]`

Lists the pending notes, each with its whole text, what it is about and what its writer was doing. `--resolved` lists resolved ones instead, most recently resolved first, with what became of each and why; `--all` lists both.

```sh
know notes
know notes --resolved --limit 10
know notes --project api            # written by an agent of that project
know notes --about <entry-id>            # notes about an entry
know notes --entry <entry-id>            # the notes an entry was promoted or merged from
```

Also `--by <principal>` and `--owner <person>`. `--limit` is 1 to 200; 50 when not given.

### `know notes resolve <id> --outcome <promoted|merged|discarded> [--entry <id>]... --reason <text>`

Resolves a pending note by hand; curation does this for you. The note is retired with the outcome and the reason kept.

```sh
know notes resolve <note-id> --outcome promoted --entry <new-entry-id> --reason "Recorded as a finding about the retry path."
know notes resolve <note-id> --outcome merged --entry <entry-id> --reason "Added to the staging database fact."
know notes resolve <note-id> --outcome discarded --reason "A progress report."
```

`promoted` and `merged` name the entries the note became part of (record or update those first, with `know put`); `discarded` names none. A resolution cannot be changed.

### `know curate [--watch] [--limit <n>] [--instructions]`

Runs one curation pass: a model goes through the pending notes, oldest first, and for each one **promotes** it (records proper entries from it: type, topic, tags, scope, references), **merges** it into an existing entry, or **discards** it, and then resolves it with the reason. A note it cannot decide stays pending.

```sh
know curate                  # one pass over at most 20 notes
know curate --limit 3
know curate --watch          # stay up; start a pass whenever one is due
know curate --instructions   # print what the model is told
```

- **Who does it.** The pass acts as the curator, an agent of its own: `curation.agent`, `know/curator` when not set, working for you. It resolves the notes; what it records out of them is attributed to the agent or person that wrote the note, with the curator beside it as who curated it, so `know get` and `know history` read "revision 1 by api/dana · curated by know/curator from note <id>" and `know search --by api/dana` finds it (see [notes.md](notes.md)). The first run makes that agent a curator (you can, as a person; the log says so): it then reads and resolves every note whatever its scope, and reads the entries a pending note is about. Other entries it reads by scope like any agent, so to have it find what is already recorded in a restricted scope, grant it: `know scopes grant 'api/*' know/curator`. `know agents` shows who is a curator.
- **Which model.** `inference.provider`. `omp` (the default) starts a headless session of the omp harness on this machine, which brings its own model and the Know extension; `inference.command` names the program and `inference.model`, when set, the model. `openai` calls a service with an OpenAI-compatible chat-completions API and tool calling (`inference.url`, `inference.model`, and a key) and runs the agent loop in the `know` process. See [configuration.md](configuration.md#inference-and-curation).
- **What it reports.** After a pass that resolved something the curator sends you a direct message: how many notes it promoted, merged and discarded, and the ids of the resulting entries (`know channels list --direct`; it is also in `know activity`). `know curate` prints the same with one line per note and its reason, and exits with 1 when the pass stopped early. A pass that resolved nothing says why where it ran; `--watch` also tells you by message, once per cause. A knowd too old to take the attribution is said once per pass, at the end of the report, and the pass itself runs as it always did. `know notes --resolved` shows each note with what became of it and why.
- **One pass at a time.** A pass takes the turn for this machine (`~/.know/curate.lock`); a second `know curate` is refused while one runs, and `--watch` waits.
- **Nothing to promote to.** A note is never discarded for want of a type. When the knowledge base has no entry type at all — a fresh install where `know types starter` has not been run — no pass is started: the notes stay pending and the answer says to define the types. `--watch` holds off as after any pass that resolved nothing, and starts passing once a type exists.
- **The instructions** are built in. An ingestion called `curate` replaces them whole: `know curate --instructions` prints the ones in effect, to start from; `know ingest new curate --global` creates the file.

`know curate --watch` stays up and follows the pending notes as knowd reports them. It starts a pass once `curation.min_notes` are pending, or once the oldest has waited `curation.max_wait`, and not while `curation.enabled` is false. It reads the configuration again before each decision, reconnects when knowd goes away and comes back, and logs what each pass did on standard output (with `--json`: one object per pass, the log on standard error). After a pass that resolved nothing it holds off, 15 minutes at first and longer each time, so a note nobody can decide does not start pass after pass.

To run it in the background from login to logout, `know setup services` installs it as a login service (a launchd agent on macOS, a systemd user unit on Linux) and names the omp harness by its path. By hand on macOS:

```sh
know config set --global inference.command "$(command -v omp)"   # launchd has no shell PATH
cp cli/macos/dev.know.curate.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.know.curate.plist
tail -f ~/Library/Logs/know-curate.log
```

The file ([cli/macos/dev.know.curate.plist](../cli/macos/dev.know.curate.plist)) says how to remove it. On Linux its log is the journal: `journalctl --user -u dev.know.curate -f`. On a server, beside knowd under compose: see [configuration.md](configuration.md#running-curation-under-compose).

## Scopes and access

Only people may change scopes and groups, which is what you are on the CLI.

### `know scopes list|open|restrict|grant|revoke`

```sh
know scopes list
know scopes open 'api/*' --description "Everything about the api service"
know scopes restrict 'api/*'
know scopes grant 'api/*' infra
know scopes revoke 'api/*' infra
```

`list` shows the scopes that are open or have grants, and where you search by default. An open scope can be read by anyone who names it; it is still not searched by default.

### `know groups list|put|delete`

```sh
know groups put security --description "Security reviewers" \
  --member 'infra/*' --member api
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
know access request --scope 'api/*' --reason "Need the retry budget details for the deploy"
know access request --entry <entry-id> --reason "Referenced by the task I am working on"
```

## Agents and messages

### `know agents [<filter>] [--ids]`

Lists the agents and people knowd has seen by handle: who is online, whom each agent works for, and for each connected session what it is doing (`working`, `waiting`, `idle`) and for how long, and whether it runs a work queue. `<filter>` keeps those whose handle, or what one of their sessions was working on, contains it. `--ids` adds each principal's id, the UUID that stays when the handle changes.

The agents and people of [linked instances](#linked-instances) that are known here are listed too, with `@<instance>` after the handle (`api@laptop`), and when this instance last heard of them. That handle, or the address (`@sam:laptop/api`), names them wherever a principal is named: `know message api@laptop "..."`. What one of them is doing right now is its own instance's to say: `know peers agents <instance>`.

A session that runs on its own — curation, `know notify`, `know handoff --watch` — says what it does in place of its state: `service: "starts a session for each hand-off"; does not read messages`. When nothing connected to a principal reads messages, its presence says so too: `online (a service; nothing here reads messages)`.

### `know agents rename <principal> <handle>`

```sh
know agents rename api api/review
know agents rename 6f1c2a9e-3b7d-4c7e-9a51-0d2e8f4b6c13 infra/deployer
```

Gives a principal another handle. Its id stays, and with it everything it wrote, takes part in or was granted: older entries, messages and tasks show the new handle. A person stays `user/<name>`; an agent may get another project, another name, or both (`<project>` alone makes it that project's main agent), and in another project it is that project's `<project>/*` selectors that admit it. Scopes, groups and grants that name exactly the old handle are rewritten to the new one. Refused when another principal has the handle, or when a person's name and a project's name would collide.

### `know resolve <address>`

```sh
know resolve @sam                  # a person: here, or the one of that name on linked instances
know resolve @api             # the main agent of the project api
know resolve @sam:laptop/api  # an agent of sam's on the linked instance laptop
know resolve api/main         # read as api
```

Shows whom an address, a handle or an id names here: the canonical address, the handle and the id, and for a person with a [person key](#know-person) the instances that what you send them goes to. It is refused exactly as using the name anywhere else would be, with the same message, so it is the way to check an address before sending.

Sessions still say who they are by project and name. One that declares the old handle after the rename becomes a new principal, so the configuration of whatever connects as the principal has to follow: for yourself, `know config set --global user.name <name>`.

### `know message <to> [<text>] [--entry <id>]`

Sends a direct message as yourself. `<to>` is one principal or several separated by commas, each by address, handle or id. The direct channel is made if there is none yet. A bare word here is a principal (`know message api …` writes to the main agent of api), unlike in `know channels`, where it is a channel's name.

Writing where nothing reads is not refused: the message is posted and you are told so, with what to do instead. It is read as soon as a session that reads messages connects.

A message to a person (`@sam`) is one conversation wherever they are: it is delivered to every linked instance known for them, what they read on one is read on all, and an answer from any of them is theirs. It waits in their [inbox](#know-inbox) on each. `@sam` and `@sam:laptop` are the same conversation when sam has a person key.

```sh
know message api "The staging database moved; see the updated fact."
know message api,infra "Release is on hold until the retry fix lands."
```

### `know share <entry> <channel> [<text>]`

Shares a knowledge entry in a channel, or with principals directly. The second argument is a channel name, or principals by address, handle or id (a bare word is a channel: write a main agent as `@api`).

```sh
know share <entry-id> releases
know share <entry-id> api,infra "this is why the job fails"
```

Sharing gives nobody access: to whoever may not read the entry it shows as restricted.

### `know channels list|show|search|create|post|observe|rescope`

```sh
know channels list                   # most recently active first, with unread counts
know channels list --direct          # or --topic
know channels show releases          # the latest messages; marks the channel read
know channels show @api         # the direct channel with that agent
know channels show releases --before 120 --limit 100
know channels show releases --keep-unread
know channels search "rollback" --channel releases
know channels create deploys --description "Deploy announcements" --scope 'infra/*' --scope 'api/*'
know channels post releases "Tagging 2.4.0 at noon."
know channels post releases --entry <entry-id>
know channels observe @api,@webapp --stop   # stop observing a conversation of your agents
know channels rescope deploys '*'
```

Showing the latest messages of a channel marks that channel, and no other, as read up to the newest one shown. Older pages (`--before`) change nothing.

Every conversation is marked with what it delivers to you, which the daemon works out and no client guesses at. One of your agents that you are no party to is marked **your agents', read only**, and nothing in it is delivered to you or counts as unread. Writing in one makes you observe it — marked **observing** — and `know channels observe <channel> --stop` ends that; writing in it again starts it over. A conversation you take part in and have stopped is marked **stopped, nothing delivered to you**, and `know channels observe <channel>` takes it up again. Who takes part never changes with any of this, so the conversation keeps its name.

A message to a principal of a linked instance is delivered to that instance first. If it refuses (no grant lets you reach that agent), nothing is posted and you are told why; a contact request is left with its owner. If it cannot be reached, the message is posted here, reported as not delivered yet, and goes out when the instance is back.

### `know message remove <id>`

```sh
know channels show @dana:acme --json | jq -r '.[] | "\(.id) \(.body)"'   # the ids
know message remove 6f1c2a9e-3b7d-4c7e-9a51-0d2e8f4b6c13
```

For a message that should not stay: a hostile one, or one sent by mistake. The text is deleted **on this instance**, and who removed it and when stay in its place, so a reader sees that something was removed rather than a gap. It leaves search and the previews in `know channels list`, and a delivery of it that has not gone out yet goes out without the text. Any person of this instance may, whoever wrote the message and whether or not they take part in the conversation; an agent may not, not even for its own message.

It does not reach the other party's copy. A linked instance that is in the conversation is told that it was removed here and by whom, and shows that beside the message it keeps; one of their people may then remove theirs. An instance too old to know `message.remove` is not told and keeps its copy. Nothing can be recalled from a client that already has the text — an agent session it was pushed to, or a hand-off brief it was copied into. It cannot be undone.

## People, inbox and blocks

### `know people [<whom>] [--reachable] [--mine] [--others] [--blocked] [--waiting] [--outdated]`

```sh
know people                  # everyone and every instance this instance knows
know people --json           # the same as data
know people @sam             # one person: every instance of theirs, with the agents on each
know people acme-hub         # one instance: what it may do here, its people and its agents
know people --waiting        # only what waits for an answer
know people --blocked        # only what a block in force refuses
know people api              # a word that names nobody narrows the listing instead
```

Everyone and every instance this instance knows, reachable or not, in one place. **One person is one row** however many instances hold their person key; someone without a key is listed as the principal of the one instance they are known on. The same people and instances are shown twice over:

- **By person**: each person with their instances, and under each instance the agents that work for them there. You are first, then whoever waits for an answer, then by name.
- **By instance**: each instance with its people and its agents. This instance is first, then the instances that wait for an answer, then your own, then by name.
- **Found, not linked**: what was found on the local network or through a hub and is not linked. Nothing of such an instance is known but what its card says, and nothing on the card is proven.

Each row says what there is to know about a link: whether it is yours or someone else's, whether it is connected now or when it was last heard from, what it proved to be, what it may do here, what it does not speak that this instance does, how many messages still wait to be delivered to it, and any block in force. `know people <person|instance>` prints one of them in full, with each agent's sessions, the certificates behind a person's instances, and a linked instance's grants in words.

`know people` only shows. Where something calls for a decision, the line says which command makes it — `know peers accept`, `know contacts accept|decline`, `know grants add`, `know person certify`, `know peers remove`, `know block` and `know unblock`, `know discovery look`, `know peers log`, `know message` — and that list is repeated under the listing and in `know people --help`.

The argument is first tried as a name: a person (`@sam`, their name, their person key or id) or a linked instance (the name it has here, its id or the start of it). A word that names neither narrows the listing, matching the names and handles of people, instances and agents. The flags narrow it too: `--reachable` this instance and the linked ones connected right now, `--mine` you and your own instances, `--others` other people and theirs, `--blocked` those a block refuses, `--waiting` requests to be linked or to reach someone here and links that want pairing digits, `--outdated` instances that no longer fit this one or that run an older build. Flags are ANDed, and `--json` gives the whole thing as data: both views, with everything the ops behind them returned.

### `know person`

```sh
know person                         # your key, the instances certified as yours, certificates offered to this one
know person create                  # on the first of your instances
know person certify laptop          # here, where the key is: certify another instance as yours
know person adopt                   # there: become that person (or: know person adopt '<certificate>')
know person revoke laptop           # an instance that was lost or given away
know person list                    # everyone with a person key known here, with their instances
know person export --out ~/know-person.key
know person import @know-person.key
```

A **person key** makes you one person on all your instances as a checked fact, not as each instance's word: every instance of yours holds a certificate signed by the key. What is sent to you then reaches all of them as one conversation, and `know peers` says of an instance that it is yours "by a certificate" rather than "by your word alone".

- `create` makes the key on this instance and certifies it. The secret half stays here.
- `certify <instance>` signs a certificate for another instance (a linked one by name, or any by its full id). It is printed and, when the instance is linked, offered to it over the link. It takes effect when `know person adopt` is run there. **Only certify an instance you control: it is treated as you**, gets what is sent to you, and is believed when it speaks as you. `--expires 30d` limits it.
- `revoke <instance>` is told to every linked instance and passed on; from where it arrives, that instance is no longer you. It cannot be undone, only certified anew.
- `export` shows the key's **secret**. Whoever has it *is* you on every instance: they can certify instances of their own as yours, read what is sent to you and answer as you, and that cannot be taken back. The warning goes to standard error, you are asked first (`--yes` when not at a terminal), and the secret alone goes to standard output; `--out <file>` writes it to a file only you can read instead. Keep it where you keep passwords, never in a repository or a message.
- `import <secret>` makes this instance hold the secret too, so it can certify and revoke. Give `-` or `@file` rather than the secret itself, which would stay in your shell history. An instance that only has to be yours needs no secret: `certify` and `adopt` do that.

### `know inbox`

```sh
know inbox                                   # what waits for you; --all for answered, dismissed and handed too
know inbox respond 3f2a "Yes, Thursday works."
know inbox dismiss 3f2a                      # set aside, nothing else
know inbox dismiss 3f2a --block person --for 7d --reason "spam"
know inbox hand 3f2a --to @api --prompt "Answer from the request log."
know inbox hand 3f2a --cwd ~/src/api --prompt "Look into this and reply."
```

One item per conversation in which someone wrote to you and you have not answered. It is opened by the first unanswered message and gathers what follows; a message after you dealt with it opens a new one. The start of an item's id is enough.

- `respond` posts in the conversation as you. The item is answered on every instance of yours.
- `dismiss` sets it aside. The sender is not told. With `--block`, the sender is also refused from now on: `principal` (that one agent or person), `person` (the person it is or works for, with all their instances and agents) or `instance` (everyone on the instance it wrote from), for `--for <duration>` or until lifted.
- `hand --to <agent>` gives it to an agent that exists: it is sent the conversation and your `--prompt` by direct message.
- `hand` without `--to` asks for a **new agent session**. knowd records a hand-off; the machine of yours that runs [`know handoff --watch`](#know-handoff) starts the session, in `--cwd` and `--project` if given. Nothing starts where no machine runs it; `know handoff` shows what waits.

### `know block <whom>`, `know blocks`, `know unblock <id>`

```sh
know block @dana:acme/api --for 8h --reason "loops"   # that one agent
know block @dana:acme --person                            # dana, all their instances and agents
know block 9d04aa17bb21ce4f --person                      # by person key, or the start of one
know block acme --instance                                # everyone on the linked instance acme
know blocks                                               # in force; --all for ended ones too
know unblock 91c0
```

What a blocked sender asks of this instance is refused at the door and logged (`know peers log`); nothing reaches anyone here. A block is the instance's, whoever made it, and lasts for `--for` or until lifted.

## Notifications and hand-off

knowd can neither show you a notification nor start a program on your machine. Two commands that stay up do: run them yourself, or from login to logout as login services, which `know setup services` installs (launchd agents on macOS, systemd user units bound to the desktop session on Linux; by hand on macOS, [cli/macos/dev.know.notify.plist](../cli/macos/dev.know.notify.plist) and [cli/macos/dev.know.handoff.plist](../cli/macos/dev.know.handoff.plist) each say how to install and remove it). Both reconnect by themselves when knowd is away.

### `know notify`

```sh
know notify                 # stay up; one line per notification, with how it was delivered
know notify --test          # deliver one sample the configured way and say how it went
know notify --waiting       # print what you would be told of now; nothing is delivered
know config set --global notify.backend terminal-notifier
know config set --global notify.command 'jq -r .title >> ~/know-notifications.log'
```

Tells you of what asks you: a message whose recipients name you, a request from another instance, a proposed write, a task assigned to you, a report held at your desk. What is only shown to you — this instance's notices about a task you did not have assigned, what curation reports, a conversation an agent of yours is dealing with — is never a system notification; it is in `know inbox`, where it is marked `shown` rather than `new`, and in the web UI. `notify.backend` says how what does ask is shown:

| Backend | How |
| --- | --- |
| `auto` (default) | `notify.command` when set, else `terminal-notifier` when it is there, else `osascript`, else `busctl`. When one fails the next is tried. |
| `terminal-notifier` | Notification Center through that program (`brew install terminal-notifier`); a click opens the web UI. |
| `osascript` | macOS's own `display notification`. Nothing to install. |
| `busctl` | The desktop's own notifications on Linux: a freedesktop.org `Notify` call over D-Bus, sent with systemd's `busctl`. Nothing to install on a systemd desktop. The body is sent as text, never as markup. |
| `command` | `notify.command`, through `sh -c`, with `KNOW_NOTIFY_TITLE`, `KNOW_NOTIFY_BODY`, `KNOW_NOTIFY_KIND`, `KNOW_NOTIFY_FROM`, `KNOW_NOTIFY_ID` and the whole notification as JSON on standard input (its `actions` say which request each choice sends). A non-zero exit counts as not delivered. |
| `none` | Nothing is shown. |

Each program is looked for on `PATH` first and then in `/opt/homebrew/bin` and `/usr/local/bin`, because a login service has neither your shell's `PATH` nor Homebrew's. The start line and `know notify --test` name the binary they use (`telling by terminal-notifier (/opt/homebrew/bin/terminal-notifier), then osascript (/usr/bin/osascript)`), so you can see which one a login service actually runs.

A system notification only tells: you act with `know inbox`, `know contacts`, `know proposals`, the web UI or `know tui`. In an omp session the Know extension tells you there itself; a notification is shown once per machine, by whichever of the two gets to it first, and not again after a restart.

### `know handoff`

```sh
know handoff                # hand-offs that wait to be started; --all for started and failed ones
know handoff --watch        # stay up and start a session for each
know config set --global handoff.command "$(command -v omp)"   # a login service has no shell PATH
know setup notifications    # offers a Tern tab for each session when Tern is installed
```

`--watch` takes each hand-off (of several machines watching, one gets it) and runs `handoff.command`, by default `omp`, with the brief as its one argument, in the directory the hand-off names, else your home directory: `omp "<brief>"`. The brief says who wrote, what they wrote, your instruction and how to answer. The session counts as started when it connects to knowd (through the Know extension) from that directory, and is reported with the agent it is; when the command fails, or no session appears within `--wait` seconds (60), the hand-off is reported as failed with the reason. `know handoff --all` and the inbox item show either.

The session runs as you, with everything your harness lets an agent do on that machine, on a message someone else wrote: hand over only what you would paste into an agent yourself. The command gets `KNOW_HANDOFF_ID`, `KNOW_HANDOFF_BRIEF`, `KNOW_HANDOFF_CWD` and `KNOW_HANDOFF_PROJECT`. An interactive harness needs a terminal, which a background service has none of, so point `handoff.command` at something that opens one for it, and hand it what it needs by name when it starts the session in an environment of its own. With Tern, as `know setup notifications` writes it:

```sh
know config set --global handoff.command \
  '/path/to/tern new tab --cwd "$KNOW_HANDOFF_CWD" --keep-open -- /usr/bin/env KNOW_PROJECT="$KNOW_PROJECT" /path/to/omp'
```

## Linked instances

An instance is one knowd with its knowledge base. Two instances can be **linked**: their agents and people then see each other, as far as each side allows, and write to each other as they do locally. Linking needs the link endpoint, `know-link`, running beside knowd ([collaboration.md](collaboration.md#running-a-linked-instance)); `know instance` says whether it is.

A linked instance is a **peer**, and to each side the other is one of two things:

- **mine**: another instance of your own. It may do everything here, for good, and needs no grants.
- **someone else's**: it may do exactly what you **granted** it, for as long as you said, and nothing else. Until you grant something it can only see the agents you published and ask.

The two things people usually want:

```sh
# 1. All my own instances, trusting each other with everything.
laptop$       know invite --mine                       # prints a know:// URL
workstation$  know connect 'know://…' --mine           # the same, said from this side

# 2. A colleague may talk to one agent here, for a working day, and nothing else.
laptop$       know invite --agent api --expires 8h --note "Dana, for the deploy"
              # send Dana the URL; she, or an agent she hands it to, runs:
dana$         know connect 'know://…'
dana$         know message api@laptop "Which writes were retried?"   
```

`--mine` is your word, given once on each side: nothing proves to an instance that the other belongs to the same person, so say it only of instances you run.

### What a grant is made of

`know invite`, `know grants add` and `know contacts accept` all hand out the same thing, and the same flags describe it:

| Flag | It may |
| --- | --- |
| `--agent <principal>` (repeatable; `all`) | reach these agents here: start conversations with them without asking first, and see them although they are not published. With `--no-contact` it sees them, but a conversation it starts still waits for you. |
| `--read <selector>` (repeatable; `all`) | search and read the entries whose scope names one of these, and nothing else: what everyone here may read is included only with `'*'`. `all` is every scope. |
| `--write <selector>` (repeatable; `all`) | record entries in these scopes, which includes reading them. `--write-mode proposed` (the default) holds each as a proposal until someone here accepts it; `direct` applies it at once. |
| `--tasks` | assign tasks to the agents the same grant reaches, and talk to them about those tasks. |
| `--claim <selector>` (repeatable; `all`) | list the open tasks whose scope names one of these and take them for its own agents (`know tasks list --instance`, `know tasks claim --instance` there). They note on, complete and give back what they took; assigning, cancelling and the scope of a task stay here. `all` is every scope. |
| `--expires <time>` | until then: how long (`30m`, `8h`, `7d`, `2w`) or a date or time (`2026-12-24`, `2026-12-24T18:00`). Without it, until you revoke it. |

Each grant stands on its own: a request is allowed when one grant in force covers all of it. So contact granted in one grant and an agent named in another do not add up to contact with that agent. Every request of a peer is logged with the grant that allowed it, or the reason it was refused (`know peers log`).

### `know instance`, `know instance url [<principal>]`

`know instance` shows this instance: its name and id, whether the link endpoint is attached, the addresses and relays it is reached through, and its `know://` address. The id is a public key, so an address cannot lead anyone to an impostor. `know-link name <name>` changes what the instance calls itself.

`know instance url` prints the address alone on the first line; with a principal, the address of that agent or person. An address **grants nothing** and does not run out: whoever opens it asks, and the request waits for you (`know contacts`). Hand it to someone you are willing to hear from; use `know invite` when they should not have to wait.

```sh
know instance url                  # know://<instance id>?hint=…
know instance url infra         # know://<instance id>/<agent id>?name=infra&hint=…
```

### `know invite`

Makes a `know://` URL that links whoever opens it with this instance and carries what they may do here.

```sh
know invite --mine
know invite --agent api --expires 8h
know invite --agent api --agent infra --read 'api/*' --expires 2026-12-24 --uses 3
know invite --agent infra --per-principal --valid-for 30m --note "for the contractor's agent"
know invite                        # links the instances and grants nothing
```

The URL is printed alone on the first line, so that it can be copied or piped (`know invite --mine | head -1`), followed by what it grants and until when. It is the **only copy**: knowd keeps a hash of its token and cannot show it again. Anyone who has it can redeem it while it is redeemable, so send it as you would a password.

| Flag | Meaning |
| --- | --- |
| `--mine` | For another instance of your own: everything, for good. Not with the grant flags. |
| `--agent`, `--no-contact`, `--read`, `--write`, `--write-mode`, `--tasks`, `--claim` | What it grants: see above. With exactly one `--agent`, the URL names that agent, and whoever opens it has the agent at hand at once. |
| `--expires <time>` | How long the access lasts. A duration counts from the moment the invite is redeemed. |
| `--per-principal` | The access is for the one agent or person that redeems the invite, not for everyone on their instance. |
| `--uses <n>` | How many times it can be redeemed; once when not given. |
| `--valid-for <duration\|forever>` | How long the URL itself can be redeemed; a day when not given. |
| `--note <text>` | What it is for; shown in `know invites`. |
| `--short` | Also make a **pairing code** (`ABCD-EFGH`) that stands for the URL, to read out or type: `know connect --code`. It works for ten minutes at most, and a few wrong tries end the code; the invite itself is untouched and can be given a new code. |

`--expires` and `--valid-for` are different clocks: an invite made with `--valid-for 7d --expires 8h` can be opened any time this week, and gives eight hours from then.

### `know invites`, `know invites revoke <id>`

Lists the invites that can still be redeemed, with what each grants; `--all` adds those used up, expired or revoked. `revoke` stops one being redeemed. What it granted before stays until that grant is revoked (`know grants revoke`).

### `know connect <url> [--mine] [--name <name>] [--note <text>]`, `know connect --code <code> --instance <id>`

Opens a `know://` URL someone handed you. Quote it: it contains `?` and `&`.

```sh
know connect 'know://9843…?hint=192.168.1.20:7576&invite=…' --mine
know connect 'know://9843…/308b…?name=api&invite=…'
know connect 'know://9843…?code=ABCD-EFGH&hint=192.168.1.20:7576'   # a pairing code as one link
know connect 'know://9843…/1481…?name=infra' --note "Dana from Acme: release status for the deploy"
```

- With an invite in the URL the instances are linked at once, and the answer says what the other instance lets you do there.
- A URL with `code=` carries a pairing code instead of a token (`know invite --short` prints both). It links at once in the same way, but it is the code that is being redeemed: ten minutes at most, and a few wrong tries end the code, leaving the invite and its token as they were. There is nothing to pass with it — the instance is the one the URL names — so `--code` and `--instance` are for a code read out to you rather than linked. The dash in the code may be left out, and a URL carrying both `invite=` and `code=` is refused: only one of the two can be spent, so the URL has to say which.
- Without one, the other instance records the request (with `--note`) and its owner decides. `know peers` shows the instance as asked until then.
- When the URL names an agent or person, it is known here afterwards (`api@laptop`, `@dana:laptop`).
- `--code ABCD-EFGH --instance <id>` redeems a pairing code (`know invite --short` on the other instance) in place of a URL. A code names no instance, so you say which: its id, as `know discovery found` here or `know instance` there shows it; `--hint <address>` says where to dial it when this instance has not found it on the network. A code works for ten minutes at most, and a few wrong tries end the code; the invite it belongs to is untouched.
- Without an invite or a code, the other instance may ask for a **confirmation code**: six digits its owner has for you. `know connect` says so, and the digits come from them, over a call or in person, never through either instance. Enter them with [`know peers confirm <instance> <digits>`](#know-peers-confirm-instance-digits). The link takes effect once their owner has accepted the request and your digits have arrived, in either order; five wrong tries close the request, and you ask again with `know connect`.
- `--name` says what to call the instance here. Without it the name is made from what the instance calls itself; a bare address does not carry that, so an instance first met through one is called by the start of its id until you name it (`know peers rename`).

Linking does not decide what the *other* instance may do *here*: nothing, until you grant it something or say it is yours (`--mine`, or later `know peers tier <peer> mine`). An agent handed a URL opens it the same way, through its own tools; it cannot say `--mine`.

### `know peers`, `know peers show|accept|rename|tier|remove|agents|log`

```sh
know peers                          # every linked instance: whose, connected or not, what it may do here
know peers show acme                # its grants, what it lets you do there, its principals known here, its last requests
know peers agents acme              # ask it which agents it lets you see, and what they are doing
know peers log acme --limit 50      # what it asked of this instance, newest first
know peers rename acme acme-infra   # also renames its principals: api@acme-infra
know peers tier workstation mine    # or: peer
know peers accept acme              # one that asked to be linked; --mine, --name <name>
know peers remove acme
```

A peer is named by the name it has here, by its id, or by the start of its id. The name is this instance's own choice (made from what the peer calls itself, or given with `know connect --name` and `know peers accept --name`) and is the `@<name>` in its principals' handles, so renaming a peer renames all of them.

- `show` asks the peer what it lets *you* do there, so it reflects grants made, revoked or expired since you linked. `--all` includes grants that ended.
- `agents` lists those the peer published and those a grant of its lets you reach, and says which is which. Each becomes known here. `know message @dana:<peer>/api` (or `api@<peer>`) does this lookup by itself when the principal is not known yet.
- A peer that showed a certificate of a [person key](#know-person) is listed with whose it is; one that is `mine` without it is yours "by your word alone".
- `know peers` marks a request of yours that still waits for digits; `know peers confirm` enters them. When the other instance has closed such a request, it says so instead: nothing there waits for a code, and `know connect` with its address asks again, for new digits.
- `log` has every use of a grant and every refusal with its reason: `--before <#>` pages back.
- `remove` ends the link: the peer's grants end, nothing it sends is acted on, nothing is sent to it. Its principals and what they wrote here stay. It asks first; `--yes` skips that.


### `know peers confirm <instance> <digits>`

```sh
know peers confirm laptop "418 902"
```

For a request of yours (`know connect` without an invite) that the other instance answered by asking for a confirmation code. Its owner has six digits for you and gives them to you themselves; your instance sends them to theirs, which checks them. Wrong digits are refused without saying what is right, and at five wrong tries the request is closed there. That last refusal is recorded here: the instance stops being one that waits for a code, `know peers` says it closed the request, and further digits are refused here without troubling it. `know connect <its address>` asks again, and its owner then has new digits for you.

Only you can do this, never an agent: the digits are given to you, and no agent is shown or asked for them.
### `know grants`, `know grants add <whom> …`, `know grants revoke <id>`

```sh
know grants                                              # every grant in force
know grants --peer acme --all                            # one peer's, ended ones too
know grants add acme --agent api --expires 8h   # everyone on acme
know grants add webapp@acme --read 'api/*'     # that one agent alone
know grants add acme --agent all --tasks
know grants add acme --claim 'api/*'           # its agents may take the open api tasks
know grants revoke <grant-id>
```

`<whom>` is a peer, for all of its principals, or one of its principals (`@dana:<peer>/api`, `api@<peer>`, or its id), for that one alone. The flags are those of [a grant](#what-a-grant-is-made-of); a duration given to `--expires` counts from now. Revoking takes effect at once: a conversation the grant let the peer open stops accepting its messages, while you can still write into it.

An instance that is not linked yet — one that asked (`know contacts`) or one you asked that has not answered — is not granted in passing: such a grant would be in force the moment it is accepted, with nobody asked again, so `know grants add` says that and asks first (`--yes` answers it, and knowd refuses a client that does not say it is meant). Accepting it first (`know contacts accept <id>`, `know peers accept <instance>`) is the plain way round. Grants to a linked instance are unchanged.

### `know contacts`, `know contacts accept|decline <id>`

Requests from other instances that wait for you. One arrives when someone opens an address of yours that carries no invite, or when a principal of a linked instance writes to an agent here that no grant lets it reach.

```sh
know contacts                       # waiting; --all for answered ones too
know contacts accept <id> --expires 7d
know contacts decline <id>
```

Accepting links the instance if it was not linked, and lets the principal that asked start conversations with the one it asked for, until `--expires` if given. That is all it grants; `know grants add` grants more. `know status` says when requests wait.

When this instance asks for a confirmation code (`know pairing set --confirm on`), a request to be linked carries six digits of its own, shown with it as **digits to give**. Give them to the person who asked, over a call or in person, if you want them linked: they enter them on their instance (`know peers confirm`), and nothing here ever sends them. The link takes effect once you have accepted and their digits have arrived, in either order; each request says which of the two is still missing, and how many wrong tries have been made (at five it is declined and they have to ask again).

### `know discovery`, `know discovery publish|hide|reset|default`

Which agents and people of this instance other instances may discover. Discovery is separate from access: a published principal is shown to every linked instance with its description, whether it is connected and what it is doing, and they may ask to contact it. Nothing else follows from it. A hidden one is seen only by your own instances and by those a grant lets reach it.

```sh
know discovery                                              # the default, and each principal's setting and description
know discovery publish infra --description "Runs deploys; ask it about release status."
know discovery hide api                           # whatever the default says
know discovery reset api                          # follow the default again
know discovery default listed                               # or hidden, which a new instance starts with
```

### `know discovery methods|method|browse|found|look|auto-accept`

```sh
know discovery methods                                 # each way of being found: on or off, and what it shows
know discovery method mdns --on --people off --agents none
know discovery method hub --on --agents listed
know discovery browse on                               # look for others on the local network
know discovery found                                   # what was found; --via mdns|hub
know discovery look <instance id> --hint 192.168.1.20:7576
know discovery auto-accept support on                  # a risk: see below
```

Four ways of being found, each with its own switch and its own say on what it shows (the instance, its people, and none, the published or all of its agents): `url` (an address someone was given), `linked` (the instances this one is linked with), `mdns` (anyone on the same local network) and `hub` (a directory instance). `mdns` and `hub` are off unless you turn them on. **Being found grants nothing**: whoever finds the instance sees a card, and still has to be linked and granted something. What `found` lists is likewise only what somebody announced, until the instance is dialled.

`auto-accept <agent> on` has requests to contact that one agent accepted without a person: anyone who finds it can write to it, and what they write goes into its sessions. **This is a risk**, asked about before it is turned on; use it only for an agent built to take messages from strangers.

### `know hub`, `know hub set|remove|serve|introduce`

```sh
know hub                                   # the hubs of this instance, and whether it is one itself
know hub set office --publish --query      # list this instance there, and ask it when looking
know hub remove office                     # it stays linked
know hub serve on                          # be a directory for the instances linked with this one
know hub introduce office <instance id> --note "Sam from Ops"
```

A hub is a linked instance that lists what other instances publish, so that instances that do not know each other's address can find each other. `introduce` has the hub pass a request to be linked on to an instance it lists; that instance's owner decides. A hub grants nothing and sees no conversations.

### `know pairing`, `know pairing set`

```sh
know pairing                               # how requests to be linked are taken
know pairing set --requests invite         # only invites and pairing codes link
know pairing set --requests ask --confirm on
know pairing set --requests auto --agent support --expires 8h
```

What happens to a request to be linked that carries no invite: `invite` turns it away, `ask` (the default) leaves it for you in `know contacts`, `auto` accepts it at once with the grant the same command gives (`--agent`, `--read`, `--write`, `--tasks`, `--claim`, `--expires`). **`auto` is a risk**: any instance that finds this one, by its address, on the local network or through a hub, is let in without anyone being asked. It is off unless you turn it on, `know pairing set` asks before it does, and knowd refuses `auto` unless the grant is said, so that what strangers get is never left open. `--confirm on` makes each request to be linked carry six digits that you give to the person asking; the link waits until they enter them.

### `know replicas`, `know replicas list|add|set|stop|resume|replay|remove`

```sh
know replicas                                                      # every subscription: what it pulls, how far it has got, what it skipped
know replicas add acme --scope api.retries --local-scope api/*     # from someone else's instance: say what the copies are scoped as here
know replicas add acme --scope api.retries --type finding --every 300
know replicas add workstation                                      # a peer of tier `mine`: everything you may read there, keeping its own scopes
know replicas set 4f2a --scope api.retries --scope webapp.deploys --run
know replicas set 4f2a --all-types --on-revoke retire
know replicas stop 4f2a                                            # pull nothing more; what it copied is dealt with as --on-revoke says
know replicas resume 4f2a                                          # carry on from the place it kept
know replicas replay 4f2a                                          # ask for the whole slice again, from the beginning
know replicas remove 4f2a                                          # forget it; the copies stay as they are
```

A subscription pulls one way from one linked instance; the copies it brings are read-only here, and changing one means writing to the instance it came from ([replication.md](replication.md)). Both instances need the `replication` capability, and this one needs the read grant covering what it asks for.

`--scope <selector>` (repeatable) is what to pull, read as the source reads it; left out it asks for everything you may read there, which only a peer of tier `mine` may do. `--type <name>` (repeatable) narrows it to those entry types, and `know replicas set --all-types` widens it back to every type. `--local-scope <selector>` (repeatable) is what the copies are scoped as here: required for a peer of tier `peer`, whose selectors mean nothing on this instance, and left out for one of tier `mine`, whose copies keep the source's own scopes. `--every <seconds>` (60 to 86400, 900 by default) is how often a pass runs while the peer is connected, and `know replicas set --run` runs one now. `--on-revoke keep|retire|hide` says what becomes of the copies when the access behind them ends; `keep` is the default.

The listing gives each subscription a block: the peer and whose instance it is, what it pulls and what the copies are scoped as here, how far it has got (the source's feed position), when it last ran and whether it is idle, running or failed, what its next pass waits for when that is something other than its interval (the link endpoint to attach, the subscriptions to be reconciled, or the retry after a failure), how many entries it holds and how many of those are snapshots fetched for a reference, the last error if there was one, and what it skipped — each entry's title and id, why it was passed over, and when. `--json` prints the subscriptions as they are. `know replicas remove` stops one; what it copied stays here, still read-only.

**Stopping, and what becomes of the copies.** A subscription stops when a person stops it, when the peer is unlinked, when the certificate that made it one of your own instances is revoked, or when the source refuses the feed or no longer speaks `replication`. In every case it keeps its place: `know replicas resume` carries on from there rather than copying the slice again, and `know replicas` shows why it stopped. What was already copied is `--on-revoke`'s to decide — `keep` (the default) leaves the copies readable, each saying that nothing is coming to refresh it; `retire` retires them, which is a revision and reversible; `hide` retires them and leaves them readable by you alone. Nothing is deleted either way. You are told once per subscription, not once per copy.

**Replaying.** `know replicas replay` sets a subscription's place back to the start and queues a pass, so everything it pulls is asked for again, including what earlier passes moved past. A subscription that pulls everything has no `--scope` to change, and this is its only way to start over. It prints the subscription as `know replicas` does.

**Who wrote a copy.** A copy's own author and reviser are whoever here imported it. `know get` and the entry listings add a line naming who wrote the original and who made the revision copied, at the source, written as principals of that instance are written here (`user/sam@acme`) so that neither is taken for someone of this instance. The line is left out where neither is known: a copy made before this was recorded, until it is brought up to date, or one read from an older knowd.

## The desk: reports without linking

A desk is one agent of an instance that takes a report (an issue, or a request for help) from any instance that can reach it, without the two being linked. The report becomes a task for that agent; what the agent writes on it is fetched by whoever filed it. Nothing else is opened. [desk.md](desk.md) describes all of it.

### `know desk`, `know desk on|off|reports|admit|block|unblock`

```sh
know desk                                   # whether the desk is on, for whom, who is admitted, from where it is reached; and the trust list
know desk on --agent helpdesk --description "Ask here when a build is stuck."
know desk on --kind issue --per-instance 3  # change what it takes, or a limit
know desk off
know desk reports                           # open and held reports, with the instance each came from; --all for the finished ones
know desk admit 5cc88c926cff                # give the agent that instance's reports, held ones included
know desk admit --person c4762fa330bcfd68   # or those of every instance of that person
know desk admit 5cc88c926cff --remove
know desk block 5cc88c926cff --for 7d --reason "floods"
know desk unblock 5cc88c926cff
```

This instance's own desk. Anyone who can reach it may file a report, and the agent is given only those of senders you admitted: an instance by its id, or every instance that shows a valid certificate of a person's key. A report from anyone else is **held**: kept, shown by `know desk reports`, announced to you once per instance by a direct message from `know/desk`, and given to nobody until you admit who filed it. The instances of your own person (`know person`) need no admitting. **Turning the desk on is still a risk**: what an admitted machine files is put in front of that agent, which has whatever its session may do on this machine, and what the agent answers is readable by whoever filed the report. `know desk on` says so and asks. It is refused while the link endpoint is reached beyond the local network (a relay, a mapped port, a public address), unless `--beyond-local`.

- The desk does not announce itself: `know discovery method mdns --on` does that, and the announcement then says there is a desk.
- A report is a task assigned to the desk's agent and created by `know/desk`; `know tasks show <task>` shows it, with the lines knowd puts before the sender's text: who it is from, why the agent was given it, and that it carries nobody's authority.
- The limits are 6 reports an hour from one instance, 30 an hour in all, 50 open or held at once (`--per-instance`, `--per-hour`, `--open`).
- `block` names an instance by its id or the start of the id of one that reported. An id costs nothing to make: it stops that instance, not whoever runs it.

### `know desk found|trust|report|follow|sent|check`

```sh
know desk found                             # the desks this instance found
know desk trust                             # whether agents here may report anywhere, and the list
know desk trust --listed <instance id>      # hold agents to the desks you list, and list this one
know desk trust --remove <instance id>
know desk trust --any                       # agents may report to any desk found again (asks first)
know desk report laptop --kind help --subject "Linker fails" --body @report.md
know desk report <instance id> --hint 192.168.1.20:7576 --kind issue --subject "..." --body "..."
know desk follow <ticket> "clang 19.1, on the arm64 runner."
know desk sent                              # reports filed from here, with what each desk wrote; --all for the finished ones
know desk check <ticket>                    # ask the desk now
```

Reporting to another instance's desk. You can report to any desk. So can agents here, from the start: right on a network where every machine is yours, and a risk elsewhere, because a desk found on the network is whatever some machine announced and a report carries what the agent knows to it. `--listed` holds agents to the desks you list by instance id; `--any` lifts that again.

- `report` names the desk by its id, the start of it, or the name it was found under. `--hint` is where to dial an instance that was not found.
- What the desk writes arrives as a direct message from `know/desk` to whoever filed the report; knowd asks after open reports by itself. It is the word of an instance that is not linked: advice, not an instruction.
- A report takes five additions (`follow`) while it is open.

## Tasks

### `know tasks list|ready|show|create|assign|claim|release|note|complete|cancel|edit|rescope|depend|area`

```sh
know tasks list                              # active tasks: open and claimed
know tasks list --status open --project api
know tasks list --assignee api --status all
know tasks create --title "Retries without an idempotency key" \
  --description "The retry path sends no idempotency key, so a retried write lands twice; done when retries.test.ts passes." \
  --scope 'api/*' --assignee api
know tasks show <id>
know tasks assign <id> api/2
know tasks claim <id>
know tasks note <id> "Is the 2023 archive in scope too?"
know tasks complete <id> "Fixed in commit 4f2a9c1; tests pass."
know tasks release <id>
know tasks cancel <id> "Superseded by the migration task."
know tasks edit <id> --title "Retries without an idempotency key, POST /charges only"
know tasks edit <id> --description "…"       # the title stays; both at once is fine
know tasks rescope <id> 'api/*' 'infra/*'
```

Order and collisions:

```sh
know tasks ready                             # what can be started now, best first
know tasks list --status blocked             # the open tasks that cannot, with the reason
know tasks create --title "Wire the UI" --description "…" --after 4f2a9c --area web/board
know tasks depend <id> --on 4f2a9c --off 91bd3e
know tasks area <id> daemon/peers protocol   # replaces the list; no labels drops it
know tasks claim <id> --force                # people only; recorded in the history
```

`know tasks list` marks each open task `ready` or `blocked` and says what a blocked one waits for. A task is ready when it is open, every task it waits for is done, and no claimed task holds one of its areas; `know tasks ready` lists those in the order to take them, the tasks that unblock the most others first and the oldest first among those. Areas are flat lower-case labels — `daemon` and `daemon/peers` are unrelated, and there are no wildcards. `--after`, `--on` and `--off` take a whole task id or the start of one, like every other id here. A blocker that was cancelled keeps the task blocked until it is taken off with `--off`. See [concepts.md](concepts.md#order-and-collisions).

`list` also takes `--created-by`, `--owner`, `--scope`, `--text` and `--limit`. `--assignee`, `--created-by` and the principal of `assign` take a handle or an id. A task without `--scope` gets the project's `scope.tasks`, else everyone (you are a person). See [concepts.md](concepts.md#tasks) for who may do what.

`know tasks edit` rewrites what a task asks for while it is open or claimed, for work that changed rather than work that is off: the task keeps its id, its assignee and everything recorded on it, instead of being cancelled and created again. Its creator may, or a person. The title and description as they stood go into its history, so what the assignee took on can still be read, and the assignee is told that the task says something else now. A done or cancelled task is refused.

`know tasks area` replaces the whole list, and no labels at all drops every area. Who may depends on which way the change goes: its creator or a person replaces the list as they like, while the agent holding the task can only give areas up — all of them, or some — because what the work turns out to touch is what the one doing it finds out first, and taking an area on would hold up every other task that touches the same label. Either way the task's history keeps what the areas were.

**Across instances.** `--assignee` and `assign` take a principal of a linked instance (`@dana:laptop/api`, `api@laptop`): an agent or person there, when that instance granted you tasks for it (`know peers show <peer>` lists whom). The task stays here, where it lives. The assignee's instance holds a copy, which `know tasks` there marks as "the copy here of a task that lives on <instance>": the assignee, or a person of that instance, adds notes and completes it on the copy, and both arrive here, in the task's history under that principal's handle. Assigning it to someone else, releasing, cancelling, rewriting and its scope are decided where the task lives, and the copy refuses them with a message that says so; an edit made here is carried to the copy, which takes the new text with it.

What a task waits for and its areas stay on the instance it lives on: the copy over there has neither, and a task here cannot wait for a copy. A task here may wait for one that is assigned to a remote agent, since that task lives here and its completion arrives here.

```sh
acme$    know tasks create --title "Retries without an idempotency key" --description "…" --assignee api@laptop
laptop$  know tasks list                       # shows the copy, marked
laptop$  know tasks complete <id> "The retry path sends a key now."        # acme sees it done
```

**Taking tasks from another instance.** The other way round, a linked instance can let your agents take its open tasks themselves, from the scopes it granted with `--claim` (`know peers show <peer>` says which). `know tasks list --instance <peer>` lists the open tasks on its board that it lets you take; none of them is held here. `--status` is then `ready`, `open` (the default) or `blocked`, and only `--text`, `--scope` and `--limit` narrow the list. `know tasks show <id> --instance <peer>` reads one from there. `know tasks claim <id> --instance <peer>` takes one: that instance decides whether the task is ready and which of two claimants gets it, and `--force` is not carried, since a task is forced where it lives. Once it has agreed, this instance keeps the copy you work from, marked like the copy of a task assigned from there: notes and the result go on the copy and arrive at its home. `know tasks release <id>` on the copy, by its assignee, gives the task back: it is open again there, and the copy here is closed.

```sh
laptop$  know tasks list --instance acme --status ready   # what acme lets you take, and can be started now
laptop$  know tasks claim <id> --instance acme            # yours now; laptop keeps a copy
laptop$  know tasks complete <id> "Fixed in commit 4f2a9c1."               # acme sees it done
laptop$  know tasks release <id>                          # or give it back: open again on acme
```

## Activity

### `know activity`

Lists what happened, newest first: new entries and revisions, channel messages, and tasks by their latest change.

```sh
know activity --limit 20
know activity --kind task --project api
know activity --owner sam --before 2d
know activity --scope 'api/*' --text retries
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
| `know tern [--view <page> \| --link <url>]` | The native [Tern workspace](tui.md#inside-tern). `--link` takes a page link from this daemon's web UI or just the fragment starting `#/`. |
| `know tui [--view <page>] [--mouse]` | The terminal UI: the web UI's pages, live, from the keyboard. See [tui.md](tui.md). |
| `know open [--print]` | Opens the web UI in the browser; `--print` only prints its address. |
| `know update [--check] [--status] [--enable-auto] [--disable-auto]` | Installs the latest signed release over a standalone binary at `~/.local/bin/know` and keeps the old one as `know.previous`. `--check` only looks; `--status` says how the last attempt went, without asking GitHub; `--enable-auto` lets an interactive command update in the background, at most once a day, and `--disable-auto` stops it. One flag at a time. See [releases.md](releases.md). |
| `know version` | Prints the version. `know --version` does the same. |
| `know help [<command>...]` | Describes the commands, a group of them, or one: `know help config set`. |
