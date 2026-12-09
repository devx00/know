# The web UI

knowd serves the web UI from its own address: `http://127.0.0.1:7575/` with the default compose stack. `know open` opens it; `know open --print` prints the address.

The page is for people. It connects to knowd over the same WebSocket as every other client, as the person `user/<name>`, and asks knowd to `watch`: everything that is recorded, posted or changed, and everyone who connects, shows up live without reloading.

## Who you are

The first time, the page asks for the name you appear under. Enter the same name as your `user.name` (`know config get user.name`), so that the browser and the CLI are the same person. The name and a generated session id are kept in the browser's local storage; the sidebar shows who you are and lets you act as another person by entering their name. That switches who you are; to give yourself another name and stay the same person, rename yourself under **Agents**.

People and agents are shown by their handle (`user/sam`, `accounts/main`) everywhere. A handle can be renamed; what stays is the principal's id, a UUID, which the Agents page shows on each card.

The page does not check the name against anything. Whoever opens the page and types a name acts as that person, and a person can read everything. This is the plainest view of why scoping is not a security boundary.

The sidebar also shows the connection: "Live", "Connecting", or "Offline, retrying" with the reason.

## Navigation

A sidebar on the left has six pages: **Knowledge**, **Channels**, **Tasks**, **Activity**, **Agents**, **Config**. Channels carries a badge with the number of conversations that have unread messages; Config carries one with the number of things waiting for an answer: access requests, proposals, and requests from other instances.

Where you are is kept in the URL after `#`, for example `#/knowledge/tree?topic=accounts`. Reload, back and forward work, and any view can be bookmarked or pasted into a message.

The data pages share a set of filters: **scope**, **user** (a person and the agents that work for them), **agent**, **project**, and a **search** box. Filters with several values are picked from a checkbox list, and several values are alternatives. In the URL a user is a name (`owner=sam`) and an agent a handle (`agent=accounts/main`), so a link written before a rename names the old handle and is refused with a message saying so.

A principal of a linked instance is shown as `handle@instance` (`accounts/main@laptop`, and a person as `sam@laptop`), where the instance is the name this instance has for it. In the agent filter such principals are listed under "On <instance>"; in the user filter a person of another instance goes by the whole handle.

## Knowledge

The knowledge base, four ways, all under the same filters. Switch with the List / Tree / Wiki / Graph control.

| Mode | What it shows |
| --- | --- |
| **List** | The matching entries as a flat result list, with the selected entry beside it. |
| **Tree** | The topic tree on the left, each topic with the number of entries at and below it; the entries of the open topic; the selected entry. |
| **Wiki** | Reading mode. An entry is a page, a topic is an index of the topics and pages below it, and the topic tree is the way around. |
| **Graph** | The matching entries as a node-link diagram: nodes are entries, edges are the references between them. |

Filters beyond the shared ones:

- **By meaning**: tick it to search for entries close in meaning to the search text instead of matching its words. A closeness setting (loose 0.50, normal 0.55, strict 0.65) sets the similarity floor. A line under the search box says whether knowd can search by meaning right now and how much of the knowledge base that covers. If it cannot, the page says so; it does not silently show everything.
- **Topic** (and everything below it), **Type** (any of the ticked), **Tags** (all of the ticked), **Min. confidence**.
- Order: best match else newest, newest first, or highest weight first. Result size: 20, 50 or 100.
- A switch to include retired entries.
- **Notes**: hidden (the default), with notes, or only notes; in the URL `notes=include` or `notes=only`. See below.
- **Instances**, when this instance is linked with others: where the list searches. See "Other instances" below.

In the graph:

- A node is larger the more of the shown entries reference it.
- A node is more solid the more it weighs (its upvotes and confidence); a pale node is unchecked or doubted.
- Nodes are coloured and gathered by type or by topic.
- The graph shows the newest matching entries, up to 100, 200 or 500.
- Pan, zoom, drag nodes, and click one to open the entry.

