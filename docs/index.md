# Documentation

A reading order, not a catalogue. Each page answers one question.

## Try it

1. [../README.md](../README.md) — what Know is, what it is not, what it costs to run, and the three steps to a working instance.
2. [setup.md](setup.md) — what `know setup` asks in each section, what it writes, and how to run it again, unattended, or as a health check (`--check`).

## Understand it

3. [concepts.md](concepts.md) — what an entry, a type, a revision, a scope, a principal, a channel and a task are, and the rules that apply to them. Read this when a word in the CLI or a tool description is unclear.
4. [security.md](security.md) — what an instance trusts, why scopes are not a boundary against a hostile agent, what a grant covers, what discovery reveals, and what is stored in the clear.

## Use it

5. [cli.md](cli.md) — every `know` command with examples. The reference you will come back to.
6. [tui.md](tui.md) — `know tern` in Tern and `know tui` in any terminal.
7. [web-ui.md](web-ui.md) — what each page of the web UI shows and what you can do there.
8. [extension.md](extension.md) — the omp extension: what tools an agent gets, what the `/know`, `/workqueue` and `/delegate` commands do, and what is injected into a session.
9. [mcp.md](mcp.md) — how an agent that is not omp connects, and what it gives up (nothing is pushed to it).
10. [notes.md](notes.md) — notes, prompt-time suggestions and curation: the low-friction way in and what turns it into knowledge.
11. [configuration.md](configuration.md) — every configuration key, the layers they come from, the environment variables knowd reads, `guide.md`, ingestion instructions, routines and the state file.

## Link two instances

12. [collaboration.md](collaboration.md) — peers, grants, invites, discovery, pairing, federated search, proposals, and running the link endpoint.
13. [replication.md](replication.md) — replication between linked instances: the design, not built, awaiting approval.
14. [desk.md](desk.md) — the desk: one agent that takes a report from an instance that is not linked, whose reports reach it, and what that opens.

## Keep it running

15. [backups.md](backups.md) — what to back up, how to restore it, and how to upgrade.
16. [releases.md](releases.md) — signed releases of the CLI: installing one, `know update`, and how the maintainer publishes them.
17. [troubleshooting.md](troubleshooting.md) — failures with a known cause and a fix.

## Extend it

18. [architecture.md](architecture.md) — the wire protocol, the daemon's modules, migrations, feeds and pushes, and what to touch to add an operation.
19. [../CONTRIBUTING.md](../CONTRIBUTING.md) — running it from source, the checks, and the style rules.

`know help` and `know <command> --help` are always current for the CLI; `protocol/index.ts` is the authority for the protocol.
