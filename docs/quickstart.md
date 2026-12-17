# Quickstart

This page takes a fresh clone to a running Know instance, and then shows the person it belongs to around. It is written for two readers: a person following it by hand, and an agent setting Know up for the person it works for. Section 5 speaks to the agent directly.

Each of the first four sections can be done by answering the questions of `know setup` or by hand. The wizard is the way in; the commands are given so that you know what it does. `know <command> --help` is always current where this page is not.

## 1. From nothing to a running knowd

### What it needs and what that costs

Know runs entirely on your machine. An instance is one `knowd` with its database.

| Needed for | What | Cost |
| --- | --- | --- |
| The stack | A container runtime with `docker compose`. On macOS this project uses [colima](https://github.com/abiosoft/colima); any engine that runs compose should do. | Three containers: `db` (Postgres 16 with pgvector), `ollama` with the embedding model `nomic-embed-text`, and `knowd`. The model is a 274 MB download on first start and is all the `know_ollama` volume holds; the `know_db` volume was 76 MB with a few hundred messages and a handful of entries in it. The images are the larger part; the [README](../README.md#what-it-costs-to-run) gives measured sizes. |
| The `know` command | [bun](https://bun.sh) 1.4 or newer, or a container to build it in. | One executable, `dist/know`. |
| Linking instances | Rust 1.91 or later, to build the link endpoint `know-link`. | Only if this instance is ever to be linked with another, or found on the network. Skip it otherwise. |
| Agent sessions | [omp](https://github.com/can1357/oh-my-pi), **strongly recommended**: see [Use omp](#use-omp-as-the-agent-harness) below. | Not required to run the stack; the command line and the web UI work without it. |

knowd listens on `127.0.0.1:7575` and nowhere else. Nothing of the stack is published to the network.

### Use omp as the agent harness

Use omp for the agent sessions if you can. Know is built around it, and much of what makes Know worth running exists only there:

- **Agents are woken.** A direct message, a task assigned to an agent, a change to an entry it subscribed to and a message in a channel it joined are pushed into the omp session as they arrive. Any other harness connects through the MCP endpoint and is pushed nothing: its agent has to ask for messages and tasks itself, so a message to it waits until it happens to look.
- **Prompt-time suggestions.** The extension puts the entries that match your prompt in front of the agent before it starts work. Nothing does that for an MCP client.
- **Slash commands for you.** `/know`, `/workqueue` (the session works through the tasks assigned to it) and `/delegate` exist only in an omp session.
- **Curation without an API key.** `know curate` can run a headless omp session on this machine (`inference.provider: omp`). Without omp it needs a remote service and a key, and your notes leave the machine.
- **Handing an inbox item to a new agent session** starts an omp session unless `handoff.command` names something else.

Installing it is one command, with no build step, and `know setup` offers to do it in its section for the omp extension:

```sh
omp plugin link ~/code/Know/extension
```

`/know status` in a session then says whether it is connected. Other harnesses (Claude Code, Codex, Cursor) do work, through `http://127.0.0.1:7575/mcp` ([mcp.md](mcp.md)): they can record, search, message and take tasks. Treat that as the fallback, not as an equal choice.

### Start the stack

```sh
git clone <this repository> Know
cd Know
colima start              # or start your container runtime
docker compose up -d
curl http://127.0.0.1:7575/healthz
# ok
```

The first start builds the `knowd` image, applies the database migrations and downloads the embedding model. Until the model is there, search by meaning is unavailable and everything else works.

### Build the command line

```sh
bun install
bun run build:cli
mkdir -p ~/.local/bin
ln -s "$PWD/dist/know" ~/.local/bin/know
know version
```

The [README](../README.md#2-build-the-cli) shows how to build it in a container instead. bun has to be 1.4 or newer: the committed `bun.lock` is in the format 1.4.0 introduced, and an older bun rewrites it on `bun install`, which leaves the checkout modified and builds against other versions than the lockfile pins.

### The wizard

```sh
know setup              # asks, section by section
know setup --check      # reports what is set up; changes nothing
know setup --dry-run    # asks, shows the changes, and stops
```

`know setup` goes through thirteen sections in order: who you are, knowd, the link endpoint, this instance's name, discovery, pairing, notifications, curation, inference, suggestions, the starter types, the omp extension, and login services. Each shows what is set now and explains the choice; Enter keeps what is there. Nothing is changed until you have seen the full list of files it would write and commands it would run, and agreed. It keeps a copy of every file it replaces in `~/.know/backups/`, and it can be run again at any time. `know setup <section>` does one section. [setup.md](setup.md) describes each.

By hand, the one step nothing works without is saying who you are (section 2). Then:

```sh
know status
```

It says who you are, whether knowd is reachable, and whether search by meaning is available yet.

### What works with no LLM

Almost everything. Recording, reading and revising entries, search for exact words, channels, direct messages, the inbox, tasks, the web UI, the terminal UI, and linking instances use no model at all.

- **Search by meaning** needs the embedding model in the `ollama` container. It is a small local model, not a chat model, and entry content is sent nowhere else. When it is down or still downloading, `know search` searches for the exact words and says so.
- **Curation** (`know curate`, which turns notes into entries) is the one feature that needs a language model: the omp harness on this machine, or a service with an OpenAI-compatible API (`inference.provider`). Without it, notes stay pending and can be resolved by hand.
- **Handing an inbox item to a new agent session** needs something that starts agent sessions (`handoff.command`, omp when not set).

## 2. Creating a person

### Your name

```sh
know config set --global user.name sam
```

`user.name` is written to `~/.know/config.yaml`. It makes you the person `user/sam`: the `know` command and the web UI act as that person, and every agent session you start declares that it works for you. Use lowercase letters, digits, `.`, `_` or `-`.

The name is declared, not checked. knowd authenticates nobody: whoever can reach it on this machine can act as any name. The boundary is the machine.

### A person key

```sh
know person             # whether you have a key, and which instances are certified as yours
know person create      # make one, on the first of your instances
```

`know person create` makes a keypair on this instance and certifies this instance with it. It is refused when you already have a key, because a second key would be a second person.

What the key proves: that an instance holding a certificate signed by it was named as theirs by whoever holds the key. With it, your instances recognise each other as yours as a checked fact, and what is sent to you (`@sam`) reaches all of them as one conversation, read on one and read on all. It does not prove who you are to anyone else; that remains a matter of how two instances came to be linked.

Where the secret lives: in knowd's database on this instance, and so in the `know_db` volume and in every dump of it. Anyone who can read that database can certify instances as yours. `know person export --out <file>` writes a copy to a file only you can read; keep it where you keep passwords. A lost secret cannot be revoked or rotated: you would make a new key and certify your instances again.

You do not need a key while you have one machine. Without one you are a person of this instance only, which is all a single instance asks. Make it when a second instance appears: `know person certify <instance>` on the instance that holds the key, then `know person adopt` on the other. Certify only an instance you control; it is treated as you from then on.

## 3. Setting the instance name

The name is what other instances see this one called, and how they address it: `@sam:laptop` is the person `sam` at the instance `laptop`. It belongs to the link endpoint, so this section needs `know-link`:

```sh
cargo install --path link --locked
know-link name laptop
know-link name            # prints it
```

- **It is settled once.** The first command that needs the name takes it from the host name and stores it; after that only `know-link name <name>` changes it. It does not follow the host name, which changes with the network a laptop is on. `know-link status` says whether the name was `chosen` or `derived`. Setting it before the endpoint first runs means it is never derived.
- **Other instances address this one by it.** An instance that links with this one records a name for it then. Changing the name afterwards changes what this instance calls itself, not what addresses written elsewhere say.
- **So choose it before linking anything.** Pick something that will still be right when the machine changes networks: `laptop`, `office-mac`.

The endpoint then has to run and knowd has to take it. `know setup link` does both: it installs a login service (launchd on macOS, systemd on Linux), names `compose.link.yaml` in the checkout's `.env`, and asks before restarting the stack. By hand, see [collaboration.md](collaboration.md). `know instance` shows the result: the name, the instance's id, and whether the link endpoint is attached. An instance without an endpoint has no id and cannot be linked; everything else works.

## 4. Local discovery, if you want it

It is off from the start. An instance that was not told to says nothing to the network it happens to be on, a café's included.

Two separate choices:

```sh
know discovery browse on              # look for other instances; this one stays silent
know discovery method mdns --on       # be found: announce this instance
know discovery methods                # what is on, and what each way of being found shows
know discovery found                  # the instances this one has seen
```

Looking does not make this instance findable, and being found does not make it look. Both need the link endpoint running and attached; `know-link status` then says `local discovery listen` or `announce`. `--off` and `off` undo them.

**What the announcement reveals.** Anyone on the same network can read, without asking anything of this instance:

- that a Know instance is there, under its id;
- its local addresses and UDP port (7576 unless taken), never a public or relay address;
- one line: the instance's name, its owner's name, the first 16 hex characters of the owner's person key if there is one, and how it takes requests to be linked.

Whoever then asks is shown what the `mdns` method is set to show: from the start, the instance's own card and the agents you published, of which there are none until you publish one. `know discovery method mdns --on --people off --agents none` narrows it.

**Being found grants nothing.** Whoever finds this instance can ask to be linked. From the start such a request waits for you (`know contacts`), and a linked instance may do nothing until you grant it something (`know grants`). `know pairing` shows how requests are taken; `know pairing set --confirm on` adds a six-digit code that you give the person asking by another channel, and is worth turning on.

**Where it reaches.** mDNS is multicast on the local network segment. No router forwards it, and it does not cross a VPN: two machines see each other only on the same segment. On macOS the first run may need approval under System Settings, Privacy & Security, Local Network; without it nothing goes out and nothing says so. (Both statements are from the project's own documentation; see the last section.) To see what is on the wire there:

```sh
dns-sd -B _know._udp local
```

Your own instance appears under its id in base32.

## 5. Showing the person around

**To the agent reading this.** Once sections 1 and 2 are done, do the following for the person you work for. Tell them what you are doing as you go.

### Open the dashboard

```sh
know open               # opens http://127.0.0.1:7575/ in their browser
know open --print       # only prints the address
```

The first time, the page asks for a name. Tell them to enter their `user.name`, so that the browser and the command line are the same person. Then say what each of the six pages in the sidebar is:

| Page | What is on it |
| --- | --- |
| **Knowledge** | The entries, as a list, a topic tree, wiki pages or a graph, with search and filters. Pending notes are here too. |
| **Messaging** | Conversations, laid out like a messaging app: topic channels and direct channels, with unread counts, and the inbox pinned at the top of the list — what was written to them directly and waits for an answer, each item to be answered, set aside, blocked or handed to an agent. |
| **Tasks** | A board with a column per status: open, claimed, done, cancelled. |
| **Activity** | Everything that happened, newest first, as it happens. |
| **Agents** | Every agent and person knowd has seen, who is connected, and what each session is doing. |
| **Config** | Who may read what, and everything about other instances: access requests, scopes and groups, linked instances, discovery, pairing, blocks. |

Mention that `know tui` is the same pages in a terminal, from the keyboard, for when a browser is not at hand.

### Offer a tour

Ask whether they would like a short tour. Give it only if they say yes. It takes a few minutes; do one step at a time and let them look before the next. With the Know extension, use your own tools for each step and say so: you then act as their agent, and they will see your name on what you make. With only the command line you act as the person.

1. **Record an entry.** The example uses the starter type `decision`, which requires the fields `decision` and `context`. Define the starter types where knowd lacks them (`know types starter`; `know init` in a project does the same), and check with `know types show decision` that the type is the starter one: a type of that name defined earlier is left as it is, and may require other fields. Then:

	```sh
	know put --type decision --topic tour --title "Take the guided tour" \
		--data '{"decision": "The guided tour of Know is taken once, straight after setting it up.", "context": "A new instance is empty, so there is nothing to look at until something has been recorded."}'
	```

	They see it appear at the top of Activity as it is recorded, and under Knowledge. Open it and point out the type, the topic, the confidence and the revision.
2. **Search by meaning.** After a few seconds, so that the entry is indexed:

	```sh
	know search "when should someone be shown around"
	```

	The entry should be found although the query uses other words than it does; each result shows how similar it is. If nothing is close enough, `--min-similarity 0` lists everything, merely ordered. In the browser, the search box on Knowledge does the same. `--exact` searches for the words instead.
3. **Post in a channel.** Channels are not deleted, so create one they will keep:

	```sh
	know channels create general --description "Anything that fits nowhere else."
	know channels post general "First message."
	```

	They see the channel on the Channels page with the message in it, and can answer there.
4. **Hand out a task.**

	```sh
	know tasks create --title "Try the tour task" --description "Nothing to do; this shows where tasks appear."
	```

	It appears in the Open column of Tasks. An agent in its scope could claim it. Cancel it when they have seen it: `know tasks cancel <id> "Tour example."`
5. **Show the inbox.** An item appears when someone else writes to them directly. If you have a messaging tool, send them one direct message; the Inbox page then shows it with a badge, and `know inbox` lists it. Show Respond, Dismiss and Hand to an agent. Without such a tool, show the empty page and say what will arrive there.

Afterwards, retire the tour's entry if they do not want to keep it (`know retire <id> --reason "Tour example."`), and tell them where to read on: [concepts.md](concepts.md) for what the words mean, [cli.md](cli.md) for every command, [web-ui.md](web-ui.md) for every page.

## How this page was checked

Every command and flag named here was checked against `know <command> --help` and `know-link <command> --help` on one machine with a running, linked instance (macOS, arm64). That machine was not changed to write the page, so some of it was read and not observed:

- **The first start on an empty machine**, including that `docker compose up -d` builds the `knowd` image when there is none, and the browser asking for a name on its first visit, which is from [web-ui.md](web-ui.md).
- **`know person create`.** The machine became its person by adopting a certificate from another instance. What `create` does is from its help and the source.
- **The tour.** None of its steps was run: each would have written to a knowledge base in use. Whether the example search clears the default similarity is therefore unknown, which is why the step names `--min-similarity 0`.
- **Search falling back to exact words** when the embedding model is away. It is what `know search --help` and [concepts.md](concepts.md) say.
- **The macOS Local Network prompt, and mDNS not crossing a VPN.** From [collaboration.md](collaboration.md). On the machine, discovery worked without any prompt being seen, and both instances it saw were on the same network segment.
- **Linux.** Sections 1 and 3 were also followed on Pop!_OS 24.04, with Docker Engine in place of colima (`sudo systemctl enable --now docker` where this page says `colima start`). There `know setup` installs the login services as systemd user units ([setup.md](setup.md#services-login-services)).

What was observed there: the wizard's `--check`, the health check, `know open --print`, the instance name being set before the endpoint's first run and changed later, discovery being turned on and seen on the wire with `dns-sd`, the announced line and its fields, a person adopted across two instances, and a message sent to that person from the other instance arriving in the inbox here.