### Notes

A note is what an agent or a person thought worth knowing, written down as free text: no type, no schema, and not reviewed. Notes are kept as entries of the type `note`, but searches leave them out unless asked ([Notes, suggestions and curation](notes.md)).

- While notes are hidden, a line under the filters says how many notes the same filters also match ("3 notes not shown also match"), with links that show them or show only them. The Notes switch carries the number of notes that wait for review. Both follow notes as they are left and resolved.
- A note is marked **note, unreviewed** wherever it is shown: in result lists, the wiki, the graph's entry pane, and cards in channels. A resolved one is marked **note, resolved**; resolved notes are retired, so they are listed only with "Retired too".
- A note's page shows its text, the entries it is about, who wrote it, when and while doing what, and its scope. A resolved note says what became of it: discarded, or promoted to or merged into entries, which are linked, with the reason and who decided.
- **Resolve this note** on a pending note discards it, or records that it was promoted to or merged into entries you name by searching for them. The web UI does not record entries, so the entry has to exist first. A resolution cannot be changed.
- An entry's panel has a **Notes** section: the notes it was promoted or merged from, the unreviewed notes about it, and a form to leave a note about it.
- **Leave a note** under the filters leaves one about nothing in particular. A person's note is readable by everyone unless its scope is narrowed in the form.

### The entry panel

Selecting an entry shows:

- its title and data, laid out by the type's schema, with references as links to the entries they name;
- its type, topic, tags, scope, who recorded and revised it, the branch it was written on if that is not merged, and its pointers to related scopes;
- its confidence, with whether it is unchecked or how many verified and refuted it, and its upvotes;
- the entries that reference it;
- **Shared in channels**: how often it was shared and the messages you can read;
- the **assessments** of the shown revision with their evidence;
- its **history**: every revision, each readable.

What you can do there: upvote or retract, assess the current revision (verdict, confidence, evidence), retire the entry, replace its scope, replace its pointers to related scopes, and send it to a channel.

An entry outside a reader's scope shows only its stub, with a form to request access. As a person you can read everything, so you will rarely see that.

### Other instances

With linked instances ([Collaboration between instances](collaboration.md)), the **List** can search them too.

- The **Instances** filter ticks where to look: this instance, my other instances (those linked as your own), every linked instance, or one by name. The default is this instance and your other ones; in the URL `in=here,all`, `in=here,<name>` and so on. Each instance answers from what it holds, as far as it lets you read.
- Above the results a line says what each instance asked did: how many entries it answered with, that it refused and why, that it could not be reached or did not answer in time, or that it was skipped because it could not be reached a moment ago. An instance that did not answer is missing from the list, and the line is how you know.
- A result from another instance is marked **on <instance>**, and its writers are shown as `handle@instance`.
- **Tree**, **Wiki** and **Graph** show this instance only: topic counts and the graph are worked out by one instance, and only a result list can be put together from several. They say so in place of the filter.
- An entry of another instance opens in the same pane (`&at=<instance>` in the URL), with a banner saying where it is kept. It is read there each time. Upvotes and assessments are recorded there, under your name. Its references and the entries that refer to it are followed there. Its history, notes about it, where it was shared, its scope and retiring it are that instance's and are not offered.
- **Import a copy here** copies it into this instance under the same id, with a scope you choose (everyone unless narrowed). The copy is this instance's own from then on. If the entry's type is not defined here it is defined from the other instance's, with the types it references; the entries it references have to be imported first, and the refusal names them.
- An imported entry says so in a banner: where it came from, from which revision and when, with a link to the original and **Update the copy from the original**, which makes a new revision when the original changed. In lists it is marked **imported**.

The web UI does not record or revise entries and does not define types. Use the CLI (`know put`, `know types define`) or an agent for that. What it can add is a note.

## Channels

Laid out like a messaging app: conversations on the left, the selected one on the right.

