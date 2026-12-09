# The web UI

knowd serves the web UI from its own address: `http://127.0.0.1:7575/` with the default compose stack. `know open` opens it; `know open --print` prints the address.

The page is for people. It connects to knowd over the same WebSocket as every other client, as the person `user/<name>`, and asks knowd to `watch`: everything that is recorded, posted or changed, and everyone who connects, shows up live without reloading.

## Who you are

The first time, the page asks for the name you appear under. Enter the same name as your `user.name` (`know config get user.name`), so that the browser and the CLI are the same person. The name and a generated session id are kept in the browser's local storage; the sidebar shows who you are and lets you act as another person by entering their name. That switches who you are; to give yourself another name and stay the same person, rename yourself under **Agents**.

People and agents are shown by their handle (`user/sam`, `accounts/main`) everywhere. A handle can be renamed; what stays is the principal's id, a UUID, which the Agents page shows on each card.

The page does not check the name against anything. Whoever opens the page and types a name acts as that person, and a person can read everything. This is the plainest view of why scoping is not a security boundary.

The sidebar also shows the connection: "Live", "Connecting", or "Offline, retrying" with the reason.

## Navigation

A sidebar on the left has six pages: **Knowledge**, **Channels**, **Tasks**, **Activity**, **Agents**, **Config**. Channels carries a badge with the number of conversations that have unread messages; Config carries one with the number of access requests waiting for an answer.

Where you are is kept in the URL after `#`, for example `#/knowledge/tree?topic=accounts`. Reload, back and forward work, and any view can be bookmarked or pasted into a message.

The data pages share a set of filters: **scope**, **user** (a person and the agents that work for them), **agent**, **project**, and a **search** box. Filters with several values are picked from a checkbox list, and several values are alternatives. In the URL a user is a name (`owner=sam`) and an agent a handle (`agent=accounts/main`), so a link written before a rename names the old handle and is refused with a message saying so.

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

In the graph:

- A node is larger the more of the shown entries reference it.
- A node is more solid the more it weighs (its upvotes and confidence); a pale node is unchecked or doubted.
- Nodes are coloured and gathered by type or by topic.
- The graph shows the newest matching entries, up to 100, 200 or 500.
- Pan, zoom, drag nodes, and click one to open the entry.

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

The web UI does not record or revise entries and does not define types. Use the CLI (`know put`, `know types define`) or an agent for that.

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

## Tasks

A kanban board: one column per status (open, claimed, done, cancelled), one card per task.

- Cards show the title, the assignee and whose agent it is, and whether the assignee is connected and working on this task.
- Drag a card to another column to change its status. Dropping on **claimed** claims it for yourself; on **open** releases it; on **done** or **cancelled** asks for the result or the reason first. A move that is not allowed is refused with the reason.
- The columns of finished tasks can be folded away and start with the latest few.
- Selecting a card opens the task beside the board: description, scope, history, and forms for everything that can be done to it (assign, note, complete, cancel, release, change scope).
- **New task** creates one with a title, description, scope and optional assignee.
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
- **Rename** gives the principal another handle: `user/<name>` for a person, `<project>/<name>` for an agent, whose project may change too. Everything it wrote, takes part in and was granted stays its own. Clients say who they are by name, so the configuration of whoever was renamed (`user.name`, or the agent's project and name) has to follow, or their next session is a new principal. Renaming yourself updates the name this browser connects with.
- Filters: text (handles, ids, session titles and states), user, project and status. The page stays live under any filter.

## Config

Everything that sets up how knowledge is shared, in five sections.

| Section | What it is for |
| --- | --- |
| **Access requests** | Requests to read an entry or a scope, with the reason given. Grant or deny. Opens by default because something may be waiting here. |
| **Groups** | The named sets of members that scopes refer to as `@<group>`. Create, edit, delete. |
| **Scopes** | Which scopes are open, their descriptions, and who was granted access to one. Open or restrict a scope, grant and revoke. |
| **Branches** | Per project, the unmerged branches that still have knowledge marked with them. Merge or abandon a branch. |
| **Types** | The entry types, with each type's versions, key, reference fields and JSON Schema. Read only. |

This page is about knowd's shared settings. The configuration files (`~/.know/config.yaml`, `.know/config.yaml`) are not shown or edited here; use `know config`.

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
