# Troubleshooting

Failures with a known cause. Everything here has been seen or can be traced to the code that produces it; if your symptom is not here, `docker compose logs -f knowd` and `know status` are the two places to look first.

## `know` says "There is no command `--preload=…`" (or another flag)

**Cause.** A `know` binary compiled by bun 1.2.15 through 1.3.6 hands the words of the `BUN_OPTIONS` environment variable to its own `process.argv` instead of acting on them. Under a harness that exports something like `BUN_OPTIONS=--preload=…`, every `know` invocation reads that as its command. (bun 1.2.14 and older ignore the variable in a compiled binary; 1.3.7 and newer act on it and keep it out of `argv`.)

**Fix.** Rebuild the CLI from the current tree, which drops the words `BUN_OPTIONS` contributed (`cli/src/args.ts`, `commandLine`):

```sh
bun run build:cli
```

Until then, `env -u BUN_OPTIONS know …` works, as does unsetting it in the shell that runs `know`.

**Related.** The bun version matters elsewhere too: build with bun 1.4 or newer. `bun.lock` here is `lockfileVersion: 2`, which bun 1.4.0 introduced; a bun older than that rewrites it to version 1 on `bun install`, dropping entries and moving versions, so the checkout goes dirty and the binary you build is not what the lockfile pins.

## `Cannot reach knowd at ws://127.0.0.1:7575/ws`

The CLI prints this with the reason: the connection was refused or dropped, or no answer within 5 seconds. Exit code 2.

**Causes and fixes, in the order worth checking.**

1. The stack is not running. `docker compose ps`; `docker compose up -d`. If the container runtime itself is down (`colima status`), start it first.
2. knowd is up but failed to start properly — most often it could not reach Postgres, or a migration failed. `docker compose logs knowd`. Migrations run inside one transaction at startup, so a failure leaves the schema as it was.
3. The CLI is pointed somewhere else. `know config get daemon.url`, and check whether `KNOW_URL` is set in the environment. `know config set daemon.url <url>` fixes it.
4. The port is published differently than the CLI expects. `compose.yaml` publishes `127.0.0.1:7575:7575`; a local override or a second stack can take the port.

`curl http://127.0.0.1:7575/healthz` answering `ok` tells you the daemon itself is fine and the problem is in the client's configuration.

## Search by meaning is unavailable

`know status` reports the state of search by meaning separately from the connection. When it says it is unavailable, knowd cannot reach the embedding service or the model is not there yet.

- **First start.** knowd downloads `nomic-embed-text` into the `ollama` volume on first use. It is 274 MB; until it has arrived, exact search (`know search --exact`) and everything else work.
- **Ollama is not running**, or `EMBED_URL` points at nothing. knowd does not wait for it by design: without it, everything but search by meaning works.
- **A different model.** The schema fixes the embedding column at 768 dimensions. `EMBED_MODEL` can only be another 768-dimension model; a model of a different size makes every insert of an embedding fail.

## Another instance is not found on the local network

**Cause.** mDNS announcements are multicast, which routers do not pass on. Two machines on different network segments, on different VLANs, or one of them on a VPN that captures the interface, do not hear each other. The link endpoint also never announces or accepts public addresses for this: only private, loopback-free, routable-on-this-network ones (`link/src/net.rs`, `is_local`).

**Fix.** Put both machines on the same network segment, or stop relying on the local network: hand over an address instead (`know instance url`, then `know peers` on the other side), which is the `url` discovery method and is on by default.

**Check what is actually on.** `know-link status` says what the endpoint does right now; `know discovery` says what this instance shows. Local discovery is off until someone turns it on, both in the endpoint's own configuration and in `discovery.mdns`.

## macOS: the link endpoint reaches nothing on the local network

**Cause.** macOS asks once whether a program may reach devices on the local network, and a program reaches nothing until that has been allowed. The prompt belongs to whatever was running at the time, so a `know-link` started by `launchd` as a login service may ask in a context nobody saw. Whether you meet it at all depends on the machine: since macOS 15.5 an administrator can exempt whole subnets from the permission (`com.apple.network.local-network`, Apple TN3179), and on such a machine nothing is ever asked.

**Fix.** Allow Know's link endpoint under System Settings → Privacy & Security → Local Network, then restart it:

```sh
launchctl kickstart -k gui/$(id -u)/dev.know.link
```

Its log is `~/Library/Logs/know-link.log` with the plist from `link/macos/dev.know.link.plist`.

## Postgres: `sorry, too many clients already`

**Cause.** Each daemon holds a connection pool; bun's default is 10. Several daemons against one Postgres server — a second instance for testing, a daemon run from source beside the compose one — exhaust `max_connections`.

**Fix.** Cap each daemon's pool with `KNOW_DB_POOL` (`daemon/src/db.ts`):

```sh
# knowd needs bun 1.4 or newer; it refuses to start on older ones (uuid[] columns are read wrongly).
KNOW_DB_POOL=3 DATABASE_URL=postgres://know:know@127.0.0.1:5432/know bun daemon/src/main.ts
```

In compose, add it to the `knowd` service's `environment`. Raising `max_connections` on the server works too, at the cost of memory per connection.

## knowd starts but the link endpoint is not attached

`know status` prints an instance line near the end: whether the link endpoint is attached. If it is not:

- `know-link run` has to have run at least once, which is what creates `~/.know/link/knowd.secret`;
- knowd has to be started with `compose.link.yaml` on top of `compose.yaml`, which mounts that file into the container as `KNOW_LINK_SECRET_FILE`. If you started knowd without it while the file did not exist, the runtime created a **directory** in its place — remove that directory, run `know-link run` once, then bring knowd up again.

`know setup link` and `know setup --check` do these checks for you.

## An agent session shows up as `<project>/2`, or as `<project>/main-2`

Not a failure. A second session in the same repository that asks for an exclusive identity gets the next free handle: `accounts/2`, `accounts/3` for a project's main agent, `accounts/review-2` for another. `know agents` lists them; `know agents rename` renames one.

A handle of the form `accounts/main-2` is from an older client: before handles dropped `/main`, a main agent was `accounts/main` and its second session `accounts/main-2`. Such sessions keep working and keep their handle until they reconnect.
