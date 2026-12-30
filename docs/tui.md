# The terminal UI

`know tui` is the web UI in a terminal: the same pages, the same live data, from the keyboard. It
is part of the `know` command, so it shares its configuration, its connection and its formatting.

```sh
know tui                 # start on Knowledge
know tui --view tasks    # start on another page
know tui --mouse         # take the mouse as well (see "The mouse")
```

It connects to `daemon.url` as the person `user/<user.name>` (`know config get user.name`), the
same principal the rest of the command line acts as, and asks knowd to `watch`: everything that is
recorded, posted or changed, and everyone who connects, appears without asking for it.

## Inside Tern

Run `know tern` in a Tern pane. This opens a full-screen workspace with Tern's own controls,
text selection and theme. As in the web UI, you connect as the
owner of the configured daemon. If the instance has no owner, choose one before connecting.

```sh
know tern
know tern --view channels
know tern --link '#/knowledge/wiki?topic=api.retries'
```

Choose a page from the sidebar (a menu in narrow panes), or use the number keys in the same
order as below. `--view` accepts `knowledge`, `inbox`, `channels`, `tasks`, `activity`, `agents`
(Directory), `people` and `config` (Settings). With neither flag, the two terminal interfaces
share the last page and the filters kept between runs.
The button at the top of the sidebar switches between page names and icons. The icon rail
keeps notification counts; hover for names and shortcuts. Know remembers the choice on quit.

In Knowledge, **Filters** (`f`) opens a centred editor. Choose content, authors and scope,
then options such as minimum confidence, notes and retired entries. In a list of choices,
type to narrow it, click or press **Tab** to tick, and use **Done** to return to the draft.
**Reset filters** edits just the draft. **Apply** changes all filters together; **Cancel** or
**Esc** discards the draft. Remove individual filters with their × or use **Clear all**.
The search text, sort order and result size are separate.
Choose up to 20 named linked instances in addition to this one. **My other instances** and
**Every linked instance** can search a whole group. Mixing **My other instances** with names
counts each remote instance once towards the limit.

**Search anything**, **Keyboard shortcuts** and short actions such as **Leave a note**,
**Assess**, **Send to channel**, **Assign** and **New conversation** open over the current
page. A conversation behind a dialog does not mark arriving messages as read. **More…**
opens beside its button and closes if its subject changes. **Esc** closes the innermost control.

List and Tree offer sorting and result size. Tree also has **Expand all** and **Collapse all**.
Wiki uses the topic trail for navigation. Graph searches by words even if the list was set
to **By meaning**; switching back restores that choice.

Use **Ctrl-K** to search pages, entries, tasks, conversations and people, or paste a link from
the configured daemon's web UI. A link opens a page, entry, topic, conversation or task, not a
new connection. **Alt-Left** and **Alt-Right** revisit places. Use **?** for the current page's
keys, **Esc** to back out, and **Ctrl-C** to quit from anywhere.

**Knowledge → Graph** uses the interactive graph by default when Tern offers web surfaces.
Click inside it once so Tern sends it scroll events, then scroll vertically with two fingers
to zoom at the pointer. Drag the background to pan or a node to move it. Click a node to
read the entry. **Show legend** lists groups and the most connected entries.
Use **Filters** above the graph to narrow it. Topics, tags and related scopes in the
embedded entry are labels, so switching to the native graph keeps the same filters.

If Tern reports that the embedded page failed, Know shows the native graph with the same
filters. Choose **Retry** for a fresh web view, or **Keep native** to remember this choice.
You can also choose **Native graph** at any time. Click a node to select it, then **Focus**
to center it or **Open** to read it. Click the background to
deselect. Drag the Zoom slider or use `+` and `-`, pan with the arrow keys, and press `0`
to fit. Right-click the background for **View as image**. **Interactive graph** switches
back. Terminals without web surfaces start in the native view and offer **Open web graph**.

In an entry or wiki page, **Reading mode** hides the list and filters. **Exit reading mode**
or **Esc** brings them back. Long code examples get a block with **Copy**; short identifiers
stay inline. If a preview cuts through a code block, use **Show more** to see the whole block
before copying. **View source** switches the summary and Markdown fields together.
**Show more** expands just one field. **Raw data** shows the stored fields as JSON.

