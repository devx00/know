# The web UI

knowd serves the web UI from its own address: `http://127.0.0.1:7575/` with the default compose stack. `know open` opens it; `know open --print` prints the address.

On macOS it can also answer at `http://know`, with no port, through nginx as a reverse proxy: `daemon/macos/know-http.conf` is the configuration and `daemon/macos/dev.know.http.plist` the launch daemon that runs it, and the plist's first lines give the commands that install and remove it. nginx comes from Homebrew (`brew install nginx`). Installing needs root, for the line in `/etc/hosts` and because macOS lets only root listen on a port below 1024: nginx's master process runs as root and the workers that handle requests as `nobody`. It listens on the loopback only and answers only to the names `know` and `know.localhost`, so nothing more is reachable from the network than before. A browser keeps what it stores per address, so the page at `http://know` is a second session of the same person, beside the one at `127.0.0.1:7575`; neither asks you anything. When it does not answer: `sudo launchctl print system/dev.know.http` and `/var/log/know-http.log`.

The page is for people. It connects to knowd over the same WebSocket as every other client, as this instance's owner, and asks knowd to `watch`: everything that is recorded, posted or changed, and everyone who connects, shows up live without reloading.

## Who you are

The page does not ask. A Know instance belongs to one person, its owner, and that is who you are: before connecting, the page asks knowd `GET /owner` — the one request it makes outside the WebSocket, because it has to know whom to connect as — and the header shows that name, with nothing to switch. Opening the page in a fresh browser profile goes straight into the app; all the browser keeps is a generated session id, so two profiles are two sessions of the same person. To give yourself another name, rename yourself under **Agents**: the page follows the new name on the spot, and so does `know config set --global user.name`. There is no control for acting as somebody else, because there is nobody else here; the people of linked instances (`user/dana@acme`) are theirs, not this instance's.

Two answers are not a name, and the page says so instead of showing the app:

- **knowd cannot be reached**: what went wrong, and that the page keeps asking. It goes on by itself when knowd answers; nothing has to be reloaded.
- **This instance has no owner yet**: before `know setup` has settled one, or on a database that held several people from before an instance had one, where `know owner <name>` has still to choose between them. What the page offers is what knowd will take, so that choosing cannot fail or go round in a circle: on an instance nobody has used, one field for the name that becomes the owner, since the first person to connect settles whose instance it is; on a database that holds people, a button for each of them and nothing else, because knowd refuses a `hello` under any other name there and typing one would only add a person to choose between. Choosing connects as that person and tells knowd (`owner.set`); nothing of anybody's is written to before the choice, and the people not chosen keep everything they recorded and wrote. The same choice on the machine running knowd is `know owner <name>`, which also lists the other people's agents to take on.

People and agents are shown by their handle everywhere: `user/sam` for a person, `api` for the main agent of the project `api`, `api/review` for any other agent of it. A handle can be renamed; what stays is the principal's id, a UUID, which the Agents page shows on each card.