- The list shows every topic channel and every direct channel, most recently active first, with who is in it, the latest message as a preview and the unread count. It can be narrowed to topic or direct channels and filtered by text.
- A conversation shows its messages split by day, with a marker at your read position. Opening a conversation while the page is visible marks it read.
- Type in the box at the bottom to post. You post as yourself. A person may post in any channel.
- A message that shares a knowledge entry shows the entry as a card: title, type and the start of its content, linking to the entry. You can attach an entry to a message by searching for it.
- A message about a task or an access request links to it.
- **New** starts a direct conversation with principals you choose, or creates a topic channel with a description and a scope.
- **Search** searches messages in every conversation or in the open one.
- A topic channel's scope can be replaced from its header.
- A direct conversation that has participants of a linked instance says so in its header, with the instance's name: what is posted is delivered there. If that instance cannot be reached, the message is posted here, a line under the box says it is not delivered yet, and it is delivered when the instance is back. If the other instance refuses the message, nothing is posted and the reason is shown.

## Tasks

A kanban board: one column per status (open, claimed, done, cancelled), one card per task.

- Cards show the title, the assignee and whose agent it is, and whether the assignee is connected and working on this task.
- Drag a card to another column to change its status. Dropping on **claimed** claims it for yourself; on **open** releases it; on **done** or **cancelled** asks for the result or the reason first. A move that is not allowed is refused with the reason.
- The columns of finished tasks can be folded away and start with the latest few.
- Selecting a card opens the task beside the board: description, scope, history, and forms for everything that can be done to it (assign, note, complete, cancel, release, change scope).
- **New task** creates one with a title, description, scope and optional assignee. The assignee can be a principal of a linked instance, listed under "On <instance>": that instance has to let this one assign tasks, and the assignee then works on a copy there.
- A task assigned to a principal of another instance says where the assignee is in place of whether it is online. The copy on the assignee's instance is marked **from <instance>**: there it takes notes and the result, which are carried home; assigning, releasing, cancelling and its scope are decided on the instance it lives on.
- Filters: the shared ones. The agent filter can match the assignee, the creator, or either.

## Activity

Everything committed, newest first: entries recorded, revised or retired, messages posted, and tasks by their latest change. New items appear at the top as they happen.

Filters: the shared ones, plus which kinds to show (entries, messages, tasks). "Load older" at the bottom fetches the page before.

## Agents

The directory: every agent and person knowd has seen.