From omp, `/know tern` opens a new Tern tab; `/know tern tasks` goes straight to the board.
For Tern's command palette, put `know` on PATH and run `know setup tern` to link this
checkout's shortcuts. Choose **Open Know** or a page from the Know group.
`know setup tern --yes --tern-plugin unlink` removes the shortcuts without changing your data.

The rest of this page covers the keyboard-driven `know tui` interface.

## The screen

```
 Know  1 Knowledge  2 Inbox ●1  3 Channels ●3  4 Tasks  5 Activity  6 Agents  7 People ●1  8 Config ●2   ● live  user/sam
  Entries                         │▶ Entry · fact
 11 entries, newest first         │ Retries carry an idempotency key now    
 ...                              │ ...
 3 notes wait for review · n shows notes
 u upvote  U retract  a assess  c send to channel  n note  ? help  q quit
```

- **The top line** is the pages, with what waits in them, and on the right the connection
  (`● live`, `◌ connecting`, `✕ offline`) and who you are. As the terminal narrows, your name, the
  program's name and the word for the connection give way in that order, and then the labels of the
  pages you are not on; their numbers stay, so every page can still be reached.
- **The panes** are the view's columns, as many of them side by side as fit: the one with the keys
  always, then what it leads to, then what led to it. `‹` and `›` on a pane's title say that there
  is another pane that way. The pane with the keys is marked `▶`.
- **The line above the keys** says what narrows the view, or what has just happened, or why the
  connection is down.
- **The bottom line** is the keys of the pane and the view. `?` lists every key, including those
  the line has no room for.

It needs 60 by 14 and says so when it has less; it uses whatever more it is given.

## Keys

Keyboard first, and the same everywhere:

| Key | What it does |
| --- | --- |
| `1` … `8` | Go to that page. |
| `Tab`, `Shift-Tab` | The next pane, the previous one (`→`/`l` and `←`/`h` too). |
| `↑` `↓` `j` `k` | Move by a line; `PgUp`/`PgDn`, `Space`, `Ctrl-F`/`Ctrl-B` by a screen; `g`/`G` to the start and the end. |
| `Enter` | Open what is selected, or follow a line marked `›`. |
| `Esc` | Close what is open, innermost first; then back a pane. |
| `/` | The search text of the view. |
| `f` | Its filters; `X` clears them. |
| `R` | Ask knowd again for everything on screen, and reconnect now if the connection is down. |
| `?` | Every key of this pane, this view, and everywhere. |
| `q`, `Ctrl-C` | Leave. |
| `Ctrl-L` | Draw the screen again. `Ctrl-Z` suspends to the shell; `fg` returns. |

In a form: `Tab` moves between fields, `Ctrl-S` sends it, `Esc` cancels. In a text box `Enter`
sends and `Ctrl-J` (or `Alt-Enter`) starts a new line; `Ctrl-A`/`Ctrl-E` go to the start and end of
the line, `Ctrl-U`, `Ctrl-K` and `Ctrl-W` delete to the start, to the end and a word. A list to
choose from is narrowed by typing; `Tab` ticks when several may be chosen.

Lists of things to pick (channels, principals, entries, scopes) search as you type; principals can
also be named by address wherever a form says so: `@pat`, `@pat:laptop`, `@pat:laptop/api`,
`api/review` ([addressing](collaboration.md)).

## The pages

### Knowledge

![The Knowledge page in a terminal: the page bar, the entries and the key line](images/tui-knowledge.png?v=9db5e6eb96)

The knowledge base four ways under one set of filters, as in the web UI; `v` switches.

