# Plan: addressing, user messaging, discovery, peering, TUI, setup

Status: in progress. The person's requirements are quoted; decisions and phases follow. Each phase records what was built in `docs/collaboration.md` or the doc of its area.

## Requirements (verbatim)

> **Messaging:** A message should be able to be sent to: `@user`, `@user:instance`, `@user:instance/agent`, `@uuid`, `@agent`. When a message is sent to a user it should get distributed to all instances that are known about for that user. When a message arrives at an instance it should notify the user through whatever means are configured. Ideally it will be through some integration with omp/tern/[other utility]. The user should be given the options to respond, reject/ignore and optionally block sender for [some] amount of time, send to agent (either existing or new session) and including an optional additional prompt.
>
> **Discovery:** Agents/Users/Instances should be discoverable in the following ways (some off by default): URL, Peer/Collab Server, Linked Instance, mDNS/Bonjour. Discovery is distinct from pairing. Just because a user/agent/instance are discoverable does not mean they are necessarily open to interaction.
>
> **Peering:** Pairing Key (either manually entered or delivered alongside a url as a param). Request (triggers a prompt for the user to approve and depending on configuration may require a PIN exchanged out-of-band to confirm correct destination. An instance/agent may be configured to auto accept pairings but this should be discouraged since it is a security risk).
>
> **TUI:** a TUI at feature parity with the web interface.
>
> A configuration wizard that can optionally be run at install time to select which features/options are enabled and configured.

## Decisions

- **Agent handles.** A project's main agent is addressed by the project alone (`know`); any other agent of the project has a secondary identifier (`know/reviewer`). There is no `/main`.
- **Address grammar.** One form everywhere a recipient or principal is named, replacing `handle@instance`:
  - `@<user>`: a person, wherever they are.
  - `@<user>:<instance>`: that person at one instance.
  - `@<user>:<instance>/<project>[/<name>]`: an agent of that person on that instance.
  - `@<project>[/<name>]`: an agent on this instance.
  - `@<uuid>`: any principal by id.
  People's names and project names share one namespace on an instance, so `@<name>` is unambiguous. The old forms, `<project>/main` included, keep resolving. Instances are named by the name this instance knows them under.
- **A person is one identity across instances**, proven by a person key (planned since the first design, not built): each instance a person owns holds a certificate signed by that key, so "the instances known for a user" is a checked fact, for one's own user and for other people's.
- **A message to a person** is delivered to every instance known for them and is one conversation: same channel and message ids everywhere, read on one is read on all (as far as instances are reachable), an answer from any of them is the person's answer.
- **Arrival is an inbox item** with a state (new, answered, dismissed, handed to an agent) and the actions the requirement lists. Notification backends are pluggable and configured; the inbox itself lives in knowd and is shown by web, TUI and CLI.
- **Blocks** are per sender (principal, person or instance), with an optional end time; a blocked sender's messages are refused at the door and logged.
- **Discovery and access are separate settings**, per method: URL (always possible: an address grants nothing), linked instance (exists), mDNS (off by default), collab server / hub (off by default). What is discoverable is a card; interacting still needs pairing and a grant.
- **Pairing**: by key (the invite token, also enterable by hand as a short code), or by request with approval; a request can require a short confirmation code both people compare out of band, derived from both instances' keys. Auto-accept exists per instance or agent, off by default, and is called a risk wherever it is offered.
- **TUI** is part of the `know` command (`know tui`), sharing the client and formatting code, with the same views as the web UI.
- **Setup wizard** is `know setup`: identity, link reach, discovery methods, pairing policy, notifications, curation and inference, each skippable, re-runnable, and writing ordinary configuration.

## Phases

1. **Addressing and person identity** (knowd, link): the grammar; person keys and instance certificates; resolving a person to their instances.
2. **User messaging** (knowd): fan-out to a person's instances, shared read state, the inbox and its actions, blocks.
3. **Notifications and hand-off** (host side): backends (terminal harness, system notification, command hook), "send to agent" into an existing session or a new one with an optional prompt.
4. **Discovery** (knowd, link): per-method settings and cards; mDNS; hub directory. Built in knowd: `daemon/src/discovery.ts`, migration `022_discovery.sql`, peer op `peer.cards` and the hub ops; see "Discovery and pairing as built" in `collaboration.md`.
5. **Peering** (knowd, link, clients): short pairing codes; request with approval and confirmation code; auto-accept. Built in knowd (same section); the clients are phase 6.
6. **Clients**: web, CLI and extension for 1 to 5.
7. **TUI** (starts at once against today's protocol, follows the phases).
8. **Setup wizard** (starts at once, grows with the phases).
