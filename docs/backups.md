# Backups and upgrades

Know keeps its knowledge in one Postgres database and its machine-local identity and configuration in `~/.know/`. Back up both; they cost different things to lose.

## What to back up

| What | Where | What losing it costs |
| --- | --- | --- |
| Entries, revisions, channels, messages, tasks, notes, the principal directory, peers, grants, invites, person keys | the `know_db` Docker volume (Postgres) | everything Know knows. There is no other copy |
| This instance's transport identity | `~/.know/link/secret.key` | the instance's id changes, so every instance linked with it stops recognising it: each link has to be made again |
| The secret knowd attaches to the endpoint with | `~/.know/link/knowd.secret` | nothing permanent: delete it, run `know-link run` once so a new one is made, restart knowd |
| Your configuration | `~/.know/config.yaml`, `~/.know/state.yaml`, `~/.know/guide.md`, `~/.know/ingest/` | your settings and the conventions agents are given; rewritable by hand or with `know setup` |
| An inference key, if curation uses a remote service | `~/.know/inference.key` (mode 600) | re-issue or re-enter it |

A project's `.know/` directory lives in the repository and is covered by the repository's own backups: `config.yaml` and `guide.md` are meant to be committed, `config.local.yaml` and `state.yaml` are not.

Your **person key** is in the database (`persons.secret`), not in `~/.know/`. If you hold one, export it once and keep it where you keep passwords:

```sh
know person export     # know-person-1: and 64 hex characters
```

It cannot be revoked or rotated if it is lost: you would make a new key and certify your instances anew, and everyone who knew you under the old key has to learn the new one.

## Backing up the database

The `db` service publishes no port to the host, so run `pg_dump` inside it:

```sh
cd ~/code/Know
docker compose exec -T db pg_dump -U know know | gzip > know-$(date +%F).sql.gz
```

Nothing has to be stopped for this. For the files alongside it:

```sh
tar czf know-home-$(date +%F).tar.gz -C ~ .know
```

Both files are readable by anyone who gets them — they contain every entry, every message and any person key secret. Keep them as you keep the rest of your secrets.

## Restoring

Into an empty database. The restore brings the schema with it, including the `schema_migrations` rows, so a dump from a newer tree restored under an older daemon will not match; restore into a checkout at least as new as the dump.

```sh
cd ~/code/Know
docker compose down
docker volume rm know_db
docker compose up -d db                       # starts an empty database
gunzip -c know-2026-12-09.sql.gz | docker compose exec -T db psql -U know -d know
docker compose up -d
```

Then put `~/.know/` back (at minimum `link/secret.key`, so the instance keeps its id) and check it:

```sh
know status
know setup --check
```

Peers of a restored instance see no change as long as its id — `~/.know/link/secret.key` — is the same. If the key is gone, every link has to be made again from both sides.

## Resetting instead

To throw everything away and start clean:

```sh
docker compose down
docker volume rm know_db
docker compose up -d
```

`docker compose down -v` removes the `know_ollama` volume too, so the embedding model is downloaded again.

## Upgrading

```sh
cd ~/code/Know
git pull
docker compose up -d --build knowd     # migrations run at startup
bun run build:cli                      # CLI or config changed
cargo install --path link --locked     # only if you run the link endpoint
```

What each step is for:

- **knowd** applies `daemon/migrations/*.sql` in name order at startup, once each, inside one transaction and under an advisory lock, so two daemons starting at the same time cannot both apply them. There is no way back: take a dump before upgrading if the data matters.
- **The CLI** is a compiled binary. It is not updated by `git pull`; rebuild it, or `know version` will keep reporting the old one. Build with bun 1.4 or newer — see [troubleshooting.md](troubleshooting.md) for what an older bun does to `bun.lock`. A release binary installed at `~/.local/bin/know` is updated with `know update` instead; see [releases.md](releases.md).
- **`know-link`** is a separate binary too, and the login service keeps running the old one until it is restarted: `launchctl kickstart -k gui/$(id -u)/dev.know.link` on macOS with the plist from `link/macos/`, `systemctl --user restart dev.know.link` on Linux.
- **The omp extension** is loaded from source, so a session that was already running still holds the old code: restart the session.
- **Tern** reads linked palette commands from the checkout. Rebuilding the CLI updates what they launch. If the shortcuts themselves changed, `tern plugin reload know` refreshes them in an open Tern session without reinstalling.
- **The web UI** is built into the knowd image, so `--build knowd` covers it.

Afterwards, `know setup --check` reports the state of every section and changes nothing; it exits non-zero when something is broken.
