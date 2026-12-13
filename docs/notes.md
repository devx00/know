# Notes, suggestions and curation

Built and in use. The design is stated first, then "As built" says what knowd, the protocol and the clients actually do. Notes are `know note`, `know notes` and `know curate`; see [cli.md](cli.md#notes-and-curation).

## The problem

Agents rarely search the knowledge base and almost never add to it unless told to. Searching needs the agent to think of it mid-task. Recording properly is expensive: choose a type, a topic, tags and a scope, fill a schema, look up references. Lowering that cost by letting agents record anything would turn the knowledge base into a dumping ground.

## The parts

### 1. Suggestions at prompt time

When a person sends a prompt to a session, the extension searches by meaning with that prompt (and the project as context) and, if anything is close, adds a short block to the turn: how many entries may bear on it, and their titles with ids. Titles only: the agent decides whether to open them. Nothing is added when nothing clears the threshold. At most three are shown, and the threshold is stricter than an ordinary search's. Notes are not suggested, only counted (see 3).

Configuration: `suggest.enabled` (default true), `suggest.min_similarity`, `suggest.max`.

### 2. Notes

A note is the cheap way to contribute: one call with free text and, optionally, the ids of entries it is about. No type, topic, tags or schema.

- A note is stored as an entry of the built-in type `note` (`text`, `about`: references to entries of any type, `context`: what the writer was doing, filled by the client), so scopes, history, links and search by meaning work as for any entry.
- Its scope defaults to the writer's project. Curation decides how widely the resulting knowledge is shared.
- The test for leaving one, stated in the tool's description: *would another agent, a month from now, be wrong or lose real time without this, and could it not get it from the code or the docs?* Causes that took effort to find, decisions and their reasons, behaviour that contradicts what one would assume, and dead ends pass. What can be read off the repository, and progress reports, do not.

### 3. Notes are hidden unless asked for

- `entry.query`, `entry.topics`, `entry.tags` and `entry.graph` leave notes out by default. `notes: "include"` returns them with everything else; `notes: "only"` returns just notes.
- A query that left notes out can still say how many it hid: `entry.query` callers ask `note.matching` with the same filters and get a count. The extension and the CLI do this for every search with text and report "N notes not shown also match; pass the flag to see them".
- Subscriptions and suggestions never deliver notes.
- A note is marked as a note wherever it is shown: it is unreviewed.

### 4. Curation

Curation turns notes into knowledge. For each pending note it does one of:

- **promote**: record one or more proper entries (right type, topic, tags, scope, references) from it;
- **merge**: add what it says to an existing entry;
- **discard**: it does not pass the test, duplicates what is known, or is wrong.

Either way the note is resolved (`note.resolve { id, outcome, entries?, reason }`): it is retired with the outcome recorded, and promoted or merged entries point back at it as their source. A pending note is one that is not resolved.

Curation is an agent loop: it has to search, read and write. It runs automatically, as `know curate --watch`, a long-running process that starts a pass when enough notes are pending or the oldest has waited long enough (`curation.min_notes`, `curation.max_wait`), and `know curate` runs one pass by hand. What a pass did is reported to the person as a message and kept as an activity record.

A note is never discarded for want of a type: a note nothing can be recorded as stays pending. An instance whose knowledge base has no entry type at all (a fresh install that has not run `know types starter`) runs no pass: the notes stay pending and the pass says to define the types, so that `--watch` does not spend them on a model that has nothing to promote them to.

How long `--watch` waits after a pass that got nowhere depends on why it did. A pass whose model simply left the notes is a lack of progress: the next one is held off fifteen minutes, doubling to at most six hours. A pass that could not reach the inference service is not: it is retried after a minute, doubling to at most half an hour, and while it waits it asks the service whether it answers again — any answer counts, a refusal included — so a VPN that comes back up starts a pass at once. A harness that will not start on this machine is a setting to fix, not a service that is away, and is backed off from like any other failure.

Three failed passes in a row, and the curator says so once, in the same direct message it reports a pass in: the cause, how long it has been going on, and how many notes are pending. It does not repeat it while it keeps failing, and says once that curation works again when a pass gets through. That state is kept in `~/.know/curate-failing.json`, beside the lock, so that it can be read outside the watching process: `know setup --check` says `Curation is failing: …` with the cause and since when in place of `Curation is on: …` (a warning until the third failure, a problem from then on), and `know notes` and `know status` print the same line. It is cleared when a pass gets through, and also when no note is pending any more: notes resolved by hand end the failure as surely as a pass does.

### 5. A prompt at a natural boundary

When an agent completes a Know task or finishes delegated work, the completion step asks once whether it learned anything that passes the test, and offers the note tool. Ordinary sessions are not prompted.

## Inference providers

Curation (and later, other background work) needs a model. Which one is configuration:

```yaml
inference:
  provider: omp            # omp | openai | anthropic | ...
  # for a harness on this machine:
  command: omp             # how to start it
  # for a service:
  url: https://inference.example/v1
  model: some-model
  key_env: KNOW_INFERENCE_KEY   # name of the environment variable holding the key, never the key
```

- **A local harness** (`omp`): Know starts a headless session of the harness with the curation instructions; the harness brings its own model, tools and Know extension.
- **A service**: Know runs the agent loop itself against the service's API, offering the Know operations curation needs as tools. If the service can run a whole agent given an MCP endpoint, Know hands it knowd's `/mcp` instead.

The curator acts as its own agent principal (`know/curator` by default), owned by the person in `user.name`, so what it writes is attributable and its access can be scoped.

## As built

### knowd and the protocol

Migration `018_notes.sql`, `daemon/src/notes.ts`, and the note ops in `protocol/index.ts`.

**The type.** `note`, version 1, without a creator: `text` (required), `about` (an array of ids, each a reference to an entry of any type), `context`. Embedded for search by meaning; not notified. The type cannot be redefined, and `entry.put`, `entry.bulk` and `entry.retire` refuse it and point to the note ops. The migration stops if a type named `note` exists already.

**Ops.**

| Op | Does |
| --- | --- |
| `note.add { text, about?, context?, scope?, topic? }` | Leaves a note. Scope: the writer's `<project>/*`, or everyone for a person. Topic: `notes.<project>` (a `.` in the project becomes `-`), or `notes` for a person. The title is the first line, cut at 120 characters. |
| `note.list { status, by?, owner?, project?, about?, entry?, limit }` | Notes the caller may read, newest first. `about`: notes about an entry. `entry`: the resolved notes an entry was promoted or merged from. |
| `note.get { id }` | One note, pending or resolved, with its resolution. A note the caller may not read is answered like an id that is no note's. |
| `note.resolve { id, outcome, entries?, reason }` | Retires the note and records the outcome, the reason and the entries. `promoted` and `merged` need at least one entry, none of them a note; `discarded` takes none. A resolution cannot be changed. |
| `note.matching { ...the fields of entry.query }` | `{ count }` of pending notes the caller may read that match. |
| `note.status` | `{ pending, oldest }` for the caller. |
| `note.watch` | The same, then a push `{ push: "notes", pending, oldest }` whenever that changes for the caller. |
| `note.curator { principal, curator }` | Makes an agent a curator or takes it back. People only. |

**Hidden unless asked.** `notes: "exclude" | "include" | "only"`, default `exclude`, on `entry.query`, `entry.topics`, `entry.tags`, `entry.graph`, and on `entry.links`, whose `in` direction would otherwise list the notes about an entry. Because the type is not notified, no subscription, no `watch` and no `activity.list` carries a note; a subscription to the type is refused. `entry.get` reads a note like any entry: its `type` is `note`, and a resolved one is retired with `<outcome>: <reason>` as the change note in its history.

**Curators.** Notes stay within their writer's project, so an agent that curates for everyone could read almost none of them. A person makes it a curator; `PrincipalInfo.curator` shows it in the directory. A curator reads, lists, counts and resolves every note whatever its scope, and reads the entries a pending note is about for as long as that note is pending. It gains nothing else: other entries are read by scope, and scopes it should search are granted to it as to any agent. What it promotes it records with the note's scope, which needs no right, since any principal may give an entry any scope.

**Departures from the text above, and choices it left open.**

- A query that names `type: "note"` without `notes` is refused with what to add, rather than silently finding nothing.
- `note.matching` ignores `type`, `notes`, `include_retired`, `order` and `limit`, so that a client can send its query again unchanged. With `semantic` and no `min_similarity` it applies a floor of 0.55; without one every note would match.
- The wake-up for curation is its own op, `note.watch`, open to any principal, because `watch` is for people and the curator is an agent. Its push is not part of the `ServerPush` type: only a connection that asked receives it.
- `by`, `owner` and `project` on `note.list` match who wrote the note, never who resolved it.
- Resolved notes are read with `note.list`; there is no field on an entry that lists its source notes. `note.list { entry }` answers that.
- A note cannot be edited or brought back once written or resolved.
- Anyone who can read a note may resolve it, not only a curator.

**Consequences worth knowing.**

- Reading an entry carries what reading always carries: a curator may revise an entry a pending note is about (that is how a merge is done), and may also retire, assess or upvote it.
- A note can only be `about` entries its writer can read; `note.add` refuses any other id and records nothing. So a curator never reaches an entry through a note that the note's writer could not already read when it wrote the note. The check is made when the note is written: an entry whose scope is narrowed afterwards stays readable to a curator until the note is resolved.
- The push of `note.watch` follows notes being added and resolved, a note's scope being replaced, and a principal being made or unmade a curator. It does not follow changes to groups or scope grants; `note.status` is always exact.