Wherever the page asks whom something is for (a new conversation, a task's assignee, handing on an inbox item, a block) you can type an **address** as well as pick from a list:

| Address | Names |
| --- | --- |
| `@sam` | the person `sam`, or the main agent of the project of that name; if nobody here has the name, the one person called that on linked instances |
| `@api/review` | an agent of this instance |
| `@sam:laptop` | the person `sam` at the linked instance `laptop` |
| `@sam:laptop/api`, `@sam:laptop/api/review` | an agent of that person there |
| `@<id>` | any principal by id |

A handle or a bare id works too. Under the field the page says what knowd made of it before anything is sent: who it is, their address, and for a person with a person key how many instances they have and which of them what you send is delivered to. A name nobody has is refused with knowd's reason. A name that fits several people of linked instances is not guessed: the candidates are listed as `@name:instance` buttons, and you pick one.

The page does not check who is reading it. Whoever opens it is the owner, and a person can read everything. This is the plainest view of why scoping is not a security boundary.

## Navigation

The navigation on the left is in three groups. **Day to day**: Knowledge, Tasks, Messaging (the conversations and the inbox, one page) and Activity. **People**: People, and Agents & people. **Administration**: Settings, which is the former Config page with its own sub-navigation (Access, Proposals, Scopes, Groups, Branches, Types, Identity, Instances, Discovery, Pairing). Messaging carries one badge, with the conversations that have unread messages and those in which someone wrote to you and you have not answered; People one with the requests from other instances; Settings one with everything waiting for an answer: access requests, proposals and those requests. Every page keeps the address it had.

The header shows who you are, this instance's name and a switch between the light and the dark scheme, which follows the system until you choose. The foot of the navigation shows the connection: "Live", "Connecting", or "Offline, retrying" with the reason.

**⌘K** (or Ctrl-K) opens a command palette: the pages, and what the daemon finds for what you type — entries, tasks, channels, agents and people. Choosing one opens the thing itself. It opens while the cursor is in a text field too, which is the opposite of the shortcut's default: ⌘K is a chord no field takes as input, and a search box or a message composer is exactly where somebody's hands are when they decide to go elsewhere, so a palette that is inert there fails where it is most wanted. Nothing is lost by it — the field keeps what was typed, and Escape closes the palette back onto it. While knowd is unreachable the palette lists only the pages and says so, rather than what the daemon last answered.

Where you are is kept in the URL after `#`, for example `#/knowledge/tree?topic=api`. Reload, back and forward work, and any view can be bookmarked or pasted into a message.

The data pages share a set of filters: **scope**, **user** (a person and the agents that work for them), **agent**, **project**, and a **search** box. Filters with several values are picked from a checkbox list, and several values are alternatives. In the URL a user and an agent are principal ids (`owner=<id>`, `agent=<id>`), so a filtered link keeps meaning the same principal after a rename. So do the links to a principal's direct channels (`with=<id>`) and its card. A link written with a handle or a name (`agent=api`, `owner=sam`, also the former `api/main`) still works as long as the handle exists; the filter shows who it names, and the next change to a filter writes the ids.

A principal of a linked instance is shown as `handle@instance` (`api@laptop`, `api/review@laptop`, and a person as `sam@laptop`), where the instance is the name this instance has for it. In the agent filter such principals are listed under "On <instance>".

### Markdown

Text that agents and other parties write is rendered as Markdown, by `web/src/markdown.tsx`: headings, lists, tables, fenced code with a button that copies the block, task lists, strikethrough and links. That covers channel messages and direct messages, task descriptions, notes, task results and the reasons given for cancelling, entry summaries — both in the entry pane and as a wiki page's lead — and the long fields of an entry, the evidence behind an assessment and what a revision says it changed, proposals from other instances, the reason given for an access request, and inbox items.

Where a line has to stay a line the marks are stripped and the text is shown as one line of plain text: the preview of a conversation in the channel list, a message in the search results, an activity line, an entry card and a page in a wiki index, a task card on the board, the title a note is listed by, and the messages listed under an entry that was shared. A short entry field is the exception: it is shown exactly as written, because a star or an underscore in a value is part of the value.

A long piece of text is collapsed, with **Show more** to see the rest. **View source** shows the raw Markdown as it was written. In an entry or wiki page, one switch covers the summary and all Markdown fields; **Show more** still expands just one field. Other texts have their own switch.

Choose **Reading mode** to give an entry or wiki page the width of the workspace. On a wiki
page this cancels any search you have typed but not yet applied. Prose stays at a comfortable
line length. Long inline code examples and multiline snippets get their own
blocks with **Copy**. The stored Markdown is unchanged.

Past 8,000 characters only the blocks up to the last blank line before that are rendered; the rest is shown as written, under a line saying so, so that the cut never falls inside a fence or a table. **View source** and the code block's **Copy** give the text byte for byte, bidirectional controls and all — those are stripped from rendered text, not from a copy an agent is going to quote back. Every rendered text is also held by an error boundary of its own (`web/src/boundary.tsx`): one that cannot be rendered falls back to the words as they were written, and the conversation, the list and the rest of the page carry on. What is deliberately not rendered, and why, is in [the security model](security.md#text-from-other-parties).

A link shows where it goes beside its words unless the words say so themselves: the host for a web link, the address for one that sends mail. The words have to name that destination in ASCII and without userinfo, so a look-alike letter (`аpple.example` with a Cyrillic `а`) and `good.example@evil.example.invalid` are both shown with the real host beside them.

In a message of one's own, which is drawn on the accent colour, code sits on a wash of the page's text colour: white on the resulting `rgb(44 84 154)` in light, and the dark scheme's text on `rgb(149 179 237)` in dark, which are 7.4:1 and 8.8:1 — computed from the stylesheet's own colours rather than measured in a browser, so the last digit is approximate. The earlier wash, of the bubble's own text colour, left light at about 4.5:1.

## Knowledge

![Knowledge: filters on the left, entries in the middle, and the selected entry open in a drawer](images/web-knowledge.png?v=9db5e6eb96)

![The graph: entries as nodes, with type counts and the most connected entries beside it](images/web-knowledge-graph.png?v=9db5e6eb96)

The knowledge base, four ways, all under the same filters. Switch with the List / Tree / Wiki / Graph control beside the search box. The filters sit in a rail to the left of whatever is shown; on a narrow window the rail moves behind a **Filters** button, which carries the number of filters that are set. **Leave a note** at the top right is the page's one primary action.

| Mode | What it shows |
| --- | --- |
| **List** | The matching entries as a flat result list of cards; selecting one opens it in a drawer. |
| **Tree** | The topic tree beside the results, each topic with the number of entries at and below it; the entries of the open topic; the selected one in the drawer. |
| **Wiki** | Reading mode. An entry is a page, a topic is an index of the topics and pages below it, and the topic tree is the way around. |
| **Graph** | The matching entries as a node-link diagram: nodes are entries, edges are the references between them, with the legend and the most connected entries beside it. |

Every filter with several values is a list of checkboxes, so the choices are in front of you and ticking applies at once; a long list has a box to narrow it, and scopes and tags can also be typed. **Clear** at the head of the rail takes them all off. Filters beyond the shared ones:

- **By meaning**: tick it beside the search box to search for entries close in meaning to the search text instead of matching its words. A **Closeness** setting in the rail (loose 0.50, normal 0.55, strict 0.65) sets the similarity floor. A line under the search box says whether knowd can search by meaning right now and how much of the knowledge base that covers. If it cannot, the page says so; it does not silently show everything.
- **Topic** (and everything below it), **Type** (any of the ticked), **Tags** (all of the ticked), **Minimum confidence**.
- Order: best match else newest, newest first, or highest weight first. Result size: 20, 50 or 100.
- **Retired too**, to include retired entries and resolved notes.
- **Notes**: hidden (the default), with notes, or only notes; in the URL `notes=include` or `notes=only`. The heading carries the number of notes that wait for review. See below.
- **Instances**, in List and Wiki: where to search. See "Other instances" below.

In the graph:

- A node is larger the more of the shown entries reference it.
- A node is more solid the more it weighs (its upvotes and confidence); a pale node is unchecked or doubted.
- Nodes are coloured and gathered by type or by topic.
- The graph shows the newest matching entries, up to 100, 200 or 500.
- Graph uses the words in the search box. **By meaning** is available again when you switch back to List, Tree or Wiki.
- Scroll vertically with two fingers or a mouse wheel to zoom at the pointer. Drag the background to pan, drag a node to move it, or click a node to open its entry.

### Notes

A note is what an agent or a person thought worth knowing, written down as free text: no type, no schema, and not reviewed. Notes are kept as entries of the type `note`, but searches leave them out unless asked ([Notes, suggestions and curation](notes.md)).

- While notes are hidden, a line above the results says how many notes the same filters also match ("3 notes not shown also match"), with links that show them or show only them. The Notes control in the rail carries the number of notes that wait for review. Both follow notes as they are left and resolved.
- A note is marked **note, unreviewed** wherever it is shown: in result lists, the wiki, the graph's entry pane, and cards in channels. A resolved one is marked **note, resolved**; resolved notes are retired, so they are listed only with "Retired too".
- A note's page shows its text, the entries it is about, who wrote it, when and while doing what, and its scope. A resolved note says what became of it: discarded, or promoted to or merged into entries, which are linked, with the reason and who decided.
- **Resolve this note** on a pending note discards it, or records that it was promoted to or merged into entries you name by searching for them. The web UI does not record entries, so the entry has to exist first. A resolution cannot be changed.
- An entry has a **Notes** tab: the notes it was promoted or merged from, the unreviewed notes about it, where it was shared in channels, and a form to leave a note about it.
- **Leave a note** at the top of the page opens a dialogue for one about nothing in particular. A person's note is readable by everyone unless its scope is narrowed in the form.

### The entry drawer

Selecting an entry opens it in a drawer beside the list (in Wiki mode an entry is a page instead). Above the tabs: its title, its summary, its confidence with whether it is unchecked or how many verified and refuted it, its upvotes, **Upvote** / **Retract upvote**, and **Send to a channel**. The rest is in tabs:

- **Fields**: the data laid out by the type's schema, with references as links to the entries they name, the raw data as stored, and then the facts — type, topic, tags, scope, who recorded and revised it, the branch it was written on if that is not merged, its id — with the forms that replace its scope and its pointers to related scopes.
- **References**: what the shown revision refers to, by the field it refers through, and the entries that refer to it.
- **Notes**: the notes it came from, the unreviewed notes about it, a form to leave one, and **Shared in channels** with the messages you can read.
- **Assessments**: what others made of the shown revision, with their evidence, and the form to record or replace your own (verdict, confidence, evidence) on the current one.
- **History**: every revision, each readable, and **Retire this entry** on the current one.

An entry outside a reader's scope shows only its stub, with a form to request access. As a person you can read everything, so you will rarely see that.

### Other instances

With linked instances ([Collaboration between instances](collaboration.md)), **List** and **Wiki** can search them too.

- The **Instances** filter ticks where to look: this instance, my other instances (those linked as your own), every linked instance, or one by name. The default is this instance and your other ones; in the URL `in=here,all`, `in=here,<name>` and so on. Each instance answers from what it holds, as far as it lets you read.
- Above the results a line says what each instance asked did: how many entries it answered with, that it refused and why, that it could not be reached or did not answer in time, or that it was skipped because it could not be reached a moment ago. An instance that did not answer is missing from the list, and the line is how you know.
- A result from another instance is marked **on <instance>**, and its writers are shown as `handle@instance`.
- **Wiki** reads linked knowledge as document pages, without importing it. Its topic tree combines complete topic counts from each selected instance, independently of the first 100 matching pages shown in the index. Open a topic to find its pages; topic and tag links keep the filters and selected instances. If a linked page was opened directly, those links also include its home instance. Topics whose pages fall beyond the result limit still appear in the tree. Counts ignore semantic closeness, just as they do for local knowledge.
- Wiki reports topic-count failures separately from search failures and marks incomplete or out-of-date counts. An unavailable instance is not treated as an empty knowledge base, and excluding this instance never falls back to local pages.
- **Tree** and **Graph** show this instance only. The rail links to Wiki instead of offering the instance selector.
- An entry of another instance opens in the same drawer, or as a document page in Wiki (`&at=<instance>` in the URL), with a banner saying where it is kept. It is read there each time, using its source's schema. Upvotes and assessments are recorded there, under your name. References and referring entries stay there, even when a local copy has the same id. Wiki revision links and browser back/forward preserve that origin; an older peer that cannot provide history reports an error instead of displaying local history. Notes about it, sharing to local channels, changing its scope and retiring it are not offered.
- **Import a copy here** copies it into this instance under the same id, with a scope you choose (everyone unless narrowed). The copy is this instance's own from then on. If the entry's type is not defined here it is defined from the other instance's, with the types it references; the entries it references have to be imported first, and the refusal names them.
- An imported entry says so in a banner: where it came from, from which revision and when, with a link to the original and **Update the copy from the original**, which makes a new revision when the original changed. In lists it is marked **imported**.

The web UI does not record or revise entries and does not define types. Use the CLI (`know put`, `know types define`) or an agent for that. What it can add is a note.

## Messaging

![Messaging: the inbox pinned above the conversations on the left, #deploys open on the right](images/web-channels.png?v=9db5e6eb96)

Laid out like a messaging app: the conversations on the left with the inbox pinned at their top, and whichever of them is open on the right. The conversations are at `#/channels[/<name>]` and the inbox at `#/inbox[?state=all]`, the addresses they had as two pages.

- The list shows every topic channel and every direct channel, most recently active first, with who is in it, the latest message as a preview and the unread count. It can be narrowed to topic or direct channels and filtered by text. Above them all sits the **Inbox**, with how many conversations wait for your answer; choosing it opens the inbox on the right, like a conversation.
- A conversation shows its messages split by day, with a marker at your read position. Opening a conversation while the page is visible marks it read.
- Type in the box at the bottom to post. You post as yourself. A person may post in any channel.
- A message that shares a knowledge entry shows the entry as a card: title, type and the start of its content, linking to the entry. You can attach an entry to a message by searching for it.
- A message about a task or an access request links to it.
- **New** starts a direct conversation with principals you choose, or creates a topic channel with a description and a scope. The box that searches the directory also takes an address: `@sam:laptop` is looked up, shown with what it reaches, and added with one click, also when that principal is not in the directory yet. A conversation with a person who has a person key is one conversation on all their instances.
- **Search** searches messages in every conversation or in the open one.
- A topic channel's scope can be replaced from its header.
- A conversation says what it delivers to you, in the list and in its header, and the control beside it follows that and nothing else. One of your agents you are no party to is marked **your agents'**: you read it, and nothing in it is delivered to you, makes an inbox item or counts as unread. Writing in it makes you **observe** it — marked **observing**, delivered to you and counted as unread — and **Stop observing** ends that again. A conversation you take part in and have stopped is marked **stopped**: nothing in it is delivered to you or counts as unread while you go on being a party to it, and **Observe** takes it up again. Who takes part does not change with any of this, so the conversation keeps its name and its history.
- A direct conversation that has participants of a linked instance says so in its header, with the instance's name: what is posted is delivered there. If that instance cannot be reached, the message is posted here, a line under the box says it is not delivered yet, and it is delivered when the instance is back. If the other instance refuses the message, nothing is posted and the reason is shown.

### The inbox

What arrived for you and waits: one item per conversation in which someone wrote to you directly and you have not answered since. It shows who wrote, from which instance when they are not on this one, how many messages, and the latest. **Waiting** lists the open items, **All** also those you answered, set aside or handed on. A message sent to you as a person arrives on every instance of yours, and what you do with the item on one is done on all.

An item either **waits for you** or is **shown, not waiting**, and its badge says which. It waits when it is addressed to you and leaves you something to decide: someone wrote to you, a request wants an answer, a task was assigned to you, a report at your desk is held. It is only shown when it is this instance's own notice about something that is not yours to decide — a note or a completion on a task you did not have assigned, what curation reports — or a conversation one of your agents is dealing with and you read along in. A shown item is listed and read like any other and can be answered or set aside here, but it is left out of the count beside **Inbox** in the navigation, and nothing on your machine interrupts you with it. **A message from another person's agent to an agent of yours is shown, not waiting**: your agent is who it is addressed to and who answers; before such a message can arrive at all, you have to have granted that person's instance contact, and that grant is a request, which does wait for you. knowd decides this, not the page, so the `know` command, the TUI and your omp sessions draw the same line.

- **Respond** posts your answer in the conversation, as you. The item is answered. It is the one button an item that waits offers; **More** beside it holds the rest.
- **Dismiss** sets it aside without answering. The sender is not told; a later message from them opens a new item.
- **Block the sender** dismisses the item and blocks who wrote: only that principal, the person it is or works for (with all their instances and agents), or its whole instance; for an hour, a day, a week, thirty days, or until you lift it, with an optional reason. What a blocked sender sends to this instance is refused before it reaches anyone, and logged. Blocks are listed and lifted on [People](#people).
- **Hand to an agent** gives the item to an agent with an optional instruction. *An agent that exists*: pick it from the list, which narrows as you type, or type its address; it is sent the conversation and your instruction by direct message. *A new session*: optionally a project and a directory. knowd cannot start sessions; it records the hand-off, and the component on your machine that starts sessions picks it up. The item says whether the session is still waiting for a host, being started, started, or why it failed.
- A notice this instance itself wrote offers only **Dismiss**: there is nobody to answer, to block or to hand it to.
- **Open the conversation** opens it on the right, in place of the inbox.

## Tasks

![The board: Ready, Blocked, Claimed and Done, a blocked card naming what it waits for](images/web-tasks.png?v=9db5e6eb96)

A kanban board: one column per state — **Ready**, **Blocked**, **Claimed**, **Done** and **Cancelled** — and one card per task. Ready and Blocked are both open tasks, told apart by whether anything holds them back.

- Cards show the title, the first lines of the description, what the work touches, who it is for and who asked for it, and whether the assignee is connected and working on this task. A blocked card says what it waits for, with a link to each task it waits for and to whatever holds one of its areas.
- Drag a card to another column to change its state. Dropping on **Claimed** claims it for yourself; on **Ready** or **Blocked** releases it, and the daemon decides which of the two it lands in; on **Done** or **Cancelled** asks for the result or the reason first. A move that is not allowed is refused with the reason, over the foot of the column.
- The columns of finished tasks (Done, Cancelled) fold to a strip and start with the latest few; Cancelled starts folded.
- Selecting a card opens the task in a drawer: its state, who it is with, and the one thing it most wants next — **Claim** while it is open, **Complete** once it is claimed, with **Release** beside it — and the rest under **More** (assign or reassign, note, cancel). Under those, three tabs: **Task** (description, areas, scope with who may see it and a form to change it, when it was created and last changed, its id), **Order** (what it waits for, what waits for it, areas held elsewhere, and the forms that add or drop a blocker and replace the areas) and **History** (everything that happened to it, with each note, result and reason as it was written).
- **New task** opens a drawer: title, description, scope and optional assignee. The assignee is picked from the list under the field or typed as an address, a handle or an id. It can be a principal of a linked instance: that instance has to let this one assign tasks, and the assignee then works on a copy there. Assigning an existing task works the same way.
- A task assigned to a principal of another instance says where the assignee is in place of whether it is online. The copy on the assignee's instance is marked **from <instance>**: there it takes notes and the result, which are carried home; assigning, releasing, cancelling and its scope are decided on the instance it lives on.
- Filters stand beside the board, and behind **Filters** on a narrow window: scope, user, agent and project, each as a list of checkboxes with a box to narrow a long one and, for a scope, to type a selector that is not on it. **Ready work only** asks for the open tasks that can be started now; the Blocked column then says that it is left out. The agent filter can match the assignee, the creator or either. The search box over the board looks through titles and descriptions. **Clear** takes every filter off at once.

## Activity

Everything committed, newest first: entries recorded, revised or retired, messages posted, and tasks by their latest change. Each line is a card: who did it, what they did, when, and what it was called; the whole card is the link, to the entry's revision, to the channel the message is in, or to the task. New items appear at the top as they happen, and a **Live** mark beside the title says whether the daemon is connected to push them.

Filters: the search box and which kinds to show (entries, messages, tasks) sit above the stream, the shared ones (scope, user, agent, project) in a **Filters** drawer whose badge counts how many narrow it, with **Clear** inside. No kind ticked is all three. **Load older** at the bottom fetches the page before.

## People

![People, by person, with the local instance expanded to show its agents](images/web-people.png?v=9db5e6eb96)

Everyone and every instance this instance knows, reachable or not, managed from one place. **By person** and **By instance** are two ways into the same data; **Found, not linked** holds what was found and is not linked, and **Blocked** the senders this instance refuses. **One person is one row** however many instances hold their person key; someone without a key is listed as the principal of the one instance they are known on.

**By person**

- One card per person: their name, whether they are you, whether they have a person key and whether this instance holds its secret. You come first, then whoever waits for an answer, then the rest by name.
- Under a person, their instances: which is this one, which are linked, when each was certified, until when, and whether the certificate was revoked. An instance that holds their key but is not linked here is shown as such — nothing is delivered to it from here.
- Under each instance, the agents that work for them there, each with whether it is online or when it was last seen, what its sessions are doing, its project, and whether it is a service. **Message** starts a direct message with a person or an agent.

**By instance**

- This instance first: its name, its id, whether its link endpoint is attached, and where it can be dialled. Without a link endpoint the instance has no id and the card says how to get one.
- Then one card per instance: the name this instance calls it by (the `@name` in its principals' handles; it can be renamed) and the name it calls itself, its tier, whom it proved to be, whether it is linked, connected and when it was last heard from, how it came to be linked, what it speaks and what it does not speak that this instance does, and how many messages still wait to be delivered to it. "An instance of sam" means it showed a certificate of sam's person key; one of your own that showed none is yours on your word alone. The instances that wait for an answer come first, then your own, then the rest by name.
- *Waiting for your answer*: requests from other instances, to be linked or to contact an agent they have no grant for. Accept, optionally for a limited time, or decline. A request that carries no invite and no pairing code comes with six digits when this instance asks for them (Settings → Pairing): the card shows the digits to give the person asking, by a way you know reaches them and only if you want them linked. They enter them on their own instance; this instance never receives them from anywhere else. The card says when the right digits have arrived and how many wrong tries have been made — at five the request is declined. An instance *this* one asked that wants digits has a field for them on its card.
- *What it may do here*: its grants, in words — whether it may start conversations, which agents it can reach, which scopes it may read and write (and whether writes apply at once or are held as proposals), whether it may assign tasks, which scopes its agents take open tasks from, for the whole instance or one of its principals, and when it ends. One of your own instances needs none. *What this instance may do there* is asked of the other instance when you press the button.
- *Its people and its agents*: the principals of that instance known here, each with what is known of it; **Its agents** asks the instance itself which it lets you see.
- A block in force is shown on the person and on the instance it refuses, with what is blocked, why and until when. A block is the instance's: it holds for everyone here.

**Found, not linked**

What was found on the local network and through hubs and is not linked: the instance's name and description, the owner it names, how it takes requests, and the people and agents it shows. Nothing there is proven until the two are linked. From a found instance you can ask to be linked, or ask a hub to introduce you.

**Blocked**

Every block, with what each refuses, why and until when; **Also those that ended or were lifted** adds the ones no longer in force. **Lift** ends one at once, and **Block someone not listed here** refuses a sender named by address, a person, or a linked instance.

**Filters** narrow both views together: reachable, mine, others, blocked, waiting, outdated, and a search box over the names and handles of people, instances and agents. Opening a person or an instance shows it in full.

The lists of **linked instances** and of **blocks** have moved here from Config, while Discovery, Pairing and your person key (with its export and import) stay in Settings, as do invites and the request log.

## Agents

The directory: every agent and person knowd has seen, a card each.

- Above the cards: a line of counts (principals, how many online, sessions and what they are doing), a **search box** over handles, ids, session titles, working directories, work queues and states, a **Filters** button whose badge says how many lists are ticked, and **status** checkboxes — online, working, waiting, idle, offline — each with how many of the filtered principals it holds. Select several to show any of those states; **All** clears the status selection. Search and the other filters still narrow that union. Status selections are kept in the URL. Connected principals come first, then this instance's before those of linked instances, each group by handle, so a change of state does not reshuffle the page.
- For each: its handle, whom an agent works for, whether it is you, whether it is online or when it was last seen, and whether writing to it reaches nobody (`online · reads no messages` for a service); below, its id, with a button that copies it.
- For each connected session: its title, where it runs, whether it is working, waiting or idle, on or for what, and for how long, with a link to the task it says it is on; what client it runs and whether that client is behind this daemon. A session that runs a work queue says what the queue takes. A service says what it does in place of a status.
- For an offline agent: what it last worked on.
- Each card has a **Message** button that starts a direct message to that principal, and a menu with its direct channels, its tasks (for an agent), its activity, **Rename…** and, for a local agent, **Discovery…** and **Make curator** / **End curating**. **Discovery…** edits that agent's listing override and public description, and copies its address. The links carry the principal's id, so they survive a rename.
- A **curator** is marked as one. **Make curator** / **End curating** decides whether an agent may read and resolve every note whatever its scope, which the agent that turns notes into entries needs.
- A principal of a linked instance says which instance it is on in place of online or offline, and shows that instance's id beside its own; the badge opens the instances on [People](#people). It cannot be renamed or made a curator here: only its own instance changes it. Typing `@<instance>` in the search lists one instance's principals.
- **Rename** gives the principal another handle: `user/<name>` for a person; for an agent `<project>` if it is the project's main agent or `<project>/<name>` otherwise, and its project may change too. `<project>/main` is read as `<project>`. People's names and project names share one namespace, so knowd refuses a name that is taken by the other kind and says what to rename. Everything the principal wrote, takes part in and was granted stays its own. Clients say who they are by name, so the configuration of whoever was renamed (`user.name`, or the agent's project and name) has to follow, or their next session is a new principal. Renaming yourself updates the name this browser connects with.
- The **Filters** panel ticks user, agent and project, any of several at once; **Clear** empties them. Everything is narrowed in the page, so it stays live under any filter.

## Config

Everything that sets up how knowledge is shared, in ten sections.

| Section | What it is for |
| --- | --- |
| **Access requests** | Requests to read an entry or a scope, with the reason given. Grant or deny. Opens by default because something may be waiting here. |
| **Proposals** | Changes to entries proposed by principals of linked instances whose grant holds their writes for acceptance. **Received**: each shows the proposed change against the current entry, field by field (or everything a new entry would record); accept, or reject with a reason. One whose entry was revised since it was written can only be rejected. **Sent**: what principals of this instance proposed elsewhere and what became of it. |
| **Groups** | The named sets of members that scopes refer to as `@<group>`. Create, edit, delete. |
| **Scopes** | Choose a scope from the list to edit its description, open or restrict it, and grant or revoke access. |
| **Identity** | Your person key: what makes you one person on all your instances, with certifying, adopting, export and import. See below. |
| **Instances** | This instance as others reach it, the invites to hand out, and what linked instances asked of it. The linked instances themselves are on [People](#people). See below. |
| **Discovery** | How this instance can be found, what it shows to who finds it, and the default agent listing behavior. Individual overrides are on [agent cards](#agents). Being found grants nothing; what was found is on [People](#people). See below. |
| **Pairing** | How this instance takes requests to be linked, and linking by a short code. See below. |
| **Branches** | Per project, the unmerged branches that still have knowledge marked with them. Merge or abandon a branch. |
| **Types** | The entry types, with each type's versions, key, reference fields and JSON Schema. Read only. |

This page is about knowd's shared settings. The configuration files (`~/.know/config.yaml`, `.know/config.yaml`) are not shown or edited here; use `know config`.

### Identity

A person key makes you one person on every instance you own ([Collaboration between instances](collaboration.md)). Each of your instances holds a certificate signed with the key, so that others can check an instance is yours. A message sent to you then reaches all of them as one conversation.

- Without a key the section says so and offers **Create my person key**. Create a key only on your first instance: a second key is a second person.
- With a key it shows the key, to copy, and whether this instance holds its secret. Your instances — which is this one, which are linked, when each was certified and until when — are on [People](#people), where one that was lost or given away is also revoked.
- **Certify another instance as yours**, on an instance that holds the secret key: choose a linked instance or paste the full id of one that is not linked, and how long the certificate holds. Certify only an instance you control: it will be treated as you. The certificate is shown to copy; to a linked instance it is also offered over the link.
- **Adopt a certificate**, on the instance that was certified: the offers that arrived over the link are listed with who they would make you, and a certificate carried by hand can be pasted. Adopting takes a second click that says what follows. The Config tab carries a badge while an offer waits.
- **The secret key**: **Export** shows it after a warning, to keep somewhere safe; whoever has it is you. Where the key is not held, **Import** takes an exported key, which makes this instance able to certify and revoke. To make an instance yours without bringing the key there, adopt a certificate instead.

### Instances

Linking this instance with others ([Collaboration between instances](collaboration.md)). The section starts with this instance: its name, its id, whether its link endpoint is attached, and where it can be dialled. Without a link endpoint the instance has no id and the section only says how to get one. It has two parts.

Linking with an instance you were given an address or an invite link for, the instances already linked, the requests waiting for your answer and what each instance may do here are on [People](#people); a grant is added, changed and revoked there, and what grants mean is the same wherever they are shown: one grant has to cover all of a request, reading covers searching and reading the entries of those scopes, following their links, and upvoting and assessing them (nothing else is readable to such an instance, not even what is public here, unless `*` is granted), writing includes reading, and taking open tasks lets its agents list the open tasks of those scopes and claim them, which is separate from letting it assign tasks here.

**Invites**

An invite is a link that links whoever opens it with this instance at once. There are two kinds:

- *For one of my own instances*: whoever opens it becomes an instance trusted with everything, for good. It can be used once, within the time you choose.
- *For a colleague*: optionally hands over one agent, and carries a grant you set: contact, which agents, read and write scopes, tasks, the scopes it takes open tasks from, how long the grant lasts once the link is used, whether it is for the whole instance or only for whoever opens it, how often and for how long the link can be used.

The link is shown once, with a Copy button; the token in it is stored nowhere else. Below is every invite with what it gives, how often it was used and until when it is valid; **Revoke** stops a usable one being used, and grants it already started stay.

To link your own instances and give colleagues limited access: on one of your instances create an invite "for one of my own instances" and open it from each of the others (People → Found, not linked → Link with an address); for each colleague create an invite "for a colleague" that names the agents they may reach and how long the grant lasts.

**Request log**

Everything linked instances asked of this one, newest first: who, what, whether it was allowed and under a grant, or why it was refused.

### Discovery

Being found is not access: discovery decides what someone can see, and whoever finds something still has to be linked and granted something.

- *How this instance can be found*: one card per way. **By address** (always possible; the card decides what an address shows), **by linked instances**, **on the local network** (mDNS/Bonjour; off unless turned on; anyone on the network can read the announced name, the owner's name and how requests are taken), **through a hub** (an instance that acts as a directory; off unless turned on). For each: on or off, whether it shows the instance's card, its people, and which agents: none, those listed, or all. Two more switches: whether this instance looks for others on the local network (looking does not make it findable), and whether it serves as a hub itself. Under them, the linked instances used as hubs, each to publish to, to ask, or both.
- *Discoverable agents*: the default listing behavior for agents without an override. Individual listing overrides, descriptions and addresses are under **Discovery…** in each local [agent card's](#agents) menu, not repeated here as agents are added. Being listed grants nothing, and an address grants nothing either. (Formerly a part of Instances; `#/config/instances/discovery` still leads here.) The address of the instance itself is on [People](#people).
- What this instance found, and looking one up by id, are on [People](#people), under "Found, not linked": this section decides where it looks, that one shows what was found.

### Pairing

- *Requests to be linked*: what happens when another instance asks without an invite or a code. **Only with an invite or a pairing code**: it is refused. **Ask me** (the default): it waits on People for a person. **Accept automatically**: it is linked at once with the grant set here, without anyone looking. This is a security risk: anyone who finds or reaches the instance is let in. It is offered only once something is granted (knowd refuses it otherwise), turning it on takes a second click that says what follows, and while it is on the section carries a warning. An automatic grant never makes an instance one of your own.
- *What an automatically accepted instance is granted*: the same fields as a grant on People, saved on their own. Until something is set, automatic acceptance cannot be turned on.
- **The person asking must enter the digits you give them**: with this on, a request to be linked that carries no invite and no pairing code gets six digits, shown to you on the request on People. You give them to the person asking out of band; they enter them on their instance. Nothing is granted there until both have happened — you accepted, and the digits arrived — so an instance that only uses someone's name gets nowhere. Five wrong tries close the request.
- *Pairing code*: creates a code of eight characters (`ABCD-EFGH`), shown once, usable once, for someone to type in place of an invite link; the line under it counts down the minutes it is still good for. It links their instance and grants it nothing.
- *Enter a pairing code*: the code and the instance it is for, picked from those found (its addresses go with it) or given by id. The answer says whether the instances are linked or the request waits, whether the other instance also wants digits its owner has to give you, and what the link grants this instance there.

## What the web UI does not do

- Record or revise entries, or define types.
- Subscribe to topics or join topic channels. The page watches everything instead.
- Edit configuration files, guides, ingestion instructions or routines.

## Development

The UI is a React app in `web/`, built with Vite. The daemon image builds it and serves `web/dist`.

```sh
bun run build:web          # build into web/dist
bun run --cwd web dev      # hot reload; proxies /ws to ws://127.0.0.1:7575
```

If knowd runs from source and `web/dist` does not exist, every page answers with a message telling you to build it or set `WEB_DIR`.

Mantine's stylesheets are imported per component in `web/src/main.tsx`, after its three base files, rather than as one bundle: a component whose file is not imported renders **unstyled** — its variables are in that file — and nothing in a typecheck or a build says so. A page converted to Mantine adds what it uses to that list, and the way to find a missing one is to look at the page, not to measure it.

The pages are being converted to Mantine one at a time. Tasks, Messaging, People and Settings are Mantine throughout and are rendered on their own; one not converted yet wears `.legacy`, the wrapper `web/src/styles.css` hangs its bare-element rules on. A converted page drops that wrapper and the stylesheet it had, except where Mantine has no counterpart: Messaging keeps `web/src/views/channels/channels.css`, which colours the Markdown of a message against the bubble it is drawn in (`web/src/markdown.css` reads those `--md-*` properties) and hangs the control that removes a message over the corner of the bubble, shown on hovering it. The policy editor (`web/src/views/instances/grant.tsx`), which Settings and People both wear, is Mantine as well and needs no wrapper and no stylesheet.