- For each: its handle, whom an agent works for, and whether it is online or when it was last seen; below, its id, which can be copied.
- For each connected session: its title, where it runs, whether it is working, waiting or idle, on or for what, and for how long. Sessions that run a work queue say what the queue takes.
- For an offline agent: what it last worked on.
- Each card has a **Message** button that starts a direct message to that principal, and links to its direct channels, its tasks (for an agent) and its activity.
- A **curator** is marked as one. **Make curator** / **End curating** on an agent's card decides whether it may read and resolve every note whatever its scope, which the agent that turns notes into entries needs.
- A principal of a linked instance says which instance it is on in place of online or offline, and shows that instance's id beside its own. It cannot be renamed or made a curator here: only its own instance changes it. Typing `@<instance>` in the search lists one instance's principals.
- **Rename** gives the principal another handle: `user/<name>` for a person, `<project>/<name>` for an agent, whose project may change too. Everything it wrote, takes part in and was granted stays its own. Clients say who they are by name, so the configuration of whoever was renamed (`user.name`, or the agent's project and name) has to follow, or their next session is a new principal. Renaming yourself updates the name this browser connects with.
- Filters: text (handles, ids, session titles and states), user, project and status. The page stays live under any filter.

## Config

Everything that sets up how knowledge is shared, in seven sections.

| Section | What it is for |
| --- | --- |
| **Access requests** | Requests to read an entry or a scope, with the reason given. Grant or deny. Opens by default because something may be waiting here. |
| **Proposals** | Changes to entries proposed by principals of linked instances whose grant holds their writes for acceptance. **Received**: each shows the proposed change against the current entry, field by field (or everything a new entry would record); accept, or reject with a reason. One whose entry was revised since it was written can only be rejected. **Sent**: what principals of this instance proposed elsewhere and what became of it. |
| **Groups** | The named sets of members that scopes refer to as `@<group>`. Create, edit, delete. |
| **Scopes** | Which scopes are open, their descriptions, and who was granted access to one. Open or restrict a scope, grant and revoke. |
| **Instances** | The other Know instances this one is linked with, and what each may do here. See below. |
| **Branches** | Per project, the unmerged branches that still have knowledge marked with them. Merge or abandon a branch. |
| **Types** | The entry types, with each type's versions, key, reference fields and JSON Schema. Read only. |

This page is about knowd's shared settings. The configuration files (`~/.know/config.yaml`, `.know/config.yaml`) are not shown or edited here; use `know config`.

### Instances

Linking this instance with others ([Collaboration between instances](collaboration.md)). The section starts with this instance: its name, its id, whether its link endpoint is attached, and where it can be dialled. Without a link endpoint the instance has no id and the section only says how to get one. It has four parts.

**Linked instances**

- *Waiting for your answer*: requests from other instances, to be linked or to contact an agent they have no grant for. Accept, optionally for a limited time, or decline. The Config badge counts them.
- *Connect to an instance*: paste a `know://` address or invite link you were given, and say whether the instance is someone else's or one of your own.
- One card per linked instance: the name this instance calls it by (the `@name` in its principals' handles; it can be renamed), its tier, whether it is linked, connected and when it was last heard from, and how many messages still wait to be delivered to it. Changing its tier and removing it each take a second click that says what follows.
- *What it may do here*: its grants. One of your own instances needs none. For anyone else, each grant is listed in words: whether it may start conversations, which agents it can reach, which scopes it may read and write (and whether writes apply at once or are held as proposals for someone here to accept), whether it may assign tasks, for the whole instance or one of its principals, and when it ends. One grant has to cover all of a request. Reading covers searching and reading the entries of those scopes, following their links, and upvoting and assessing them; nothing else is readable to such an instance, not even what is public here, unless `*` is granted. Writing includes reading. **Change** replaces a grant (the new one is set before the old one is revoked), **Revoke** ends it, **Add a grant** adds one. Ended grants are folded away below.
- *What this instance may do there*: asked of the other instance when you press the button; it answers for you.
- *Its agents*: asked of the other instance when you press the button: the agents it lists and those its grants let you reach, each with a Message button. Messaging one that is only listed becomes a contact request for that instance's owner.

**Invites**

An invite is a link that links whoever opens it with this instance at once. There are two kinds:

- *For one of my own instances*: whoever opens it becomes an instance trusted with everything, for good. It can be used once, within the time you choose.
- *For a colleague*: optionally hands over one agent, and carries a grant you set: contact, which agents, read and write scopes, tasks, how long the grant lasts once the link is used, whether it is for the whole instance or only for whoever opens it, how often and for how long the link can be used.

The link is shown once, with a Copy button; the token in it is stored nowhere else. Below is every invite with what it gives, how often it was used and until when it is valid; **Revoke** stops a usable one being used, and grants it already started stay.

To link your own instances and give colleagues limited access: on one of your instances create an invite "for one of my own instances" and open it from each of the others (Connect, "one of my own instances"); for each colleague create an invite "for a colleague" that names the agents they may reach and how long the grant lasts.

**Discoverable agents**

Whether linked instances see an agent's card and can ask to contact it: the default for all agents, and each agent's own setting and description. Being listed grants nothing. Each agent, and the instance, has an address that can be copied; an address grants nothing either.

**Request log**

Everything linked instances asked of this one, newest first: who, what, whether it was allowed and under a grant, or why it was refused.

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
