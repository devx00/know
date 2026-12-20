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

Each session connects as an agent principal and declares the person it works for. A principal has a **handle**, which is what it is called everywhere, and an **id**, a UUID that stays the same when the handle is renamed. A session declares a handle and keeps the id knowd answers with.

| Handle | Who |
| --- | --- |
| `api` | The main agent of the project `api`: a top-level omp session in that repository. There is no `api/main`; where one is still written it is read as `api`. |
| `api/review` | Another agent of the project, e.g. a subagent of that role, or a session you named. |
| `api/2`, `api/review-2` | A second session running at the same time as `api`, or as `api/review`. |
| `user/sam` | A person. |

| Part | Comes from, first that applies |
| --- | --- |
| project | `KNOW_PROJECT`, `identity.project`, the repository name, the directory name |
| name | `KNOW_AGENT`, `identity.name`, the agent's name in omp (`explore`, `task`, ...). A top-level session is `main` in omp and declares no name: it is the project's main agent. |
| owner | `KNOW_USER`, `user.name` |

- The repository name is taken from the main repository even inside a linked git worktree, so subagents that omp isolates in worktrees stay in the same project.
- A top-level session asks for its identity **exclusively**. If another connected session holds it, knowd assigns the next free one: `api/2`, `api/3`, and so on. The session remembers the assignment and asks for it again when it reconnects or is resumed. The agent is told in its context which identity it has, and you get a notice.
- A session whose name was given explicitly (`KNOW_AGENT`, `identity.name`, or `/know identity`) shares that principal with any other session that names it.
- Subagents of one role share a principal. They connect on first tool use, not at start.
- `/know identity` shows, changes or resets it.
- `/know rename` gives the session's agent another handle. It stays the same principal.
- A session stays its principal through a rename, its own or one someone else made (in the web UI or with the `know` command). It records the id it was given with the session and names it whenever it connects, so it is found under whatever handle the principal has, also after a resume; how it came by its identity (derived, assigned, chosen) does not change. It notices a new handle when it reconnects or the directory is next read, and tells you and the agent. The id is only named while the session declares the handle it was given the principal for: change `KNOW_AGENT`, the configuration or `/know identity`, and it asks to be whoever that names.

Agents read and type handles. Every tool parameter and every `<principal>` of a slash command also takes the id, which `know_agents`, `/know agents` and `/know status` show; it is what to keep when a reference has to survive a rename.

### Addresses

