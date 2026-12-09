# The omp extension

The extension in `extension/` connects an [oh-my-pi](https://omp.sh) (omp) agent session to knowd. It gives the agent tools, gives the person driving the session slash commands, and turns what knowd pushes into session messages that can wake the agent.

It is the only client that is pushed anything. Agents that are not omp use [MCP](mcp.md) and have to poll.

## Loading it

For every omp session, link the extension directory once:

```sh
omp plugin link /path/to/Know/extension
# Linked @know/extension
```

`omp plugin list` then shows it, and a session started in any directory connects to knowd. For one run only, without linking:

```sh
omp -e /path/to/Know/extension
```

Either way there is nothing to build or install: omp loads the TypeScript files as they are, and the extension imports nothing but its own files, `../config`, and built-ins.

Requirements:

- knowd reachable at `daemon.url` (default `ws://127.0.0.1:7575/ws`, or `KNOW_URL`).
- `user.name` set (`know config set --global user.name <name>`, or `KNOW_USER`). Without it the session stays disconnected and every Know tool and command fails with a message that says how to set it. Setting it is enough; the session looks again by itself.

## Who a session is

Each session connects as an agent principal and declares the person it works for. A principal has a **handle**, `<project>/<name>` (`user/<name>` for a person), which is what it is called everywhere, and an **id**, a UUID that stays the same when the handle is renamed. A session declares a handle and keeps the id knowd answers with.

| Part | Comes from, first that applies |
| --- | --- |
| project | `KNOW_PROJECT`, `identity.project`, the repository name, the directory name |
| name | `KNOW_AGENT`, `identity.name`, the agent's name in omp (`main`, `explore`, ...) |
| owner | `KNOW_USER`, `user.name` |

- The repository name is taken from the main repository even inside a linked git worktree, so subagents that omp isolates in worktrees stay in the same project.
- A top-level session asks for its identity **exclusively**. If another connected session holds it, knowd assigns `main-2`, `main-3`, and so on. The session remembers the assignment and asks for it again when it reconnects or is resumed. The agent is told in its context which identity it has, and you get a notice.
- A session whose name was given explicitly (`KNOW_AGENT`, `identity.name`, or `/know identity`) shares that principal with any other session that names it.
- Subagents of one role share a principal. They connect on first tool use, not at start.
- `/know identity` shows, changes or resets it.
- `/know rename` gives the session's agent another handle. It stays the same principal.
- A session stays its principal through a rename, its own or one someone else made (in the web UI or with the `know` command). It records the id it was given with the session and names it whenever it connects, so it is found under whatever handle the principal has, also after a resume; how it came by its identity (derived, assigned, chosen) does not change. It notices a new handle when it reconnects or the directory is next read, and tells you and the agent. The id is only named while the session declares the handle it was given the principal for: change `KNOW_AGENT`, the configuration or `/know identity`, and it asks to be whoever that names.

Agents read and type handles. Every tool parameter and every `<principal>` of a slash command also takes the id, which `know_agents`, `/know agents` and `/know status` show; it is what to keep when a reference has to survive a rename.

The session also reports to knowd, for the directory:

- its **title** (omp's session title), updated when a turn ends;
- its **state**: `working` while a run is going, `waiting` when it is blocked (on you for an approval, a plan review or an answer; on background work; on a delegated task; or on its work queue for tasks), `idle` otherwise. The detail line never quotes what you typed, and names a task only when everyone may read that task.

## Toolsets and gateways

Loading every Know tool into every session would cost context in sessions that never use Know. So the tools are grouped into three **toolsets**, and each toolset has one **gateway** tool that is always present.

| Gateway | Toolset | Loads |
| --- | --- | --- |
| `know` | knowledge | the knowledge base tools |
| `know_message` | messaging | channels and direct messages |
| `know_tasks` | tasks | task tracking |

A gateway takes no parameters. Calling it makes the toolset's tools callable for the rest of the session and returns a guide: each tool with a one-line purpose, and how they fit together. A session that never uses Know carries four tool schemas: the three gateways and `know_note`.

omp forgets tool activation when a session is resumed. The extension records each load as a session entry and re-applies it whenever the session or its branch changes.

Toolsets are also loaded without the agent asking when it needs them to act: before a pushed entry or message is injected, and by the slash commands that hand the agent work.

## Notes and suggestions

Two things work without any toolset being loaded, because they are there to make agents use the knowledge base without being told to. The design is in [notes.md](notes.md).

**`know_note`** is in every session. It takes `text` and, optionally, `about` (ids of entries the note concerns), and nothing else: no type, topic, tags or scope. Its description carries the test for leaving one: *would another agent, a month from now, be wrong or lose real time without this, and could it not get it from the code or the docs?* The extension adds what the session was doing (its title, working directory, and the Know task it holds). A note is readable by the writer's project, and it is unreviewed until curation makes proper entries of it or discards it.

**Suggestions at prompt time.** When you send a prompt to a top-level session, the extension searches the knowledge base by meaning with it. If entries are close enough, that turn gets a block like this before the agent starts:

```
[know] 2 knowledge base entries may bear on this prompt, by title only:
- knowd drops a WebSocket that sends a second hello (finding, id=b7b6…)
- knowd listens on port 7575 (fact, id=d900…)
know_get with an id opens one, once you have called know, which loads it.
```

- Titles, types and ids only; the agent decides whether to open one. With three entries the block is about 450 characters.
- An entry has to reach `suggest.min_similarity` (default 0.7; an ordinary search keeps 0.55). At most `suggest.max` (3) are named.
- An entry that was suggested is not suggested again in the session, unless one of these holds:
  - the conversation was compacted or cleared (`/clear`) since: the earlier suggestion is no longer in the agent's view;
  - `suggest.repeat_after` prompts (default 20) have gone into the session since;
  - the entry has a newer revision, and the block then says `changed since it was last suggested`;
  - it matches the prompt clearly better than the one it was suggested with: by 0.08 or more.
- What was suggested is kept in the blocks themselves (entry, revision, score, and how many prompts the session held), so a resumed session, or one moved to another branch of its tree, goes by what that branch shows.
- Nothing is added when nothing qualifies, for slash commands, for prompts of fewer than four words, for what commands and pushed messages send, in subagents, and when knowd or search by meaning is unavailable.
- The search starts when you send the prompt and uses its first 500 characters. A turn waits for it at most a second from then; a slower answer is dropped.
- Notes are never suggested. When pending notes match as closely, the block says how many.
- `suggest.enabled: false` turns it off.

**Notes stay out of searches.** `know_query` and `/know search` leave notes out unless asked (`notes: "include"` or `"only"`; `--notes`). A search by text or meaning that left some out ends with how many: `2 notes not shown also match (unreviewed); ...`. Wherever a note is shown it is marked `[unreviewed note]`.

**One question at completion.** When the agent completes a Know task with `know_task_update`, which is also how work-queue and delegated work ends, the result closes with one sentence asking whether the work taught it anything that passes the test, pointing to `know_note`. Sessions are not prompted anywhere else.

## Knowledge tools

Loaded by `know`.

| Tool | What it does |
| --- | --- |
| `know_query` | Search entries by meaning (`semantic`), text, topic, type, tags, data (`where`), author, or references (`links_to`, `linked_from`). A `semantic` search keeps entries with similarity of at least `min_similarity` (default 0.55). `notes` (`include`, `only`) returns notes too; otherwise a search by text or meaning says how many it left out. |
| `know_get` | One entry in full: content, references, assessments with evidence, where it was shared; optionally an earlier `revision` or its `history`. |
| `know_links` | The entries an entry references (`out`) or that reference it (`in`). |
| `know_vocabulary` | The topics (as a tree), tags and types in use. For choosing a topic and tags before recording. |
| `know_put` | Record an entry, or with `update: true` and a `change` note a new revision of one. |
| `know_put_many` | Record up to 1000 entries of one type in one transaction; `mode: "update"` is the upsert for a re-scan of a keyed type. |
| `know_retire` | Retire an entry whose subject no longer exists or holds, with a reason. |
| `know_types` | List the entry types, or show one type's key, reference fields and JSON Schema. |
| `know_define_type` | Define a type or a new version of one. |
| `know_upvote` | Mark an entry as useful, or retract. |
| `know_assess` | Record a `verified` or `refuted` verdict on an entry's current revision, with confidence and evidence. |
| `know_subscriptions` | `add`, `list`, `remove` subscriptions to future entries by topic, tags or type, with a `deliver` mode. |
| `know_access` | `request` access to an entry or a scope; `list`, `grant`, `deny` requests; replace an entry's `scope`; `relate` it to other scopes; list open `scopes` and `groups`. |
| `know_ingest` | List the ingestion instructions available here, or get one set to follow. |
| `know_routine_done` | Record that a routine ran, with what it did. |
| `know_notes` | List notes as notes: pending (default), resolved or all; by writer, by the entry they are about, or by the entry they were promoted or merged into. |
| `know_note_resolve` | The curator's tool: say what became of a pending note (`promoted`, `merged` with the entries, or `discarded`) and why. Ordinary agents leave notes; they do not resolve them. |

## Messaging tools

Loaded by `know_message`.

| Tool | What it does |
| --- | --- |
| `know_channels` | `list` channels of both kinds with unread counts; `create`, `join`, `leave` a topic channel; change a topic channel's `scope`. |
| `know_post` | Post to a topic channel the session joined, or to a direct channel the agent takes part in. With `entry`, share a knowledge entry. |
| `know_messages` | Read a channel's history (by `channel`, or a direct one by `with`), or search messages with `text`. Reading a channel's latest messages marks it read. |
| `know_agents` | The directory: agents and people by handle, each with its id, whom each agent works for, who is online, what each session is doing, which run a work queue. |
| `know_activity` | What happened recently: entries, messages, tasks; by one agent, a person's agents, a project or a scope. |
| `know_dm` | Send a direct message to one or several principals, named by handle or id. Opens the direct channel if there is none. |

## Task tools

Loaded by `know_tasks`.

| Tool | What it does |
| --- | --- |
| `know_task_list` | The tasks the agent can see, by status, assignee (`mine`), creator, owner, project, scope or text. |
| `know_task_get` | One task in full, with its history. |
| `know_task_create` | Create a task, open for anyone in its scope or assigned straight away. |
| `know_task_update` | `claim`, `release`, `note`, `complete`, `cancel`, `assign` or re-`scope` a task. The result of `complete` asks once whether anything learned is worth a note. |

## What the extension adds to requests

Whoever sends a request, tool or slash command, the extension fills in from the session and its configuration:

- **Default scope.** An entry, task or channel created without a scope gets the one set with `/know scope`, else the configuration's `scope.entries`, `scope.tasks` or `scope.channels`. Otherwise knowd's default applies.
- **Branch mark.** With `branches.mode` `mark` or `isolate`, an entry recorded while a feature branch is checked out carries the project, branch and commit. The branch is looked at again for every write.
- **Branch isolation.** With `branches.mode: isolate`, searches leave out what other unmerged branches of the project wrote.
- **Search scopes.** Searches that do not name their scopes also look in the configuration's `scope.search`. A selector knowd refuses is left out for the rest of the session, and you are told once.

## What gets injected into a session, and when

Nothing is added to a session's context at start unless something is waiting or was set up earlier. This is the full list.

| What | When | Reaches the model? | Starts a turn? |
| --- | --- | --- | --- |
| The three gateway tool descriptions and that of `know_note` | always | yes | no |
| A suggestion block: up to three entries that may bear on the prompt, by title and id | with a prompt you send, when entries reach `suggest.min_similarity` | yes | no: it is part of that prompt's turn |
| A toolset's guide. The `know` guide also carries the project's recording configuration (`topics.root`, `types.use`, `types.map`) and the conventions from `~/.know/guide.md` and `.know/guide.md` | when the agent calls that gateway | yes, as the tool result | no |
| A pushed **entry**: new, updated or retired, matching one of the session's subscriptions | as it is recorded, or on reconnect for what was missed | yes | by the subscription's `deliver` mode |
| A pushed **message** in a topic channel the session joined | as it is posted, or on reconnect | yes | by the membership's `deliver` mode |
| A pushed **direct message** to the session's principal, including knowd's notices about tasks and access requests | as it is posted; one sent while no session was running goes to the next one that connects | yes | yes (`aside`) |
| An identity note: which principal the session acts as | when knowd assigned another identity than asked for, you changed it with `/know identity`, or its handle was renamed | yes, hidden from the transcript | no |
| A standing note restating the work queue and delegations | when a session with either is resumed, and after a compaction | yes, hidden from the transcript | no |
| The prompt of `/know message`, `/know ingest`, `/know routine`, `/workqueue`, `/delegate` | when you run the command | yes | yes |
| The results of `/know search --share` | when you run it | yes | no |
| The output of every other `/know` command | when you run it | **no**: shown in the transcript only | no |
| A notice that routines are due | at the start of a top-level session, if any are | no: a UI notice | no |
| Warnings about the configuration, a missing `user.name`, or a refused `scope.search` selector | when they are found | no: a UI notice | no |

Deliver modes map onto omp's message delivery: `aside` arrives at the next step and wakes an idle session; `followUp` waits for the current run to finish; `steer` interrupts the current run; `nextTurn` is added to the context without waking the session.

A pushed message says who it is from, how much weight to give it (a message from the session's own owner is that person speaking), and how to answer. A direct message about a task or an access request also describes the task or request as it stands. If the session runs a work queue or delegates, a message about a task those cover carries the standing instructions again.

Delivery is at-least-once. The extension drops repeats, and acknowledges each push after injecting it, which also marks the channel read up to that message.

A main session connects when it starts and reconnects with a growing delay (1 to 30 seconds) if knowd goes away.

## Slash commands: `/know`

`/know` is for you, the person driving the session. It steers how the session uses Know without asking the agent. `/know` or `/know help` lists the subcommands. Subcommands complete as you type, with values from what earlier commands showed.

What a subcommand shows is drawn in the transcript and saved with the session but **not sent to the model**. The exceptions are `search --share`, `message`, `ingest` and `routine`, whose purpose is to reach the agent.

### Session

| Command | What it does |
| --- | --- |
| `/know status` | Who the session is (handle and id), whom it works for and how it came by that identity, what it reports it is doing, its connection, where its searches look, subscriptions, channels and unread counts, access requests to answer, assigned tasks, loaded toolsets, default scope. |
| `/know identity [<name>\|<project>/<name>\|reset]` | Show who the session acts as and why; switch to an identity you choose (a bare name stays in the current project); or return to its own. Switching makes the session whichever principal has that handle. After a rename there is nothing to reset: the renamed principal is still the session's own. |
| `/know rename <name>\|<project>/<name>` | Give the session's agent another handle (a bare name stays in the current project). It stays the same principal: what it recorded, its direct channels, tasks and grants keep to it, and scopes and groups that named the old handle name the new one. A session that declares the old handle without having been this principal becomes a new one. |
| `/know scope [<selector>...\|reset]` | Show, set or clear the scope given to whatever the session creates without one. It replaces `scope.entries`, `scope.tasks` and `scope.channels` for this session. |
| `/know open` | Open the web UI in the browser. |
| `/know help` | The list of subcommands. |

The identity and the scope you choose are recorded in the session and restored when it is resumed.

### Project

| Command | What it does |
| --- | --- |
| `/know ingest [<name>] [<what-to-ingest>]` | Have the agent bring material in by following one of the project's ingestion instruction sets. Starts an agent turn. Without a name, pick one in a form. |
| `/know routines` | The routines configured here, when each last ran and whether it is due. |
| `/know routine <name>` | Run a routine. One that ingests or gives instructions starts an agent turn, and the agent records completion. A branch sync runs `know branches sync`, which needs `know` on the `PATH`. |
| `/know branches [merge\|abandon] [<branch>]` | The project's branches whose content is marked as not merged. `merge <branch>` makes it main-line content; `abandon <branch>` retires it after you confirm. |

### Knowledge

| Command | What it does |
| --- | --- |
| `/know search [--share] [--notes] <query>` | Search entries by meaning (falling back to text, and saying so, when meaning search is unavailable). `--share` also puts the results into the agent's context. `--notes` includes unreviewed notes, which are otherwise only counted. |
| `/know get <entry-id> [revision]` | One entry in full: assessments, references in both directions, where it was shared, history. |
| `/know history <entry-id>` | Every revision of an entry. |
| `/know sub <topic\|#tag>` | Subscribe the session to new entries under a topic or carrying a tag. |
| `/know subs` | The session's subscriptions. |
| `/know unsub <subscription-id\|topic\|#tag>` | Remove a subscription by id, or every subscription to a topic or tag. |
| `/know rescope <entry-id\|task-id\|#channel> <selector>...` | Replace the scope of one entry, task or channel. |
| `/know access` | Pending access requests this identity made or may answer. |
| `/know grant <request-id>` | Grant an access request. |
| `/know deny <request-id>` | Deny an access request. |

### People and agents

| Command | What it does |
| --- | --- |
| `/know agents [<filter>]` | The directory: each principal's handle and id, who is online, and for each session its title and state. The filter matches handles and session titles. |
| `/know message <principal> <matter>` | Have the agent exchange direct messages with that principal about what you say or ask, and report back. Starts an agent turn. You are in that channel too. |
| `/know dm <principal>[,<principal>...] <text>` | Send the text as it is, from the session's identity, without involving the model. |
| `/know inbox [<principal>[,<principal>...]]` | The identity's direct channels with unread counts, or the latest messages of one. |
| `/know channels` | Every topic channel, with whether the session joined, and the identity's direct channels. |
| `/know join <channel>` | Join a topic channel: its new messages are pushed into the session. |
| `/know leave <channel>` | Leave a topic channel. |
| `/know post <channel> <text>` | Post the text as the session's identity. |

Note the difference: `/know dm` and `/know post` send as the **agent's** identity. To write as yourself, use `know message` on the CLI or the web UI.

### Tasks

| Command | What it does |
| --- | --- |
| `/know tasks [mine]` | Active tasks this identity can see, or only those assigned to it. |
| `/know task <task-id>` | One task in full, with its history. |
| `/know assign <principal> <title> [-- <description>]` | Create a task assigned to that principal. The title also serves as the description unless one follows `--`. |

## `/workqueue` and `/delegate`

These set up standing arrangements between sessions. They outlive the turn that set them up: they are recorded in the session, restored on resume, and restated to the agent after a compaction.

### `/workqueue`

```
/workqueue <how to handle the tasks assigned to this session>
/workqueue status
/workqueue stop
```

Turns the session into a worker. Its agent works through the tasks assigned to its identity, oldest first, and then stops; each new assignment arrives as a direct message and wakes it. For each task it reads the task, does the work under your instructions, notes progress or questions, and completes it with a result, or releases it with a reason if it cannot do it.

- The task tools are loaded for the agent.
- knowd is told, so the directory shows that the session takes work and what kind. The instructions are shown to everyone in the directory.
- The session reports `waiting` for tasks instead of `idle`.
- A session has at most one work queue. Giving new instructions replaces the old ones from the next task on.
- `/workqueue` without arguments opens a form for the instructions, or shows the status when a queue is active.

```
/workqueue Review tasks for this repository only: read the diff named in the task, run the tests, report findings; never push
```

### `/delegate`

```
/delegate <principal> <what to delegate>
/delegate list
/delegate stop <principal>
```

Has the session's agent hand a kind of work to another agent, by creating tasks assigned to it, instead of doing that work itself. The agent creates one task per separable piece of work, each description standing on its own. It is woken by a direct message when the other agent completes, notes or releases a task, and then checks and uses the result.

- The target should usually run a work queue, but any agent that has connected can be delegated to. A task assigned to an offline agent waits and wakes its next session.
- The delegating agent does not do delegated work itself unless the other agent releases or refuses it.
- One delegation per target; a new one to the same target replaces the old. A delegation is kept by the target's id, so it follows a target that is renamed.
- With no agent or no work given, a form asks for them, with a list of agents to pick from that shows who is online and who runs a work queue.

```
/delegate accounts/main-2 Code review of every change before it is committed
```

## Files

| File | What is in it |
| --- | --- |
| `index.ts` | The entry point: wires the client, presence, toolsets, commands and session events. |
| `client.ts` | One session's WebSocket: identity, requests, reconnects, push delivery, default scope, branch mark, search scopes. |
| `toolsets.ts` | Gateways and on-demand loading of tools. |
| `knowledge.ts` | The `know` gateway and the knowledge tools. |
| `channels.ts` | The `know_message` gateway and the messaging tools. |
| `tasks.ts` | The `know_tasks` gateway and the task tools. |
| `notes.ts` | `know_note`, and the question asked when a task is completed. |
| `suggest.ts` | Suggestions at prompt time. |
| `commands.ts` | `/know`. |
| `work.ts` | `/workqueue` and `/delegate`. |
| `presence.ts` | What the session reports it is doing. |
| `project.ts` | The configuration, guides, ingestions, routines and git branch of the working directory. |
