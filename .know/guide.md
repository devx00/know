# Conventions for agents working on Know

Agents working in this repository read this file at the beginning of a session, after the
conventions of the person who started them (`~/.know/guide.md`). It is committed; `know guide`
shows what agents are given, and CONTRIBUTING.md is the long form of everything below.

## Never touch what is running

- The instance on `127.0.0.1:7575` and the directory `~/.know` are the person's live Know. Never
  point a check, a migration or a test at either, and never run `know config set --global` or
  `know init` against them to try something out.
- Run against a scratch daemon of your own instead, on a scratch database that nothing else uses.

## Scratch daemons, one per worker

Derive both the port and the database name from your worker number N (`KNOW_WORK_INDEX`; 0 if you
have none), so that two workers never share either:

- port `7700 + N` (worker 1 is 7701), database `know_w<N>` (worker 1 is `know_w1`).
- Start it in the `oven/bun:1` image when the host has no bun, with `-e KNOW_DB_POOL=3` so that
  several daemons can share one Postgres, and `-e EMBED_URL=http://ollama:11434 -e
  EMBED_MODEL=nomic-embed-text`.
- Remove the container and drop the database when you are done; the check scripts never delete
  what they create.

## Tools

- bun 1.4 or newer. An older bun rewrites `bun.lock` to version 1 and leaves the checkout dirty;
  use the `oven/bun:1` image when the host's bun is older.
- Rust is needed only for `link/` (edition 2024, rust-version 1.91).

## The checks to run

Run the ones your change touches, and say which you ran:

- `bunx tsc --noEmit` and `bunx tsc --noEmit -p web` — always.
- `bun test cli/test` — anything under `cli/` or `config/`.
- `cargo fmt --check --manifest-path link/Cargo.toml`, `cargo clippy --manifest-path
  link/Cargo.toml --all-targets -- -D warnings` and `cargo test --manifest-path link/Cargo.toml` —
  anything under `link/`.
- The scripts under `daemon/test/` against your own scratch daemon (`KNOWD=ws://127.0.0.1:<your
  port>/ws bun daemon/test/<name>.check.ts`) — anything that touches tasks, entries or the desk.
  Each script's head says what it needs. `daemon/test/tasks.check.ts` must stay green.
- The daemon's suites (`bun daemon/test/run.mjs`, CONTRIBUTING.md) share one Postgres with every
  other agent on this machine: set `KNOW_TEST_DB_PREFIX` and `KNOW_TEST_PORT` to values of your
  own, or another agent's run will look like your failure.

## Before you hand a task over, or say a review passed

Most rounds this project has lost went to the same few misses. Do these, and say in the hand-over
that you did:

- Use realistic data. A page, a list or a feed is checked with more than a screenful and more
  than one page of results, never against an empty daemon.
- Go through the command or the page a person would use (`know …`, the browser), not an op sent
  by hand or a session you declared yourself. Any command a message tells someone to run: run it.
- Look at a UI change: screenshots at 1280, 900 and 420 wide, light and dark. Measuring heights
  and attributes does not show that it has no colours.
- Prove each new check: remove the one line it guards and watch it fail, then put the line back.
  A check that passes without the fix tests nothing.
- A rule added for one state: check the other states too (off as well as on, absent as well as
  present, an older peer or client, nothing granted).
- After a fix round or a rebase, run everything again, not only what the finding named. A rebase
  has silently dropped changes here more than once.
- Search for a thing itself, not for the spellings you expect; and when a search comes back
  empty, make sure the tool could have matched.
- A push to a pull request branch gets a note on its task in the same turn: the head, what was
  reviewed, what was run.

## Changing the daemon

- Migrations are append-only: `daemon/migrations/NNN_name.sql`, numbered above the highest one
  present. Never edit a migration that has been pushed; add another.
- Protocol changes are additive. A new op, a new optional field, a new push kind and a new
  capability cost nothing; removing or renaming anything, changing what a field means, tightening
  validation, a new required field and a new value in a set the other side validates all need a
  version bump and the old behaviour kept. docs/architecture.md, "Compatibility", is the rule.
- `protocol/index.ts` is the contract: change it first, then follow the typechecker.

## Style

Tabs; strict TypeScript with no `any`; comments say why, not what; British spelling; plain
concrete prose with no marketing and no invented numbers. One change per pull request, with the
reason in its description, and commit subjects like `fix(cli): ...`.

The repository is public. Fixtures, examples, tests and docs use invented people, projects and
machines only (`sam`, `dana`, `pat`, `api`, `webapp`, `infra`, `laptop`, `acme`), and nothing
themed on money (nothing about invoices, billing or payments in examples): never a real
person's name or handle, a real machine or host name, a home path or an address. A reviewer sends
back a branch that has one.

## Committing

- Commit as the identity this repository is configured with; never set `user.name` or
  `user.email` for a commit, and never commit as someone else.
- Work on a branch, never on master: this project integrates by pull request (`work.integration:
  pr` in `.know/config.yaml`), so a branch is pushed and a pull request opened for review. Nothing
  is pushed to master directly and master's history is never rewritten.