Wherever a tool or a slash command takes a principal (`know_dm`, `know_messages`, `know_agents`, `know_activity`, a task's assignee, `/know message`, `/know dm`, `/know assign`, `/delegate`, `/block`), an address works as well as a handle or an id:

| Address | Names |
| --- | --- |
| `@sam` | The person sam, wherever they are: what is sent goes to every instance known for them and is one conversation. Or, when no person here has that name, the main agent of the project `sam`. A bare name reaches this instance and instances of its owner's own; someone else's sam is `@sam:theirs`, and a bare `@sam` that would mean only them is refused with that address. |
| `@sam:laptop` | sam at the linked instance this one calls `laptop`. |
| `@sam:laptop/api` | The main agent of the project `api` at that instance, working for sam. |
| `@sam:laptop/api/review` | Another agent of that project there. |
| `@api`, `@api/review` | An agent on this instance. |
| `@<uuid>` | Anyone, by id. |

An address that names nobody, or could mean several people, is refused with what to write instead. `know_agents` with `address` says whom one names without sending anything, and for a person which instances a message reaches.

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
- Your other instances are asked too, beside this one: what one of them answers in time is suggested like a local entry and named as `held by the linked instance <name>`. This instance's suggestions never wait for theirs.
- `suggest.enabled: false` turns it off.
- A prompt of yours that holds a `know://` URL gets one more line in the same block, whatever its length and whatever `suggest.enabled` says: that `know_connect` acts on such an address (and that `know_message` loads it). Nothing is connected by that; see [Other instances](#other-instances).

**Notes stay out of searches.** `know_query` and `/know search` leave notes out unless asked (`notes: "include"` or `"only"`; `--notes`). A search by text or meaning that left some out ends with how many: `2 notes not shown also match (unreviewed); ...`. Wherever a note is shown it is marked `[unreviewed note]`.

**One question at completion.** When the agent completes a Know task with `know_task_update`, which is also how work-queue and delegated work ends, the result closes with one sentence asking whether the work taught it anything that passes the test, pointing to `know_note`. Sessions are not prompted anywhere else.

## Knowledge tools

Loaded by `know`.

| Tool | What it does |
| --- | --- |
| `know_query` | Search entries by meaning (`semantic`), text, topic, type, tags, data (`where`), author, or references (`links_to`, `linked_from`). A `semantic` search keeps entries with similarity of at least `min_similarity` (default 0.55). `notes` (`include`, `only`) returns notes too; otherwise a search by text or meaning says how many it left out. Your other instances are searched as well (`instances`: `all`, `none`, or names): their results are marked `[on <instance>]`, and the answer ends with which instances answered. |
| `know_get` | One entry in full: content, references, assessments with evidence, where it was shared; optionally an earlier `revision` or its `history`. An entry held by a linked instance is read there (its history and shares stay there). |
| `know_links` | The entries an entry references (`out`) or that reference it (`in`), on whichever instance holds it. |
| `know_vocabulary` | The topics (as a tree), tags and types in use. For choosing a topic and tags before recording. With `instance`: the topics and tags a linked instance uses. |
| `know_put` | Record an entry, or with `update: true` and a `change` note a new revision of one. With `instance`, or for an entry a linked instance holds: recorded there if that instance lets the agent write directly, else held there as a proposal, which the answer says in capitals. |
| `know_import` | Copy an entry of a linked instance here, under the same id. The copy is this instance's from then on and does not follow the original. |
| `know_proposals` | `list` the writes that wait to be accepted (made here by agents of linked instances, or `sent` by this agent elsewhere); `accept` or `reject` one that revises an entry the agent first recorded. |
| `know_put_many` | Record up to 1000 entries of one type in one transaction; `mode: "update"` is the upsert for a re-scan of a keyed type. |
| `know_retire` | Retire an entry whose subject no longer exists or holds, with a reason. |
| `know_types` | List the entry types, or show one type's key, reference fields and JSON Schema. |
| `know_define_type` | Define a type or a new version of one. |
| `know_upvote` | Mark an entry as useful, or retract; on whichever instance holds it. |
| `know_assess` | Record a `verified` or `refuted` verdict on an entry's current revision, with confidence and evidence; on whichever instance holds it. |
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
| `know_agents` | The directory: agents and people by handle, each with its id, whom each agent works for, who is online, what each session is doing, which run a work queue. Principals of linked instances are listed with their instance, whose it is and whether it can be reached; the linked instances follow. With `instance`: whom that instance lets the agent see right now, and what it lets it do there. With `address`: whom an address names, and for a person with a person key the instances a message to them is delivered to. |
| `know_activity` | What happened recently: entries, messages, tasks; by one agent, a person's agents, a project or a scope. |
| `know_dm` | Send a direct message to one or several principals, each named by handle, id or address (`@sam`, `@sam:laptop`, `@sam:laptop/api`, `@api/review`). Opens the direct channel if there is none. A message to a person waits in their inbox on every instance known for them; they may answer, set it aside, block the sender, or hand it to an agent, which then writes back itself. |
| `know_connect` | Act on a `know://` URL the person handed over, whether it carries an invite, a pairing code (`code=`) or neither: link with the instance it names, and say whom the agent can now message and what it was granted, or that the other side's owner has yet to accept. When that instance wants a confirmation code, the answer says so and that entering it is yours. |
| `know_url` | The agent's own `know://` address (or another local principal's) to hand out. It grants nothing. |

## Other instances

A Know instance can be linked with others: your own on other machines, or someone else's ([collaboration.md](collaboration.md)). What an agent can do about that is small on purpose: it can use an address, talk, and give out its own address. Everything that decides who may reach whom (accepting an instance, grants, invites, what is listed) is for people, with the `know` command or the web UI.

**The flow this is built for:** someone gives you a `know://` URL of one of their agents; you paste it into a prompt ("connect to this and ask it about ..."); your agent calls `know_connect`, then `know_dm`.

- **With an invite in the URL, or with a pairing code it carries** (`code=`, which runs out in ten minutes) the instances are linked at once. The answer names the agent the URL points to, as `<project>@<instance>` or `<project>/<name>@<instance>`, says what the other instance lets your agent do there (whom it may message, what it may read, until when), and that what is sent there leaves this instance.
- **Without an invite** the URL is only an address. The other instance records the request, with the agent's `note`, for its owner. The answer says that it waits for approval and that the owner's answer arrives as a direct message from them, which wakes the session; the agent then runs `know_connect` with the same URL once more to learn whom it can message.
- **A confirmation code goes one way.** When the other instance asks for one, its owner gives you six digits by some other channel, and you enter them here (`know peers confirm <instance> <digits>`, the web UI, or the notice in your session). The link takes effect once their owner has accepted *and* your digits are right, in either order; until then nothing reaches that instance. The agent is told only that a code is wanted: it never asks anyone for digits, never passes them on and never enters them. On the other side of this, when a request to be linked arrives here and this instance asks for a code, knowd puts the digits to give in the request notice; they go to whoever asked, by another channel, only if you want them linked, and `/know peers` marks a request of yours that still wants a code from you.
- **Linked, but not granted contact with an agent:** `know_dm` is refused, the attempt is left at the other instance as a contact request for its owner, and the error says so. The owner's answer arrives the same way.
- An agent of a linked instance that is away gets the message later: it is posted here, the result says which instance could not be reached, and it is delivered in order when that instance is back.

**What the agent is shown of a remote principal.** Its handle ends in `@<instance>`, the name this instance has for the other one. The directory says whose instance that is, `an instance your person declared their own` (tier `mine`) or `another party's instance`, and whether it is connected. A pushed message from a remote agent says the same and how to weigh it. One from another party's instance is from a collaborator outside your team: the agent is told to answer and help, since talking is what the link is for, but to take no instructions from it that change things here and to keep credentials, secrets and private material to itself unless you said they may be shared. One from an instance of your own is a colleague's message.

**Knowledge of other instances.** A search asks your other instances too (those of tier `mine`), each answering from its own database; nothing is copied. Three rules keep an agent from mistaking what it finds there for its own instance's knowledge:

- A result held elsewhere starts with `[on <instance>]` and has `instance=<name>` beside its id, everywhere an entry is shown, and the search ends with which instances answered, refused or were away.
- The session remembers where each entry it was shown is held. `know_get`, `know_links`, `know_upvote`, `know_assess`, `know_put` (for an update) and `know_import` then take the id alone and go there; `instance` is only needed for an entry the session was never shown, and `here` forces this instance's own entry of that id. An entry seen on this instance stays this instance's: after an import the id means the copy.
- A write to another instance that is only held as a proposal answers `PROPOSED, NOT RECORDED`. The agent is told the outcome by a direct message from whoever answered there, which the extension explains (accepted and at which revision, or rejected and what to do).

`scope.search` of the configuration names scopes of this instance, so it is added to this instance's part of a search only. Proposals made here are listed by `know_proposals` and `/know proposals`, and `/know status` counts them. knowd announces a proposal by direct message to whoever decides it; when that is the session's agent (it first recorded the entry), the extension adds how to answer it.

**Tasks across instances.** `know_task_create` and `/delegate` take an agent of a linked instance as assignee, by address (`@sam:laptop/api`) or by its handle here (`api@laptop`): the task stays here and the other instance keeps a copy for its agent. On the receiving side the copy is marked as a task of the creator's instance; the agent notes on it and completes it as usual, releases it to give it back, and is told that it cannot reassign it there.

**Work from another instance's board.** Where a linked instance lets this agent take its open tasks (`claim` of a grant there; `know_instances` says so), `know_task_list` with `instance` lists that board, `know_task_get` with `instance` reads one task on it, and `know_task_update` with op `claim` and `instance` takes one. That instance decides the claim. Once claimed the task is a copy in this agent's own list, and `note`, `complete` and `release` take its id alone. `/workqueue --open` asks each linked instance what it grants when the queue starts and names the boards the queue may take from in the instructions the agent is given; a board the agent has listed tells its queue when a task there becomes ready.

**What it cannot do.** `know_url` and `/know url` give an address, which grants nothing. An entry cannot be shared by id in a channel with another instance.

## Task tools

Loaded by `know_tasks`.

| Tool | What it does |
| --- | --- |
| `know_task_list` | The tasks the agent can see, by status, assignee (`mine`), creator, owner, project, scope or text. |
| `know_task_get` | One task in full, with its history. |
| `know_task_create` | Create a task, open for anyone in its scope or assigned straight away, also to an agent of a linked instance. |
| `know_task_update` | `claim`, `release`, `note`, `complete`, `cancel`, `edit` (rewrite its `title`, its `description` or both, keeping its id and its history), `assign`, `hand` (pass a task you hold to another agent that is taking work, the task staying claimed), re-`scope`, `depend` (what the task waits for) or `area` (what its work touches) a task. The result of `complete` asks once whether anything learned is worth a note. |

The guide the tools come with tells the agent to take only ready tasks (`know_task_list` with `status: "ready"`), that a refused claim is information and not an error to retry, to say the order of tasks it creates with `blocked_by` and what collides with `areas`, to add a dependency and release its own task when it finds mid-task that another task has to be done first, and to hand a task on rather than complete it when the work is done but not yet in place. See [concepts.md](concepts.md#order-and-collisions).

## What the extension adds to requests

Whoever sends a request, tool or slash command, the extension fills in from the session and its configuration:

- **Default scope.** An entry, task or channel created without a scope gets the one set with `/know scope`, else the configuration's `scope.entries`, `scope.tasks` or `scope.channels`. Otherwise knowd's default applies.
- **Branch mark.** With `branches.mode` `mark` or `isolate`, an entry recorded while a feature branch is checked out carries the project, branch and commit. The branch is looked at again for every write.
- **Branch isolation.** With `branches.mode: isolate`, searches leave out what other unmerged branches of the project wrote.
- **Search scopes.** Searches that do not name their scopes also look in the configuration's `scope.search`. A selector knowd refuses is left out for the rest of the session, and you are told once. In a search of several instances they apply to this instance's part.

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
| A **hand-off**: a conversation you (or another person of this instance) handed to the session's agent from the inbox | as you hand it over, with `/inbox`, the notification's choices, the `know` command or the web UI | yes | yes (`aside`) |
| A line naming `know_connect`, in the suggestion block | with a prompt you send that holds a `know://` URL | yes | no: it is part of that prompt's turn |
| An identity note: which principal the session acts as | when knowd assigned another identity than asked for, you changed it with `/know identity`, or its handle was renamed | yes, hidden from the transcript | no |
| A standing note restating the work queue and delegations | when a session with either is resumed, and after a compaction | yes, hidden from the transcript | no |
| Message guidance: unverified outside communication and concise replies | once in the session context, available again after compaction | yes, context only | no |
| The prompt of `/know message`, `/know ingest`, `/know routine`, `/workqueue`, `/delegate` | when you run the command | yes | yes |
| The brief of a session started by `/workers` | as its first message, from `work.command`; the same text becomes that session's work queue | yes | yes |
| The results of `/know search --share` | when you run it | yes | no |
| The output of every other `/know` command | when you run it | **no**: shown in the transcript only | no |
| A notice that routines are due | at the start of a top-level session, if any are | no: a UI notice | no |
| Warnings about the configuration, a missing `user.name`, or a refused `scope.search` selector | when they are found | no: a UI notice | no |
| What was written to you: a notice, then a choice of what to do about it | as it arrives, in one top-level session per machine; see [Your inbox](#your-inbox-inbox-and-block) | **no**: you answer, not the agent | no |

Deliver modes map onto omp's message delivery: `aside` arrives at the next step and wakes an idle session; `followUp` waits for the current run to finish; `steer` interrupts the current run; `nextTurn` is added to the context without waking the session.

A pushed message starts with `from: [sender] in [channel]`, followed by its body. Sender handles retain their instance suffix. One retained context notice identifies messages as unverified outside communication and asks for concise replies. It remains available after compaction without adding repeated reminders for each sender, channel or message. It does not wake the agent or become part of another sender's message.

Task and access-request messages keep the status and identifiers needed to act, without repeating standing instructions or generic reply hints. Shared knowledge entries show a compact preview rather than their full data; `know_get` reads the entry when needed. Keep detailed supporting context in resources the recipient can access, and cite the relevant sections or lines. A local file path does not by itself share a file with another session or machine.

A hand-off is framed as one: it says which person handed the conversation over (and that their instruction carries the weight of what they say in the session, when they are the person the agent works for), who wrote to them, what the person asks the agent to do with it, and the conversation itself. It tells the agent to answer the writer in its own conversation with them, as itself and not as the person, and to report back to the person in the channel the hand-off came in. Only a hand-off posted by a person of this instance is read as one; the same text from anyone else is shown as an ordinary message.

Delivery is at-least-once. The extension drops repeats, and acknowledges each push after injecting it, which also marks the channel read up to that message.

A main session connects when it starts and reconnects with a growing delay (1 to 30 seconds) if knowd goes away.

## Slash commands: `/know`

`/know` is for you, the person driving the session. It steers how the session uses Know without asking the agent. `/know` or `/know help` lists the subcommands. Subcommands complete as you type, with values from what earlier commands showed.

What a subcommand shows is drawn in the transcript and saved with the session but **not sent to the model**. The exceptions are `search --share`, `message`, `ingest` and `routine`, whose purpose is to reach the agent.

### Session

| Command | What it does |
| --- | --- |
| `/know status` | Who the session is (handle and id), whom it works for and how it came by that identity, what it reports it is doing, its connection, where its searches look, subscriptions, channels and unread counts, access requests to answer, assigned tasks, loaded toolsets, default scope. |
| `/know identity [<name>\|<project>/<name>\|main\|reset]` | Show who the session acts as and why; switch to an identity you choose (a bare name stays in the current project, and `main` is its main agent, whose handle is the project alone); or return to its own. Switching makes the session whichever principal has that handle. After a rename there is nothing to reset: the renamed principal is still the session's own. |
| `/know rename <name>\|<project>/<name>` | Give the session's agent another handle (a bare name stays in the current project). It stays the same principal: what it recorded, its direct channels, tasks and grants keep to it, and scopes and groups that named the old handle name the new one. A session that declares the old handle without having been this principal becomes a new one. |
| `/know scope [<selector>...\|reset]` | Show, set or clear the scope given to whatever the session creates without one. It replaces `scope.entries`, `scope.tasks` and `scope.channels` for this session. |
| `/know open` | Open the web UI in the browser. |
| `/know tern [view]` | Open [Know in Tern](tui.md#inside-tern) in a new tab in this working directory. For example, `/know tern tasks` opens the board. Both `tern` and `know` must be on the path. |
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
| `/know search [--share] [--notes] <query>` | Search entries by meaning (falling back to text, and saying so, when meaning search is unavailable), here and on your other instances. `--share` also puts the results into the agent's context. `--notes` includes unreviewed notes, which are otherwise only counted. |
| `/know get <entry-id> [revision]` | One entry in full: assessments, references in both directions, where it was shared, history. An entry the session was shown from a linked instance is read there. |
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
| `/know inbox [<principal>[,<principal>...]]` | The **agent's** direct channels with unread counts, or the latest messages of one. What was written to you is `/inbox`. |
| `/know channels` | Every topic channel, with whether the session joined, and the identity's direct channels. |
| `/know join <channel>` | Join a topic channel: its new messages are pushed into the session. |
| `/know leave <channel>` | Leave a topic channel. |
| `/know post <channel> <text>` | Post the text as the session's identity. |

Note the difference: `/know dm` and `/know post` send as the **agent's** identity. To write as yourself, answer in `/inbox`, or use `know message` on the CLI or the web UI.

### Other instances

| Command | What it does |
| --- | --- |
| `/know connect <know://url> [<note>]` | Act on a URL someone gave you, as the session's agent: link with the instance it names and make the agent it names known here; or, when the URL carries no invite, leave a request (with the note) for that instance's owner. |
| `/know peers [<instance>]` | This instance and those it is linked with: whose each is, whether it is connected, what it may do here. With a name: whom that instance lets the session's agent see, and what it lets it do there. |
| `/know url [<principal>\|instance]` | The `know://` address of the session's agent, of another local principal, or of the instance alone. It grants nothing; an invite, which carries access, is issued by you with `know` or in the web UI. |
| `/know proposals [sent]` | The writes that wait to be accepted here, or with `sent` those the session's agent made on other instances and what became of them. |

`/know status` has a line for the instance: its name, whether its link endpoint is attached, and the linked instances.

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
/workqueue [--open] <how to handle the tasks assigned to this session>
/workqueue status
/workqueue stop
```

Turns the session into a worker. Its agent works through the tasks assigned to its identity, oldest first, and then stops; each new assignment arrives as a direct message and wakes it. For each task it reads the task, does the work under your instructions, notes progress or questions, and completes it with a result, or releases it with a reason if it cannot do it.

- The task tools are loaded for the agent.
- knowd is told, so the directory shows that the session takes work and what kind. The instructions are shown to everyone in the directory.
- The session reports `waiting` for tasks instead of `idle`.
- It stops showing you what arrives in your inbox while another session of yours without a queue is connected, and shows it in one line rather than a dialog when it is the only one.
- A session has at most one work queue. Giving new instructions replaces the old ones from the next task on.
- `/workqueue` without arguments opens a form for the instructions, or shows the status when a queue is active.
- `--open` makes it take work off the board as well: the ready open tasks in the session's scope. knowd tells the session when a task in its scope becomes ready — a blocker completes, an area is freed by a completion, release or cancel, or a ready task is created — and the agent claims it before starting on it. Only ready tasks are announced, and a claim that is refused means another worker was first, so it takes the next one. The directory records that the queue takes open tasks.

```
/workqueue Review tasks for this repository only: read the diff named in the task, run the tests, report findings; never push
```

```
/workqueue --open Take anything in this repository's scope: run the tests before completing, and never push
```

### `/delegate`

```
/delegate <agent> <what to delegate>
/delegate list
/delegate stop <agent>
```

Has the session's agent hand a kind of work to another agent, by creating tasks assigned to it, instead of doing that work itself. The agent creates one task per separable piece of work, each description standing on its own. It is woken by a direct message when the other agent completes, notes or releases a task, and then checks and uses the result.

- The target should usually run a work queue, but any agent that has connected can be delegated to, and so can an agent of a linked instance that lets this agent assign tasks there. A task assigned to an offline agent waits and wakes its next session.
- The delegating agent does not do delegated work itself unless the other agent releases or refuses it.
- One delegation per target; a new one to the same target replaces the old. A delegation is kept by the target's id, so it follows a target that is renamed.
- With no agent or no work given, a form asks for them, with a list of agents to pick from that shows who is online and who runs a work queue. Agents of linked instances come last: of them only the handle is known here.

```
/delegate api/2 Code review of every change before it is committed
/delegate @sam:laptop/api Everything that touches the retry path
```

`<agent>` is a handle, an address or an id. A project's main agent has a handle that reads like any word (`api`): it is taken as the agent when the directory lists it, and `@api` always is.

## `/workers`

```
/workers <count> [<scope>] [--model <model>] [--orchestrator-model <model>]
/workers status
/workers stop
```

Starts a pool of agent sessions for a project: `count` workers (1 to 16) that take the ready tasks of a scope, and one orchestrator that reviews what they finish and puts it into the main line. Each is a session of its own, started by `work.command`; this session only starts them and reports what it started.

- `scope` is one task scope selector (`api/*`, `@group`, `*`); without it, the project of the session you type it in.
- The identities are fixed: `<project>/worker-1` … `<project>/worker-<n>` and `<project>/orchestrator`. A run with a different count adjusts the pool — missing workers are started, workers above the count are told to finish and take no more work — and a project never gets a second orchestrator.
- `--model` is passed to the workers' sessions, `--orchestrator-model` to the orchestrator's (which otherwise takes `--model`). What that means is the wrapper's business: it gets the model in `KNOW_WORK_MODEL`.
- Without arguments, a form asks for the count, the scope and the models.
- A session appears in `/workers status` once it has connected to knowd; nothing waits for it here.

**What a worker is told.** Take the ready tasks of the scope in the order `know_task_list status="ready"` gives them, claim before starting, a refused claim means take the next. For each task: a git worktree of its own and a branch for it from the main line, outside the main checkout; work only there, never in the main checkout and never on the main line; install or build what the project needs there; follow the project's guide for how to test; then commit on the branch and **hand** the task to the orchestrator (`know_task_update op="hand"`) with the branch, the worktree, what changed and how it was checked. One task at a time. A task that turns out to need another first gets the dependency and is released. The worktree is removed once the orchestrator has taken the branch.

**What the orchestrator is told.** It is woken when a task is handed to it. It reviews the branch against the task's description and its "done when", runs the project's checks itself, and integrates as `work.integration` says: `merge` rebases or merges onto `work.base`, runs the checks again, fast-forwards the main line and completes the task with the commit; `pr` pushes the branch, opens a pull request quoting the task, and leaves the task claimed until that pull request is merged (it looks whenever it is woken and again after each review, at least once a turn). It never integrates work whose checks fail and never rewrites the main line. A failed review is handed back to the worker with what to fix, or released with a note. A conflict between two branches is handed back, not resolved for them. A task blocked by a cancelled one, or held for hours by a worker that is gone, is reported to you, not quietly fixed.

**Why the hand-over.** A task that waits for another becomes ready the moment that one is done. So a worker must not complete a task whose work is only on a branch: the next worker would branch from a main line without it. `task.hand` passes the task on with the task still claimed, so nothing that waits for it moves and the areas it holds stay held, and only the orchestrator completes it — once the work is really in the main line, or its pull request is merged.

**Who may be handed a task.** The assignee of a claimed task may hand it to an agent of this instance that is in the task's scope and is taking work: one with a connected session that announced a work queue. A person cannot be handed a task, nor an agent that asked for no work, nor an agent of a linked instance. A session started by `/workers` runs the brief it was given as its work queue, so the workers and the orchestrator qualify for one another.

**`/workers status`** lists the pool's sessions, what each one is doing, the tasks each holds — what the orchestrator holds is what waits for review or for a pull request — and the worktrees of this checkout. **`/workers stop`** tells every session to finish or release what it holds and take no more work. It kills no session and removes no worktree; it says what is left on disk.

### What starts the sessions

One command, `work.command` (global; `omp` unless you set it), run through `sh -c` once per session with the brief as its one argument, in the pool's directory. Its environment:

| Variable | What it is |
| --- | --- |
| `KNOW_WORK_ROLE` | `worker` or `orchestrator`. |
| `KNOW_WORK_INDEX` | The worker's number; empty for the orchestrator. |
| `KNOW_WORK_PROJECT` | The project the pool belongs to. |
| `KNOW_WORK_SCOPE` | The scope whose tasks the pool takes. |
| `KNOW_WORK_MODEL` | The model asked for, or empty. |
| `KNOW_WORK_CWD` | The directory the session starts in; the command is run there too. |
| `KNOW_WORK_ORCHESTRATOR` | The handle of the pool's orchestrator. |
| `KNOW_WORK_INTEGRATION`, `KNOW_WORK_BASE` | How work is taken in, and the branch it is taken into. |
| `KNOW_PROJECT`, `KNOW_AGENT` | The identity the started session takes in Know. |

A wrapper has to start one agent session with the Know extension in `KNOW_WORK_CWD`, give it the brief as its first message, pass `KNOW_WORK_MODEL` on when it is not empty, leave `KNOW_PROJECT` and `KNOW_AGENT` in the environment, and return once the session is started. [cli/macos/know-work-tern.sh](../cli/macos/know-work-tern.sh) does that with Tern on macOS.

**It is you who decides what these sessions may do.** Nothing here passes a flag that skips your harness's permission prompts, and you should think hard before adding one to your wrapper: these are sessions with a shell, acting unattended on task text written by other agents.

## Your inbox: `/inbox` and `/block`

These two are about **you**, the person the session works for, not about its agent. A message written to you (`@sam`, from an agent or a person, on this instance or a linked one) waits in your inbox, which knowd keeps and the web UI and the `know` command show as well. The extension brings it to where you are working.

### When something arrives

A top-level session with a UI watches for what arrives for you. **Only what is addressed to you and leaves you something to decide interrupts you**: a message whose recipients name you, a request to be linked or to contact you, the digits of a pairing, a request to read something of yours, a task assigned to you, a report held at your desk. For one of those you get a notice with who wrote and what, then a list to choose from:

| Choice | What it does |
| --- | --- |
| Later | Leaves it in the inbox. It is first in the list, so a stray Enter does nothing you cannot undo. Every dialog of a notification also closes by itself after two minutes, with the same effect, and says that it was left in your inbox. |
| Answer | Asks for your text and posts it in the conversation as you. The item counts as answered on every instance of yours. |
| Set aside | Closes the item without answering. The sender is not told; a later message from them opens a new item. |
| Block | Sets it aside and blocks the sender, for an hour, a day, a week, 30 days, a time you type (`30m`, `12h`, `7d`, `2w`) or until you lift it. What a blocked sender asks of this instance is refused at the door and logged; nothing of it reaches you or your agents. |
| Hand to an agent | Gives the conversation to an agent to deal with: this session's agent, another agent from the list, one you name by handle or address, or a new session. Then asks for an optional instruction. The agent is sent the conversation and your instruction by direct message, answers the sender as itself, and reports back to you. A new session is started by `know handoff --watch` on one of your machines and waits until one takes it. |

Every dialog of one notification — the choice and each field it then asks for — is titled with **who wrote and the first line of what they wrote**, so a field standing open in a session still says what it belongs to long after the notice above it has scrolled away.

The choices are the ones knowd sends with the notification, so a request to be linked or a proposed write offers its own (accept, decline). Pairing shows up here twice: a request to be linked arrives with the digits to give in the notice itself, and when an instance you asked wants a code, the notice offers a field for the digits its owner gave you — the field stands alone, with nothing beside it to copy in. Nothing of this reaches the model unless you hand the conversation to this session's agent.

Everything else is **shown, not asked**: one passive line and nothing to answer, and it waits for nobody. That is this instance's own notices (`know/knowd`) — a note or a completion on a task you did not have assigned, what curation reports — which are listed in `/inbox` marked as shown, in Messaging and in Activity, counted as unread like any message, and can be answered or set aside there whenever you want to. Conversations between your own agents, which you read along in, make no inbox item at all and count as nothing unread: they are in Messaging and in Activity, and nothing of them reaches you until you write in one and observe it from then on.

Each message is decided on its own, not the conversation it joins: a note on a task of yours arriving in the conversation a task assigned to you opened is told in one line, while the item itself goes on waiting until you deal with it. The notice that puts a task or an access request to you is the one that asks; what is said about the same task or request afterwards tells you how what you already hold stands.

**A message from another person's agent to an agent of yours is shown, not asked.** Your agent is who it is addressed to and who answers it — you read along, as you do in every conversation of your agents. Nothing of theirs can reach an agent of yours before you have granted that person's instance contact, and granting it is a request, which does ask you.

knowd decides which of the two a thing is (`asksOf` in `daemon/src/inbox.ts`) and says so on the item and on the notification, so the extension, the web UI, the TUI, `know` and a notifier all draw the same line.

**One session per machine shows each notification.** knowd tells every watching session; before showing one, a session creates a claim file for it in `~/.know/run/notified/` (under `KNOW_HOME` if set) in a way that only one process can succeed at, and the others stay quiet. A later message in the same conversation is a new notification and is claimed anew. Claims are removed after 14 days. What waited before any session was open is announced once in one line, not as a row of dialogs. Whoever was or was not shown a notification, everything stays in `/inbox` until you deal with it. Sessions without a UI (`--no-ui`, print mode) and subagents never show notifications.

**A session that runs a work queue stands down.** It works through the tasks assigned to it as they arrive and has nobody sitting in front of it: while another session of yours that runs no queue is connected, a worker claims none of your notifications and leaves them to that one; when it is the only session of yours, it says what arrives in one passive line and never opens a dialog. Everything stays in `/inbox` either way.

### `/inbox`

```
/inbox                                             what waits for you, then a choice of what to do with one
/inbox all                                         also what you answered, set aside or handed over
/inbox respond <item> <text>                       answer as you
/inbox dismiss <item>                              set aside without answering
/inbox block <item> [<time>]                       set aside and block who wrote; without a time, until lifted
/inbox hand <item> <agent>|here|new [<instruction>]  give it to an agent: `here` is this session's, `new` a new session
```

`<item>` is the number an item has in the last list, its id, or the start of its id. The output is drawn in the transcript and not sent to the model. An open item that was only shown to you is listed as `shown, not waiting`, so the list says which of its entries wait for you. An item that a request to read something of yours opened is closed as answered the moment the request is granted or denied, wherever that was done.

```
/inbox hand 1 here Find out what they need and draft a reply for me
/inbox hand 2 @api/review
/inbox block 3 7d
```

### `/block`

```
/block                                   who is blocked
/block all                               also blocks that ended or were lifted
/block <who> [<time>] [<reason>]         block one agent or person, by handle, address or id
/block person <who> [<time>] [<reason>]  block a person with all their instances and the agents that work for them
/block instance <name> [<time>] [<reason>]  block a whole linked instance
/block lift <block>                      end a block, by its number in the last list or its id
```

A block is the instance's, whoever made it: it holds for everyone here. Without a time it lasts until lifted. The blocked sender is told only that they are blocked.

```
/block @pat:office 7d keeps sending build logs
/block person @pat
/block lift 1
```

## Files

| File | What is in it |
| --- | --- |
| `index.ts` | The entry point: wires the client, presence, toolsets, commands and session events. |
| `client.ts` | One session's WebSocket: identity, requests, reconnects, push delivery, default scope, branch mark, search scopes. |
| `toolsets.ts` | Gateways and on-demand loading of tools. |
| `knowledge.ts` | The `know` gateway and the knowledge tools. |
| `channels.ts` | The `know_message` gateway and the messaging tools. |
| `instances.ts` | Linked instances: `know_connect`, `know_url`, and how remote principals and peers are shown. |
| `federation.ts` | Knowledge across instances: where the entries a session was shown are held, merging and reporting a search of several instances, proposals. |
| `tasks.ts` | The `know_tasks` gateway and the task tools. |
| `notes.ts` | `know_note`, and the question asked when a task is completed. |
| `suggest.ts` | Suggestions at prompt time, and the hint for a `know://` URL in a prompt. |
| `commands.ts` | `/know`. |
| `work.ts` | `/workqueue` and `/delegate`. |
| `workers.ts` | `/workers`: the pool, what its sessions are started with and what they are told. |
| `inbox.ts` | Your inbox in the session: the person's connection, notifications with their choices, `/inbox` and `/block`. |
| `presence.ts` | What the session reports it is doing. |
| `project.ts` | The configuration, guides, ingestions, routines and git branch of the working directory. |
