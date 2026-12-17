# Contributing

Issues and pull requests are welcome, and unsupported. This is one person's project: there is no team, no triage rotation, no release schedule and no promise that anything will be looked at in any particular time. Nothing here is a security contact — see [docs/security.md](docs/security.md) for what that means in practice.

If you are changing more than a line, say what you are after in an issue first, so that neither of us spends a day on a direction the other would not take.

## Running it from source

```sh
git clone <this repository> Know
cd Know
colima start                       # or any Docker engine with compose
docker compose up -d --build       # db (Postgres + pgvector), ollama, knowd on 127.0.0.1:7575
bun install                        # workspaces: protocol, config, daemon, extension, cli, web
bun run build:cli                  # dist/know
```

Use **bun 1.4 or newer**. `bun.lock` here is `lockfileVersion: 2`, which bun 1.4.0 introduced; an older bun rewrites it to version 1 on every `bun install`, dropping entries and moving versions, which leaves the checkout dirty and the build unpinned. If you cannot upgrade, build in a container (`oven/bun:1`, bun 1.4.5 when this was written) or `git checkout bun.lock` after installing and know that your build is not what the lockfile pins.

Rust is needed only for `know-link` (`link/`), the transport endpoint that links instances: edition 2024, rust-version 1.91.

Rebuilding after a change:

| Changed | Run |
| --- | --- |
| `daemon/`, `protocol/`, `web/` | `docker compose up -d --build knowd` |
| `cli/`, `config/` | `bun run build:cli` |
| `extension/` | nothing; it is loaded from source — restart the omp session |
| `link/` | `cargo install --path link --locked`, then restart the endpoint |

Logs: `docker compose logs -f knowd`.

### The daemon outside the container

knowd needs `DATABASE_URL`. `PORT` (7575), `EMBED_URL` (`http://127.0.0.1:11434`), `EMBED_MODEL` (`nomic-embed-text`), `WEB_DIR` (`web/dist`) and `KNOW_DB_POOL` are optional. `compose.yaml` publishes neither the Postgres nor the Ollama port, so make a database reachable yourself — a compose override adding a `ports:` mapping to `db` is the usual way. Then:

```sh
docker compose stop knowd
bun run build:web
DATABASE_URL=postgres://know:know@127.0.0.1:5432/know bun daemon/src/main.ts
```

Set `KNOW_DB_POOL` (3 is plenty) when a second daemon shares one Postgres; without it each one takes bun's default of 10 connections. Without a reachable `EMBED_URL` the daemon runs and only search by meaning is unavailable.

Web UI with hot reload, against a knowd already on 7575 (Vite proxies `/ws` to it):

```sh
bun run --cwd web dev
```

## The checks

What exists:

```sh
bunx tsc --noEmit            # protocol, config, daemon, extension, cli, scripts
bunx tsc --noEmit -p web     # the web UI
bun test cli/test            # CLI argument parsing, the setup wizard and a curation pass (29 tests)
bun run test:updater         # `know update` end to end, against a signed release served on loopback
cargo test --manifest-path link/Cargo.toml   # the link endpoint (59 tests, 4 of them ignored)
DATABASE_URL=postgres://know:know@127.0.0.1:5432/postgres bun daemon/test/run.mjs   # the daemon suites
```

`bun run typecheck` runs the first two. The CLI tests run the setup wizard against a fake machine (`cli/test/fake-host.ts`) and a curation pass against a stand-in knowd, in a temporary directory: they touch neither your `~/.know` nor a live daemon.

`daemon/test/run.mjs` is the daemon's own suite and the one command to run it. Each suite boots the daemons it needs from the working tree, each on a database it creates in the Postgres `DATABASE_URL` names and drops again (`know_t_<run>_<suite>_<letter>`, where `<run>` is the time this run began and four random characters, so several agents can run the suites against one Postgres at the same time; the ports are a block the run binds for itself before its daemons take them, and `KNOW_TEST_RUN`, `KNOW_TEST_DB_PREFIX` and `KNOW_TEST_PORT` pin any of it where that is wanted), and attaches a stand-in for `know-link` to each; `LINK=real` runs them over real endpoints instead, which needs `cargo build --release` in `link/`. A run drops its own databases however it ends, and sweeps harness databases of runs that began over a day ago, which a run killed outright leaves behind; it can match nothing but a dated `know_t_` name, and the databases of a pinned run are marked `know_t_pin_<run>_…`, so a pinned run and anybody's own database are left alone. A pinned `KNOW_TEST_DB_PREFIX` and a pinned `KNOW_TEST_RUN` are folded to lower case, as Postgres folds the name a database is created under, and an upper-case one would otherwise create `know_t_pin_ci7_…` and drop `know_t_pin_CI7_%`. A prefix is refused where the end-of-run drop of `<prefix>_%` would reach databases the run did not make: `know`, `know_t`, which every run's own databases are named under, or anything the `DATABASE_URL` database's own name begins with. Nothing of an instance in use is touched, and Ollama is not needed: none of these checks uses semantic search. What it runs, with what each counts when it passes:

| suite | checks | what it covers |
| --- | --- | --- |
| `people` | 148 | addresses, person keys, one conversation over a person's instances, the inbox, blocks, notifications, hand-offs |
| `finding` | 105 | what an instance is found by, cards, the local network, hubs, pairing codes, introductions |
| `confirm` | 66 | the one-way confirmation code, in both orders |
| `names` | 24 | a bare `@name` across instances, and how an instance is named in an address |
| `limits` | 43 | the caps on an entry's text, locally and carried from a linked instance, and `message.remove` across two instances |
| `harden` | 23 | `auto` with no grant, the pairing rate limit, `accepted_by`, how a request is answered by hand, the client protocol door |
| `decline` | 6 | a declined request told to an asker that was away |
| `board` | 56 | open tasks taken from another instance: the `claim` grant, list, read, claim, give back, the ready announcements, an instance held as `mine`, an older peer |
| `checks` | 76 | the single-daemon check scripts beside it: `tasks` (42), `workers` (26), `update` (8) |
| `compat` | 40 | this working tree against the baseline tag `peer-protocol-1`, both ways |
| `timing` | 14 | two writes decided before a round trip, landing after something newer: a removed peer whose identity answer arrives late, and another instance's acceptance timed into this one's own request while digits are owed |
| `harness` | 14 | the harness's own rules: what a pinned database prefix or run tag may name, how far a drop reaches, and what the stale sweep may drop |

`bun daemon/test/run.mjs people finding` runs only those. `compat` is left out unless it is named or `KNOW_TEST_COMPAT=1` is set: it makes a working tree of the tag and installs its dependencies first. `timing` holds an answer at the stand-in endpoint rather than sleeping, so it passes nothing under `LINK=real` and says so. `daemon/test/desk.check.ts` (117 checks) is not in the runner and not in CI: it needs four daemons each with a real `know-link` endpoint on the local network; its head says how to run it.

The web UI and the extension have no tests. They are checked by typechecking and by running the stack: bring knowd up, use the CLI or the web UI against it, and watch the logs. `know setup --check` reports the state of a machine without changing it.

New tests are worth writing where a mistake would be silent and a test would be deterministic — argument parsing, the wizard's plan, the link endpoint's state handling. Tests that assert wiring, echo source text, or need a live stack are not.

## Style

- **Tabs**, in TypeScript and in Rust. `link/rustfmt.toml` sets `hard_tabs` and `max_width = 140`; the TypeScript follows the same width.
- **TypeScript is strict**, with `noUncheckedIndexedAccess` and `verbatimModuleSyntax`. Imports of local files carry the `.ts` extension.
- **The protocol is the contract.** `protocol/index.ts` defines every request, result and push; the daemon, the CLI, the web UI and the extension all read it. Change it there first, then follow the typechecker. [docs/architecture.md](docs/architecture.md) describes what a new operation touches.
- **Interfaces stay backward compatible.** A new op, a new optional field, a new push kind and a new capability cost nothing. Removing or renaming a field or an op, changing what one means, tightening validation of something already accepted, a new required field, and a new value in a set the other side validates all break a party that is behind: they need a bump of `CLIENT_PROTOCOL` or `PEER_PROTOCOL`, a capability for the new behaviour, and the old behaviour kept where it can be. Every interface has to go on speaking `COMPAT_WINDOW` versions back, and a guard in `protocol/index.ts` fails the build when a minimum rises past that. [docs/architecture.md](docs/architecture.md#compatibility) is the rule in full.
- **Migrations are append-only.** `daemon/migrations/NNN_name.sql`, applied once each in name order at startup. Never edit one that has shipped.
- **Comments say why, not what.** The ones in this codebase explain the decision a reader would otherwise have to reconstruct — what a lock serialises, what a default protects against. Doc comments on exported things state what the thing does and what it costs.
- **Prose, in documentation and in user-facing strings, is plain and concrete.** Say what a thing does, what it does not do, and what it costs. No marketing, no superlatives, no emoji, no invented numbers, no claims the code does not support. Error messages say what went wrong and what to do about it.
- **British spelling** in prose, as the existing documents use it.

## Pull requests

- One change per pull request, with the reason in the description.
- Run the checks above before opening it, and say which ones you ran.
- If you changed behaviour someone could be relying on, change the documentation in the same pull request. [docs/index.md](docs/index.md) says which page covers what.
- Keep commit subjects in the style already in the log: lowercase scope and an imperative sentence (`fix(cli): ignore BUN_OPTIONS the compiled binary leaks into its arguments`).