| Mode | What it shows |
| --- | --- |
| **List** | The matching entries, and the selected one beside them. With linked instances it can search them too. |
| **Tree** | The topic tree with counts, the entries of the open topic, the entry. |
| **Wiki** | Reading: a topic is an index of what is below it, an entry is a page, `Backspace` is the way back. |
| **References** | What the web UI draws as a graph, in rows: every matching entry with `←n` (how many of the shown entries refer to it, the size of its node), `→n` (how many it refers to), and `░▒▓█` for its weight (upvotes and confidence, the node's solidity); gathered by type or by topic (`c`), as the drawing colours them. Beside it, what the selected entry refers to and what refers to it, each line moving to that entry: that is how the graph is walked. `+` shows the newest 100, 200 or 500. |

Filters (`f`): scope, user, agent, project and search text, and topic, type, tags, minimum
confidence, order, result size, retired entries, notes, and — with linked instances — where to
search. `m` switches between matching the words of the search text and searching by meaning, which
says how much of the knowledge base it covers and refuses to show everything when it cannot search
that way. `n` steps through notes hidden, shown, only; while they are hidden a line says how many
also match. `N` leaves a note about nothing in particular.

An entry shows its data laid out by its type's schema (references are lines you can follow), what
is known about it, its confidence with every assessment, the entries that reference it, where it
was shared, the notes it came from and those about it, and its history, each revision readable.
What you can do: upvote (`u`) or retract (`U`), assess (`a`), retire (`x`), replace its scope (`s`)
or its pointers to related scopes (`p`), send it to a channel (`c`), leave a note about it (`n`),
copy its id (`y`). An entry of a linked instance is read there each time, can be imported (`i`),
and an imported copy can be brought up to date; one outside your scope shows its stub and a form to
ask for access.

### Inbox

What arrived for you and waits: one item per conversation in which someone wrote to you and you
have not answered since. `r` answers in the conversation, `d` sets it aside — and can block the
sender, the person they are or work for, or their whole instance, for a time or until lifted —
and `h` hands it to an agent: an existing one, which is sent the conversation and your instruction,
or a new session, which the host starts. `t` shows what was answered, set aside or handed on. An
item that is only shown to you — a notice of this instance about a task you did not have assigned,
a conversation an agent of yours is dealing with — is listed and can be acted on like any other,
but carries no ● and is left out of the count on the tab: it waits for nobody.

### Channels

Conversations on the left with their previews and what is unread, the open one on the right. `i`
writes (`Enter` sends), `e` attaches a knowledge entry, which is shown as a card, `s` searches the
messages of this conversation or of every one, `n` starts a direct conversation (with principals or
addresses) or creates a topic channel, `S` replaces a topic channel's scope. Opening a conversation
marks it read; a message that is not delivered to a linked instance yet says so. A conversation is
marked with what it delivers to you: one of your agents you are no party to is `your agents'`, you
read it and nothing in it reaches you; writing in it makes you observe it (`observing`), and `o`
stops that. A conversation you take part in and have stopped is `stopped` — nothing in it reaches
you or counts as unread, while you stay a party to it — and `o` there takes it up again.

### Tasks

![The board in a terminal: Open, Claimed, Done and Cancelled side by side](images/tui-tasks.png?v=9db5e6eb96)

A board with one column per status. `>` and `<` move the selected task to the next or previous
column, `m` moves it to one you choose: claimed claims it, open releases it, done and cancelled ask
for the result or the reason. `a` assigns, `o` adds a note, `i` rewrites the title and description
of an unfinished task (which keeps its id and its history, where what it said before is kept), `s`
replaces the scope, `n` creates a task, `z` folds the finished columns. An open task's card says
whether it is ready or what it is waiting for, and shows the areas its work touches. `w` makes the
task wait for another one, `u` stops it waiting for one of them, `e` replaces its areas. The task
beside the board has its description, scope, whether it is ready, what it waits for and what waits
for it, its history and everything that can be done to it.

### Activity

Everything committed, newest first, with what happens appearing at the top as it happens. `Enter`
opens the entry, the conversation at that message, or the task; `o` loads the page before; `f`
filters by the shared filters and by kind.

### Agents

Every agent and person knowd has seen, live: whether each is connected and what its sessions are
doing, whom an agent works for, its id, its work queue. `m` messages it, `r` renames it, `c` makes
an agent a curator or ends that, `d`, `t` and `v` show its conversations, its tasks and its
activity. `/` narrows by handle, id, session title or state (`@<instance>` lists one linked
instance's principals); `f` by user, project and status.

### People

Everyone and every instance this instance knows, reachable or not, in one place. The pane on the
left is the two ways in, **By person** and **By instance**, with **Found** under them; the pane
beside it is what is selected.

- **By person** is one row per person, however many instances hold their person key; someone
  without a key is listed as the principal of the one instance they are known on. Under a person
  are their instances, and under each instance the agents that work for them there, with what each
  session is doing. You come first, then whoever waits for an answer, then the rest by name.
- **By instance** is one row per instance with its people and its agents. This instance is first,
  then those that wait for an answer, then your own, then the rest by name. A row says whether the
  instance is yours or someone else's, whether it is connected now or when it was last heard from,
  whom it proved to be, what it may do here, what it does not speak that this instance does, how
  many messages still wait for it, and any block in force. An instance that asked to be linked and
  wants a confirmation code shows the six digits to give the person asking, and whether they have
  arrived.
- **Found** is what was found on the local network or through a hub and is not linked. Nothing of
  such an instance is known but what its card says, and nothing on the card is proven.

`s` switches the grouping between **By person** and **By instance**; `/` narrows by the names and
handles of people, instances and agents, `f` filters by reachable, mine, others, blocked, waiting
and outdated, and `X` clears both. The detail pane beside the rows shows what is selected in full —
every instance of a person with the agents on each, or an instance with its grants in words, its
people and its agents — and `Enter` follows a line of it that is marked.

The keys act where the thing acted on is: `a` accepts an instance that asked or a request waiting
and `d` declines it, `K` enters the digits an instance asked for, `N` adds a grant, `e` changes one
and `v` revokes one, `r` renames an instance here and `T` changes its tier, `x` unlinks it, `b`
blocks a sender and `u` lifts a block, `C` certifies an instance as yours and `R` revokes one, `L`
looks an instance up again, `o` shows what it asked of this one, `w` asks it what this instance may
do there, `A` asks it for its agents, `m` writes to a person or an agent, `y` copies an id, and `c`
connects to an instance by address or invite link.

The linked instances live here, having moved from Config, which keeps invites, the request log, how
this instance is found, pairing, your person key, and Blocks — the People page shows the blocks in
force on the person or instance they refuse, while Blocks lists the ended and lifted ones too and
blocks an address that is on neither.

### Config

Sections on the left, the section beside them:

| Section | What it is for |
| --- | --- |
| **Access requests** | Requests to read an entry or a scope: `a` grants, `d` denies. |
| **Proposals** | Writes from linked instances held for acceptance, field by field against the current entry; accept or reject with a reason. `t` switches received and sent. |
| **Groups**, **Scopes** | The named sets scopes refer to, and which scopes are open, with who was granted access. |
| **You** | Your person key: make one, certify another instance as yours, adopt a certificate offered to this one, revoke an instance, export or import the secret. With a key you are one person across your instances. |
| **Blocks** | Beside **You**: every block this instance has made, the ended and lifted ones included, with why and until when; a block in force also shows on People, on whom it refuses. Blocks an address that is on neither page, and lifts one. |
| **Invites**, **Discoverable**, **Request log** | The invite links (and pairing codes) to hand out, which agents linked instances may see, and everything they asked. The linked instances themselves are on People. |
| **How it is found**, **What it found**, **Pairing** | Which discovery methods are on and what each shows, whether this instance looks on the local network or serves as a directory, which linked instances are its hubs; the instances it has seen, with what each shows and a request to be linked; and how requests from strangers are taken, whether a confirmation code is required, and what an automatically accepted instance is granted. |
| **Branches**, **Types** | Unmerged branches with knowledge still marked, and the entry types (read only). |

Who gives the digits: the instance being asked makes them and shows them only to its own person,
who hands them over out of band; the instance that asked enters them. Know never carries them, and
an agent never asks for, relays or enters them. Five wrong tries close the request.

## The mouse

Off unless `know tui --mouse` is given, because taking it means the terminal's own selection and
copying need `Shift` (or `Option`). With it: click a tab, a pane or a row, click a selected row
again to open it, and scroll with the wheel.

## Colour and the terminal

Colour is used only where a glyph, a word or an attribute already says the same thing, so
`NO_COLOR=1` (and `TERM=dumb`) loses nothing. The alternate screen is left and the terminal is put
back on any exit: `q`, `Ctrl-C`, a signal, or a crash, which prints what happened on standard
error. `Ctrl-Z` gives the terminal back and `fg` takes it again.

Copying (an id, an invite link, a secret) is offered through OSC 52, which terminals may refuse; the
text is also shown so that it can be selected.

## What it does not do

As the web UI, it does not record or revise entries, define types or edit configuration files: use
`know put`, `know types define`, `know config`, or an agent. Beyond that:

| Of the web UI | In the TUI |
| --- | --- |
| The graph as a drawing: nodes and edges, pan, zoom, drag | **References** says the same in rows: incoming and outgoing counts, weight as a glyph, grouped by type or topic, each reference walkable. No picture. |
| Dragging a task card between columns | `>`, `<` and `m` move it; with `--mouse` a card is selected by clicking, not dragged. |
| A place in the URL: bookmarks, Back and Forward, pasting a link | Not addressable, but no longer forgotten: the page it was left on and the Knowledge filters (not the search text) come back on the next run, kept in `~/.know/tui.json`, readable by you only. |
| Acting as another person by typing a name | Gone from the product, not missing from here: an instance belongs to one person, and the web UI has no such switch either — it connects as the owner knowd names (`GET /owner`). The TUI acts as `user.name`; rename yourself under Agents. |
| Opening a link into the browser's own history | Lines marked `›` go where a link would, within the program. |
| **Instances**: a `code=` invite URL | There: a short invite prints the code and a `know://…?code=` link, and Connect takes such a link like any other. A code may still be entered with the instance's id. |
| Hub introductions (`hub.introduce`) | There: under *What it found*, an instance found through a hub takes `i`, which asks that hub to carry an introduction. Which instances are hubs is set under *How it is found*. |
| The people a linked instance knows (`person.list`) | There: **People** is one row per person, their own instances and the linked ones, with the agents each has where. |
| Hand-offs waiting for a host to start them | **Config → Hand-offs** lists them with what became of each. Starting one is the host's (`know handoff`): nothing in a terminal UI can start a session on the machine. |
| Notifications (`notify.watch`) | Deliberately not here. A notifier is what tells a person while they are looking at something else; a page they are looking at does not need to be told. The Inbox tab carries the same count, and `know notify` is the notifier. |

## How it is built

`cli/src/tui/`, with no dependency beyond what `know` already has: a Bun-compiled single binary
(`bun build --compile`) cannot carry a widget library that loads its own files at run time, which
is what `blessed` and `terminal-kit` do (both compile and then fail to find their modules), and
`ink` and `@opentui/core` pull in React or a native module for little that this needs. So the
terminal is driven directly: a cell grid that writes only what changed, one decoder for keys, paste
and the mouse, and a few widgets.

| File | What it holds |
| --- | --- |
| `term/screen.ts` | The cell grid, styles, and the escape sequences from one frame to the next. |
| `term/input.ts` | Keys, bracketed paste and the mouse, out of what the terminal sends. |
| `term/text.ts` | Widths, wrapping and cutting, for text that is not plain ASCII. |
| `term/terminal.ts` | The alternate screen, raw mode, resize, suspend, and giving the terminal back on any exit. |
| `conn.ts` | One connection that keeps itself up, with the state the top line shows. |
| `store.ts` | What each view asks knowd for, by key: answered from what is held while it is fetched, marked stale by pushes, refetched when on screen. |
| `feed.ts` | Lists that grow at both ends: a conversation, the activity stream, the request log. |
| `ui.ts`, `forms.ts` | The widgets: lists, documents, text fields, forms, pickers, readers. |
| `app.ts` | The pages, which pane has the keys, what a key does, and the frame. |
| `views/` | One file per page; `views/index.ts` is the table of them. |

A new page is one more entry in `views/index.ts` (a `ViewDef`, with a badge if something waits in
it); a new Config section is one more `Section` in `views/config.ts` or in the file of its group.
