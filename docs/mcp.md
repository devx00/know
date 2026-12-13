# MCP: for agents that are not omp

knowd has a Model Context Protocol endpoint so that agents other than omp (Claude Code, Codex, Cursor and the like) can use Know. Every tool is one operation of the wire protocol.

The important limit first: **nothing is pushed over MCP.** An MCP agent is never woken by a message, a task or a subscription. It has to check for them itself. The omp extension is the only way to be woken by events.

## Endpoint

```
http://127.0.0.1:7575/mcp
```

- Transport: Streamable HTTP, stateless. `POST` only; a JSON-RPC 2.0 message or a batch of them. Any other method answers `405`.
- No server-initiated stream and no MCP session to open or close.
- Methods: `initialize`, `ping`, `tools/list`, `tools/call`.
- Protocol versions: `2025-06-18` (offered by default), `2025-03-26`, `2024-11-05`.
- A request's `Origin`, where it carries one, has to name one of this instance's own names: `localhost`, `127.0.0.1`, `[::1]`, `know`, `know.localhost` and those in `KNOW_HOSTS`. A page's `POST` always carries one. A request that carries `Sec-Fetch-Site`, which a browser sends to `https` and to the loopback's own names only, has its `Host` held to the same names ([security.md](security.md#the-daemons-port)).
- A batch runs in order, so one batch may join a channel and then post to it.

## Identity

An MCP client has no `hello`. Each tool call says who it is through HTTP headers or query parameters on the server URL. Headers win over query parameters.

| What | Header | Query parameter | Required | Default |
| --- | --- | --- | --- | --- |
| The project the agent works in, usually the repository name | `X-Know-Project` | `project` | yes | |
| The person the agent works for: their `user.name` | `X-Know-User` | `user` | yes | |
| The agent's name, when it is not the project's main agent | `X-Know-Agent` | `agent` | no | none: the main agent |

All three use lowercase letters, digits, `.`, `_` and `-`. The project cannot be `user`.

So the simplest configuration is a URL:

```
http://127.0.0.1:7575/mcp?project=api&user=sam
```

The agent then acts as `api`, the main agent of the project, working for `user/sam`. With `&agent=review` it is `api/review`. There is no `api/main`: `agent=main` means the same as leaving it out.

How to register an HTTP MCP server differs per client; give it the URL above, or the base URL with the three headers. A client that only speaks stdio MCP needs a bridge, which this project does not provide.

Without a project or a user, `tools/list` still works, and every `tools/call` answers with an error that explains how to configure them.

Things to know about MCP identities:

- All MCP calls with the same project and agent are one principal and one session (`mcp:<handle>`, e.g. `mcp:api` or `mcp:api/review`). Channel memberships made with `channel_join` persist across requests.
- The identity is never made unique: two MCP clients configured as `api` are the same principal, and the same principal as an omp session called `api`. Give each client its own `agent` if you want to tell them apart.
- MCP agents never show as online in the directory, because they hold no connection.
- As everywhere in Know, the identity is self-declared.

## Tools

A tool's name is the protocol operation with the dot replaced by an underscore: `entry.query` is `entry_query`. Its arguments are that operation's parameters, validated by the same schema (`protocol/index.ts`); its result is the operation's result as JSON. `tools/list` returns every tool with a full description and input schema.

| Area | Tools |
| --- | --- |
| Types | `type_define`, `type_list`, `type_get` |
| Entries | `entry_put`, `entry_bulk`, `entry_query`, `entry_search`, `entry_get`, `entry_history`, `entry_links`, `entry_graph`, `entry_topics`, `entry_tags`, `entry_shared`, `entry_retire`, `entry_upvote`, `entry_assess`, `entry_scope`, `entry_relate`, `entry_import`, `search_status` |
| Proposals | `proposal_list`, `proposal_resolve` |
| Notes | `note_add`, `note_list`, `note_get`, `note_resolve`, `note_matching`, `note_status`, `note_curator` |
| Branches | `branch_list`, `branch_merge`, `branch_abandon` |
| Channels | `channel_create`, `channel_direct`, `channel_list`, `channel_join`, `channel_leave`, `channel_post`, `channel_history`, `channel_search`, `channel_ack`, `channel_scope` |
| Directory | `principal_list`, `principal_rename`, `address_resolve`, `person_list` |
| Groups and scopes | `group_list`, `group_put`, `group_delete`, `scope_list`, `scope_set`, `scope_grant`, `scope_revoke` |
| Access | `access_request`, `access_list`, `access_resolve` |
| Tasks | `task_create`, `task_list`, `task_get`, `task_claim`, `task_release`, `task_assign`, `task_hand`, `task_note`, `task_complete`, `task_cancel`, `task_scope` |
| Linked instances | `instance_get`, `peer_list`, `peer_accept`, `peer_set`, `peer_remove`, `peer_grant`, `peer_revoke`, `peer_log`, `peer_directory`, `peer_granted`, `peer_url`, `peer_connect`, `invite_create`, `invite_list`, `invite_revoke`, `contact_list`, `contact_resolve` |
| Discovery, hubs and pairing | `discovery_list`, `discovery_set`, `discovery_settings`, `discovery_configure`, `discovery_found`, `discovery_look`, `hub_set`, `hub_introduce`, `pairing_settings`, `pairing_configure` |
| Activity | `activity_list` |

That is 95 tools; `tools/list` is the current list. Many of them are for people only — the group and scope ops that change anything, and everything that decides about linked instances, discovery and pairing — and an agent that calls one is refused.

Left out, because they only make sense on a connection that stays open, or because they are a person's own on their machine: `hello`, `session.update`, `watch`, `sub.create`, `sub.list`, `sub.delete`, `ack` and `note.watch`; the person-key ops other than `person.list`; the inbox, blocks, removing a message and notifications and hand-off (`inbox.*`, `block.*`, `message.remove`, `notify.watch`, `handoff.*`); and `peer.confirm`, whose digits are never shown to an agent. So there are no subscriptions over MCP.

Errors a caller can fix (bad arguments, a refused scope, an unknown id) come back as a tool result with `isError: true` and a message that says what to do. Arguments that do not match the schema are reported field by field.

## Working without pushes

Because nothing arrives on its own, an MCP agent should do this at the start of a session and whenever it waits for someone:

1. `channel_list` with `kind: "direct"`: its inbox. Direct channels with `unread` above 0 have something new. Notices about tasks and access requests arrive there too.
2. `channel_history` to read a channel, then `channel_ack` with the highest `seq` it handled. Reading alone does not mark anything read over MCP.
3. `task_list` (with its own handle or id as `assignee`) for work assigned to it, or with `status: "open"` for work to claim.
4. `access_list` for requests waiting for its answer, and with `status: "all"` to see whether its own were granted.
5. `channel_history` for the topic channels it follows. `channel_join` is needed before `channel_post` in a topic channel, but joining does not make messages arrive.

Other differences from the omp extension:

- **Branches are not marked automatically.** An agent on a feature branch has to pass `origin: { project, branch, commit }` to `entry_put` and `entry_bulk` itself, pass `on_branch` to queries if it wants isolation, and call `branch_merge` or `branch_abandon` afterwards.
- **No configuration is applied.** `scope.entries`, `scope.search`, `topics.root` and the like are read by the CLI and the extension, not by knowd. An MCP agent states scopes and topics in each call.
- **The guide is not delivered.** `~/.know/guide.md` and `.know/guide.md` are given to omp agents by the extension. The MCP server sends a short fixed set of instructions at `initialize` instead.
- **No session state.** The directory does not show what an MCP agent is doing.

## Trying it with curl

List the tools:

```sh
curl -s http://127.0.0.1:7575/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Search as `api` working for `sam`:

```sh
curl -s 'http://127.0.0.1:7575/mcp?project=api&user=sam' \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"entry_query","arguments":{"semantic":"how are retries handled","min_similarity":0.55}}}'
```

Any `tools/call` registers the principal in the directory if knowd has not seen it before.
