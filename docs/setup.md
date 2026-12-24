# Setting up: `know setup`

`know setup` sets Know up on one machine, and checks what is set up. It is a wizard: it goes through the features section by section, shows for each what is set now, explains the choice, and asks. Nothing is changed until you have seen the complete list of what it would write and run, and agreed to it.

It is optional. Everything it does can be done by hand with the commands the other documents describe; the wizard is those commands in order, with the state of the machine looked up for you. It can be run again at any time: a question answered with Enter keeps what is there, and what is already as you want it is not done again.

It needs the `know` command ([README, step 3](../README.md#3-build-and-link-the-cli)). It does not need knowd to be up: it says when it is not, and can start it.

```sh
know setup              # the wizard
know setup link         # one section of it
know setup --check      # what is set up; changes nothing
know setup --yes ...    # no questions: answers as flags or a file
```

## The three ways to run it

### The wizard

```sh
know setup
```

Each section prints what it is about and its state, then asks. A yes-or-no question shows the current value in capitals (`[y/N]`); a choice is a numbered list with `(now)` on the current one; a text question shows the current value in brackets. **Enter keeps what is there**, so walking through with Enter changes nothing. Ctrl-C at any question ends the wizard with nothing changed.

After the last section it prints "What will be done": every step in the order it will be carried out.

```
── What will be done

 1. set user.name = sam in /Users/sam/.know/config.yaml
 2. run /Users/sam/.cargo/bin/cargo install --path /Users/sam/code/Know/link --locked
      build `know-link` and install it to ~/.cargo/bin (a few minutes the first time)
 3. write /Users/sam/code/Know/.env
      name compose.link.yaml, which gives knowd the endpoint's secret (/Users/sam/.know/link/knowd.secret, read-only)
      | COMPOSE_FILE=compose.yaml:compose.link.yaml
 ...
15. write /Users/sam/Library/LaunchAgents/dev.know.link.plist
      the login service: exec "$HOME/.cargo/bin/know-link" run --local-discovery 2>>"$HOME/Library/Logs/know-link.log"
16. run launchctl bootstrap gui/501 /Users/sam/Library/LaunchAgents/dev.know.link.plist
      start the link endpoint now and at every login

Left to you:
  - The stack was not restarted. knowd takes the link endpoint once you run `docker compose up -d` in /Users/sam/code/Know.

Apply these 16 changes? [y/N]
```

Answer `y` and the steps are carried out and reported one by one (`done` or `FAILED` with the reason). A step that fails does not stop the ones after it; the command then exits with 1 and says how many failed. `know setup --dry-run` goes through the questions, prints the list, and stops there.

`know setup <section>` goes through one section only. The sections are listed [below](#the-sections).

### `--check`: what is set up

```sh
know setup --check
know setup --check link
know setup --check --json
```

Prints the state of every section and changes nothing: it reads files, asks the programs involved what they are doing (`know-link status`, `launchctl print`, `omp plugin list`, `docker compose ps`), asks knowd's `/healthz`, and connects to knowd as you to read the instance, the discovery default and the types.

```
Link endpoint (link)
  ok    `know-link` 0.1.0 is installed at /Users/sam/.cargo/bin/know-link.
  ok    The endpoint is running (pid 1347) as sams-mac; knowd: ws://127.0.0.1:7575/link attached.
  off   local network (mDNS): not turned on for the endpoint. It announces nothing and looks for nobody there unless knowd asks it to: a peer on the same network needs an address to find this instance.
  off   relays: none. The endpoint connects to no server on the internet: only peers that can route to this machine's addresses reach it.
  off   lookup by id: off. An address must carry where to dial.
  off   port mapping: off. Nothing is asked of the router.
  ok    knowd has taken the endpoint (.env names compose.link.yaml).
```

| Mark | Meaning |
| --- | --- |
| `ok` | Set up and working. |
| `off` | A feature that is not in use. That is a choice, not a fault. |
| (none) | A fact. |
| `warn` | Works, but not as it should for long; the line after `->` says what to do. |
| `FAIL` | Does not work. |

The exit code is 1 when any line is `FAIL`, else 0, so the command serves as a health check (`know setup --check >/dev/null || ...`). `--json` prints the same as `{ sections: [{ id, title, findings: [{ level, text, fix? }] }], problems, warnings }`.

### `--yes`: without questions

For install scripts. The answers are flags, or the same names in a YAML file with `_` for `-`; flags win over the file. **What has no answer is left as it is.**

```sh
know setup --yes --user sam --link-service install --curator-service install
know setup --yes --answers answers.yaml
know setup --yes --answers answers.yaml --dry-run     # print the steps and stop
```

```yaml
# answers.yaml
user: sam
link_install: on
link_relays: none
link_local_discovery: off
link_attach: on
stack_restart: on          # without it, `docker compose up -d` is left to you
instance_name: sams-mac
discovery_default: hidden
curation: on
curation_min_notes: 8
inference_provider: omp
starter_types: on
extension: link
# tern_plugin: link        # if Tern is on PATH
link_service: install
curator_service: install
```

It prints the same list of steps as the wizard (on standard error), carries them out, and reports each. When everything asked for is so already it says so and does nothing. An answer that is not a value its name takes, a name that is no answer, or a combination that cannot be (lookup by id without a relay, the provider `openai` without a URL) is refused before anything is changed. With `--json` the steps and what failed are printed as JSON on standard output.

With a section (`know setup link --yes ...`) only that section's answers are accepted.

## What it will and will not do

- **It shows everything first.** Every file it writes (a short one with its content, a login service with the command it runs) and every command it runs, with the directory. What it cannot do for you is listed under "Left to you".
- **It keeps a copy of what it replaces.** A file that exists and is rewritten or deleted (`~/.know/config.yaml`, the checkout's `.env`, a login service's file) is first copied to `~/.know/backups/setup-<date>-<time>/`, and the list says where.
- **It restarts the compose stack only when you say so.** Attaching knowd to the link endpoint takes effect when the stack is recreated. That is a question of its own (`stack_restart` unattended), the step says `THIS RESTARTS THE COMPOSE STACK`, and it is done last. Without it the wizard changes `.env` and tells you the command.
- **A key is never shown and never written to the configuration.** The key of an inference service is typed without echo, or, with `--yes`, read from the environment variable `inference.key_env` names (default `KNOW_INFERENCE_KEY`). It goes to the key file, created with mode 0600, and nowhere else: not into `config.yaml`, not into the list of steps, not into `--json`. There is no flag for it, because a flag shows in the process list.
- **What it writes to knowd is in the list like everything else.** The wizard reads from knowd as the person `user.name` names (on a first run, as the name you just gave it), and writes only what the list says: the discovery default and what each way of being found shows, how requests to be linked are taken, and the starter types.
- **Login services are launchd agents on macOS and systemd user units on Linux.** Where neither is there (a system without systemd, a container, a login the systemd user manager does not manage), the wizard says which command to start from your own service manager.

## The sections

In the order the wizard goes through them. "Answers" are the names for `--yes`; as flags they are written with `-` (`--link-local-discovery off`).

### `identity`: who you are

`user.name` in `~/.know/config.yaml`: the person `user/<name>` that the `know` command and the web UI act as and that your agents work for. Nothing connects to knowd without it.

Answers: `user`.

### `daemon`: knowd

Whether knowd answers at `daemon.url`, and which compose services run. When it does not answer, the wizard offers to run `docker compose up -d` in the checkout; the container runtime has to be up first (`colima start`).

Answers: `daemon_start` (`on`: start the stack when knowd does not answer).

### `link`: the link endpoint

`know-link` connects this instance to others ([collaboration.md](collaboration.md)). The section covers three things.

**Installing it.** It is built from the checkout with `cargo install --path link --locked` (needs Rust). The wizard also offers this when the installed build is older than the checkout's source, and then says how the older one differs.

**Its reach.** With nothing turned on, the endpoint announces nothing and contacts no server: a peer reaches it at an address it was given. Each way of being found or reached is a separate choice:

| Choice | Answer | What it exposes |
| --- | --- | --- |
| Local network (mDNS) | `link_local_discovery` | `--local-discovery`: the instance's id and local addresses are announced to the network the machine is on, and it looks for peers there. Anyone on that network can see that a Know instance is there; peers there find it without being given an address. Without it the endpoint does on the local network only what knowd asks of it; `--check` says what it is doing right now and who asked. |
| Relays | `link_relays`: `none`, `public`, or URLs | The endpoint stays connected to relay servers (`public`: those of number 0, n0.computer). Whoever has the instance's id and its relay can dial it from anywhere. The relay's operator sees which instances talk, not what they say. |
| Lookup by id | `link_lookup` | The relay the instance is at is published under its id (at dns.iroh.link, run by number 0), and others are found the same way. Whoever has the id can find the instance and see that it is up. Needs a relay. |
| Port mapping | `link_port_mapping` | The router is asked (UPnP, PCP, NAT-PMP) to forward a UDP port from the internet to this machine, which makes it directly reachable from outside. |

The reach is passed as flags of `know-link run` by the login service, so changing it rewrites and restarts that service (`launchctl bootout`, then `bootstrap`). When no login service runs the endpoint, the wizard gives you the command line instead. Being reachable grants nothing: who may do what is decided by pairing and grants.

**Attaching knowd to it.** knowd takes the endpoint when the stack is started with `compose.link.yaml`, which mounts the endpoint's secret (`~/.know/link/knowd.secret`) into it. The wizard names that file in `COMPOSE_FILE` in the checkout's `.env`, keeping the other lines. It does so only once the endpoint has run or is about to be started as a service, because a runtime told to mount a file that is not there makes a directory in its place.

Answers: `link_install`, the four above, `link_attach`, `stack_restart`.

### `instance`: this instance's name

What other instances see this one called. Set with `know-link name <name>`; a running endpoint tells knowd.

Answers: `instance_name`.

### `discovery`: what this instance can be found by

Discovery is not access: being found lets someone see that this instance, a person or an agent exists and ask to be linked or to contact it; you still answer, and nothing is granted by it. Each way of being found is on or off by itself, and says what it shows.

| Way | Answers | What it is |
| --- | --- | --- |
| By address | `discovery_url`, `discovery_url_shows` | A `know://` address (`know instance url`) someone was given. On from the start. |
| By a linked instance | `discovery_linked`, `discovery_linked_shows` | The instances already linked with this one. On from the start, and the only one that shows your people by default. |
| On the local network | `discovery_mdns`, `discovery_mdns_shows` | knowd has the link endpoint announce this instance by mDNS to the network the machine is on. Anyone there can then see it. Off from the start. |
| Through a hub | `discovery_hub`, `discovery_hub_shows` | An instance you made a hub keeps a directory this one publishes its cards to. Off from the start. |

A `*_shows` answer is `nothing`, or `instance` (this instance's own card: its name, what it is for, how it takes requests to be linked), `people` (your people, so that someone can write to you by name) and `agents:none|listed|all`, separated by commas: `instance,people,agents:listed`. The wizard offers the four combinations that make sense; the answers take any of them.

Two more stand on their own: `discovery_browse_mdns` (this instance looks for others on the local network, which it can do without being found there) and `discovery_serves_hub` (it is itself a directory for the instances linked with it). Both off from the start.

`discovery_default` is what applies to an agent or person that was neither published nor hidden itself (`know discovery`): `hidden` or `listed`. It decides who the `agents:listed` of a way of being found means.

The local network is the one place where two settings meet: knowd asks the link endpoint to announce this instance, and the endpoint only does so when it is running. `--check` says when the method is on and no endpoint is up. The endpoint's own `--local-discovery` (the `link` section) decides what it does on its own, without knowd asking.

### `pairing`: how an instance becomes a peer

An invite or a short pairing code (`know invite`) links an instance straight away. This section is about one that asks without either: `pairing_requests` is `ask` (it waits for you, `know contacts`; from the start), `invite` (turned away, nothing recorded) or `auto`.

`auto` accepts whoever asks, without anyone being told. Every client that offers it says so, and this one makes it a `FAIL` line in `--check`; it has to say what such an instance gets, which is `pairing_auto_grant`: `nothing` (a peer that may do nothing until a grant of yours says otherwise, the safest of them), `contact` (its principals may start conversations with yours), `contact-and-tasks`, or `cleared` for no automatic grant at all, which `auto` cannot be turned on without.

`pairing_confirm` has a request to be linked confirmed with a code. knowd makes six digits for each request and shows them to you alone (`know contacts`); you give them to the person asking by another channel, their instance is linked once they have entered them, and until then it has no access. The digits are never sent to the requesting instance, so entering them is what proves the request comes from the person you were talking to. It is off from the start and worth turning on. Nothing is confirmed for an invite, a pairing code, or `auto`.


### `notifications`: notifications and hand-off

How a notification is shown when something arrives for you (`notify.backend`: `auto`, `terminal-notifier`, `osascript`, `busctl`, `command`, `none`; `notify.command` for a command of your own), and what starts an agent session for a message handed to a new one (`handoff.command`). Both are carried out by `know notify` and `know handoff --watch`, which have to be running: see `services`. It says so when the `know` on PATH is a build without those commands.

The section names the program `auto` comes down to, found as `know notify` finds it: in what launchd and the systemd user manager give a job (`/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`) and where Homebrew installs one (`/opt/homebrew/bin`, `/usr/local/bin`). That is the point: the notifier runs from a login service, which has neither your PATH nor your shell's, so `--check` reports what the service will use. When your shell has a `terminal-notifier` somewhere the service would not find, it says so instead of reporting it as the one in use. On Linux, `auto` comes down to `busctl`, which comes with systemd and sends the desktop's own notification over D-Bus: nothing to install.

An interactive harness needs a terminal, which the hand-off watcher's login service has none of. When Tern is installed the section offers a Tern tab: `handoff.command` becomes `tern new tab --cwd "$KNOW_HANDOFF_CWD" --keep-open -- /usr/bin/env KNOW_PROJECT="$KNOW_PROJECT" <omp>`, with both programs named by their paths. A Tern tab is started by Tern's own session daemon and gets nothing of the watcher's environment, so the directory and the project the hand-off names are handed to it by name; without them the session would start elsewhere, and the watcher, which waits for a session from that directory, would report the hand-off as failed.

Answers: `notify_backend`, `notify_command`, `handoff_command`.

### `curation`: turning notes into knowledge

Whether `know curate --watch` starts passes (`curation.enabled`), and when: after `curation.min_notes` pending notes, or once one has waited `curation.max_wait` ([notes.md](notes.md)).

Answers: `curation`, `curation_min_notes`, `curation_max_wait`.

### `inference`: what does the thinking

`inference.provider`. `omp`: a headless session of the omp harness on this machine; the wizard finds the harness and names it by its path in `inference.command`, because a login service has no `PATH` to find it on. `openai`: a service with an OpenAI-compatible API, which needs `inference.url` and `inference.model`, and a key if the service wants one. The key goes to the file `inference.key_file` names (the wizard offers `~/.know/inference.key`), created with mode 0600.

Answers: `inference_provider`, `inference_command`, `inference_url`, `inference_model`, `inference_key_file`. Unattended, the key is taken from the environment variable `inference.key_env` names when `inference_key_file` is given:

```sh
KNOW_INFERENCE_KEY="$(cat /run/secrets/inference)" know setup inference --yes \
  --inference-provider openai --inference-url https://inference.example/v1 \
  --inference-model some-model --inference-key-file ~/.know/inference.key
```

### `suggestions`: suggestions at prompt time

Whether the omp extension tells an agent about entries close to a prompt (`suggest.enabled`), and how close they have to be (`suggest.min_similarity`).

Answers: `suggestions`, `suggestions_min_similarity`.

### `types`: starter types

Defines the starter types knowd lacks (`component`, `decision`, `finding`, `how-to`, `fact`). A type of the same name that exists is left as it is. Listing them in a project's `types.use` is `know init` or `know types starter`, in that project.

Answers: `starter_types`.

### `extension`: the omp extension

Whether omp loads the Know extension in every session: `omp plugin link <checkout>/extension`, or `omp plugin uninstall @know/extension` to remove it.

Answers: `extension` (`link` or `remove`).

### `tern`: Tern command palette

From a checkout on macOS or Linux, with the Tern CLI on PATH and the Know daemon configured:

```sh
bun install --frozen-lockfile
bun run install:tern
```

This builds `dist/know`, links `~/.local/bin/know` to it without replacing an unrelated file there, and links and reloads this checkout's `tern/` directory through `know setup tern`. Keep the checkout, and run the command again to upgrade. If `know` is already on PATH, `know setup tern` alone links the plugin.

Open Tern's command palette (Cmd-K on macOS, Ctrl-Shift-P elsewhere) and choose **Open New Know Block**. It opens a native Know block to the right of the focused block, or in a new tab if no block is focused. The page commands in the Know group still open new tabs. For a remote block the command runs on that host, which needs `know` installed. This is independent of the omp extension and hand-off settings.

Use `know setup tern --yes --tern-plugin link` unattended, or `know setup tern --check` to check the link. A linked plugin follows the checkout; keep it in place. If you previously installed a copy, setup leaves it alone. To switch, review the copy, run `tern plugin remove know`, then link the plugin.

Answers: `tern_plugin` (`link` or `unlink`). Unlinking removes only the palette shortcuts.

### `services`: login services

The programs that are meant to run from login until logout: on macOS each as a launchd job in `~/Library/LaunchAgents/<label>.plist`, on Linux each as a systemd user unit `<label>.service` in the directory the systemd user manager reads the units of its user from (`~/.config/systemd/user`, unless the manager's own environment names another `XDG_CONFIG_HOME`).

| Service | Label | Runs | Answer |
| --- | --- | --- | --- |
| Link endpoint | `dev.know.link` | `know-link run` with the reach chosen in `link` | `link_service` |
| Curator | `dev.know.curate` | `know curate --watch` | `curator_service` |
| Notifier | `dev.know.notify` | `know notify` | `notify_service` |
| Hand-off watcher | `dev.know.handoff` | `know handoff --watch` | `handoff_service` |

Each answer is `install` or `remove`. A service that is there is rewritten and restarted only when its command changed. `--check` shows for each whether it is installed, loaded (enabled, under systemd) and running, and the command it runs; it also says when the link's service passes a flag the installed `know-link` does not have.

- **macOS.** Installing writes the plist and runs `launchctl bootstrap`; removing runs `launchctl bootout` and deletes the plist. The link endpoint logs to `~/Library/Logs/know-link.log`, the others to `know-curate.log`, `know-notify.log` and `know-handoff.log` beside it.
- **Linux.** Installing writes the unit, runs `systemctl --user daemon-reload` when the file changed, `systemctl --user enable` when it is not enabled, and `systemctl --user restart`; a unit that is there as it should be is only started when it was stopped. Removing runs `systemctl --user disable --now`, deletes the unit and reloads; with no systemd user manager to ask, removing is left to you, since deleting the file alone would leave what it started running. Each unit restarts its program whenever it stops (`Restart=always`). The hand-off watcher's unit has `KillMode=process`: systemd otherwise ends every process a unit started when the unit stops or is restarted, which would end the sessions the watcher started with it. The link endpoint and the curator are wanted by `default.target`, so they run whenever the systemd user manager does: from login to logout, or from boot with lingering (`loginctl enable-linger`). The notifier and the hand-off watcher are bound to `graphical-session.target`: they start and stop with the desktop, because without one there is nothing to show a notification on or open a terminal in. On a desktop that does not start that target, start them yourself. What each prints goes to the journal: `journalctl --user -u dev.know.notify`.

Because a login service has no `PATH` of yours, installing the curator names the omp harness by its path in `inference.command` (provider `omp`), and installing the hand-off watcher does the same for `handoff.command` when it is the bare `omp`. The notifier and the hand-off watcher are offered only when the `know` on PATH has those commands.

## What is not in it yet

Hubs themselves (`know hubs`, making a peer a hub of this instance) and what one principal shows (`know discovery publish`) are the CLI's, not the wizard's: the wizard sets the defaults and what each way of being found shows, and `--check` reports the hubs this instance uses.

## For contributors

The wizard is a list of sections (`cli/src/setup/sections.ts`). Adding a feature to it means:

1. what to read from the machine, in `probe` (`state.ts`);
2. the answers, in the table of `answers.ts` (the wizard's questions, the flags and the answers file all read that table);
3. a section in `sections.ts`: `check` (the lines of `--check`) and `ask` (the questions), added to `SECTIONS` where it belongs in the order;
4. a planner of the same id in `plan.ts`, which turns answers into steps without touching anything.

Everything the wizard reaches outside its own process goes through `Host` (`host.ts`). `cli/test/fake-host.ts` is a `Host` whose programs record what they were asked and remember its effect; `cli/test/setup.test.ts` builds plans against it and applies them.

```sh
docker run --rm -v "$PWD":/app -w /app oven/bun:1 bun test cli/test/setup.test.ts
```

To try the wizard by hand without changing this machine, `cli/test/setup-sandbox.ts` runs it against that fake machine under a directory of your choosing, with a real knowd:

```sh
KNOW_URL=ws://127.0.0.1:7642/ws bun cli/test/setup-sandbox.ts /tmp/know-box          # the wizard
KNOW_URL=ws://127.0.0.1:7642/ws bun cli/test/setup-sandbox.ts /tmp/know-box --check
cat /tmp/know-box/commands.log                                                       # what it would have run
```

Use a scratch knowd for it: what the wizard asks knowd to change (discovery, pairing, the starter types) is real there.
