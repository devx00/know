# The pictures

Every picture in this directory must come from a **scratch instance seeded with invented data**:
the person `sam`, the projects `api`, `webapp` and `infra`. The optional second-instance recipe
adds `dana`. Nothing may be taken from the running instance on `:7575`, which holds real machine
names, addresses and research.

| File | What it shows |
| --- | --- |
| `web-knowledge.png` | Knowledge, list view, with an entry open |
| `web-knowledge-graph.png` | Knowledge, graph view |
| `web-tasks.png` | The Tasks board, with a blocked card naming what it waits for |
| `web-channels.png` | Messaging: the inbox pinned at the top of the conversation list, with `#deploys` open beside it |
| `web-people.png` | People, by person, with Sam's local instance expanded to show its four agents; no linked peers |
| `tui-knowledge.png` | `know tui`, the Knowledge page |
| `tui-tasks.png` | `know tui`, the Tasks board |
| `tern-palette.png` | Open New Know Block in Tern’s command palette |
| `tern-blocks.png` | The Tasks board and knowledge graph in adjacent Tern blocks |
| `tern-knowledge.png` | A Knowledge entry open in a zoomed Tern block |

## Retaking them

Use the current checkout for **both** the web bundle and CLI. Do not reuse an old `web/dist` or
installed `know` binary merely because it still runs. Record the source commit, runtime version,
image digest, capture viewport, PNG dimensions and bytes with the capture hand-off.

After committing refreshed PNGs, update every screenshot link in `README.md`, `docs/web-ui.md`
and `docs/tui.md` with `?v=<image-commit>` using that commit's short hash. Changing the image URL
prevents browsers and image caches from continuing to show the previous capture.

### Isolated fixture

One scratch daemon is enough for all images. Reuse installed dependencies and a cached Bun
runtime; no dependency installation, image build, model download or Rust build is needed. If
resources are shared, obtain the fixture slot before starting it. The following example assumes
an existing PostgreSQL container `know-db-1` on `know_default`, and a clean, dependency-equipped
checkout in `$SOURCE`. None of these commands reads the live knowledge database.

```sh
export SOURCE=/absolute/path/to/current-checkout
export SHOTS=/absolute/path/to/Know/docs/images
export FIXTURE=know-doc-shots
export SHOT_DB=know_doc_shots

# Only after resource clearance. Build output is a temporary capture artifact, not an image.
docker run --rm --network none -v "$SOURCE:/app" -w /app/web oven/bun:1 \
  bun run build
docker exec know-db-1 psql -U know -d postgres -v ON_ERROR_STOP=1 \
  -c "CREATE DATABASE $SHOT_DB"
docker run -d --name "$FIXTURE" --network know_default \
  -p 127.0.0.1:7590:7590 -v "$SOURCE:/app:ro" -v "$SHOTS/scripts:/capture:ro" -w /app \
  -e DATABASE_URL="postgres://know:know@know-db-1:5432/$SHOT_DB" \
  -e PORT=7590 -e KNOW_DB_POOL=3 -e WEB_DIR=/app/web/dist \
  -e EMBED_URL=http://127.0.0.1:1 oven/bun:1 bun daemon/src/main.ts

# The browser uses localhost:7590; seed clients inside this container use its loopback.
docker exec -e A=ws://127.0.0.1:7590/ws -e HOLD_SECONDS=1800 \
  "$FIXTURE" bun /capture/seed.mjs
```

Run the seed command in a separate terminal: it keeps the invented sessions online for up to
30 minutes, then disconnects. Do not seed the same database twice. Entries refer to one another
so the graph has real edges; the tasks include a dependency, claimed work and a completed card.
Messages to Sam populate the inbox.

An optional second scratch daemon can be supplied as `B=ws://…/ws`. Only this mode creates Dana
and performs pairing; it needs two real scratch link endpoints, named with invented instance
names. A local-only capture does not pretend that linked people exist.

### Web captures

Open a **fresh, isolated browser profile** at `http://127.0.0.1:7590/`, identify as `sam`, and use
the actual navigation and controls. Never modify DOM, application state or CSS to stage a shot.
Use a 1600×1000 CSS-pixel viewport and device scale factor **2**, producing 3200×2000 PNGs.
For Knowledge's entry drawer, use 1600×1200 (3200×2400 PNG) so all detail controls fit. Do not
cut off task-board columns.

Capture Knowledge with a selected entry, Knowledge's Graph tab, Tasks, Messaging with `#deploys`
selected, and People → By person with the local instance expanded. A fixture without a link
endpoint correctly shows it as detached; do not stage connected peers. Let graph layout and fonts
settle. Use **Fit, then one Zoom in** for this seed; a second zoom clips labels at this viewport.
Keep whole application frames, including navigation, and capture PNG directly rather than
converting a compressed preview.

### Terminal captures

`scripts/tui-shot.py` runs the **current CLI source** under a fixed-size pseudo-terminal, replays
its actual ANSI output through `pyte`, and writes either plain text or a colour-preserving HTML
terminal screen. The HTML is only terminal cells emitted by the program, not an imitation UI.
It needs an existing Python with `pyte`; do not install dependencies in a constrained capture run.
Use a scratch working directory and `KNOW_HOME` so no personal config/history enters the screen.

```sh
export KNOW_URL=ws://127.0.0.1:7590/ws
export SHOT_COLUMNS=150
export SHOT_BASE="docker exec -it -w /tmp -e TERM=xterm-256color \
  -e KNOW_URL=$KNOW_URL -e KNOW_USER=sam -e KNOW_PROJECT=api \
  -e KNOW_HOME=/tmp/know-shot-home $FIXTURE bun /app/cli/src/main.ts tui"
SHOT_LINES=24 SHOT_COMMAND="$SHOT_BASE --view knowledge" \
  python3 "$SHOTS/scripts/tui-shot.py" --html /tmp/know-shot-knowledge.html
SHOT_LINES=20 SHOT_COMMAND="$SHOT_BASE --view tasks" \
  python3 "$SHOTS/scripts/tui-shot.py" --html /tmp/know-shot-tasks.html
```

Open each generated HTML file in the isolated browser, wait for the monospace font, and screenshot
the complete `pre` element at device scale **2**. This preserves the terminal's columns, rows and
colours, including ANSI faint/dim text; it does not upscale an earlier image. Each command chooses
its view explicitly, regardless of saved state. The script waits for `● live` with no busy `… `
indicator, then a settled frame after each requested key. Connecting/offline screens and unsuccessful
CLI exits fail rather than producing a success screenshot. Both scripts reject **every** port-7575 URL,
including non-loopback hosts.
With the supplied 15px Roboto Mono font, these terminal captures are 2764×1024 and 2764×864.
Choose a terminal size before running the CLI rather than cropping its output afterwards.

### Tern captures

Run `tern serve` from a scratch directory and use `tern ctl` on its **own control socket**.
In the headless shell’s temporary home, set `~/.know/config.yaml` to the scratch `daemon.url`
and `user.name: sam`. Check `know config get daemon.url` there before opening any block:
the shell may not inherit `KNOW_URL`. Load the current checkout with `plugins load /path/to/Know/tern`.

Use `size 1600 1000 2`, `palette Open New Know Block` and `key Enter`. Zoom the new pane
with `zoom`, open an entry and take `shot tern-knowledge`. Switch to `appearance dark`,
open Tasks with `plugins run plugin.know.tasks` and take `shot tern-palette` after filtering
the palette again. Press Enter, choose Graph in the new block, set `size 1680 860 2` and
zoom the graph in once. Take `shot tern-blocks` and quit the headless window with `quit`.

### Review and cleanup

Inspect **every image visually** for readable text, unclipped columns/labels, and any real name,
host, path, address or instance identifier. Retake a contaminated image; do not hide it by cropping.
Keep native/2× resolution. **There is no arbitrary byte cap and no downscaling step.** Image bytes
are secondary to legibility.

Close the browser/profile and stop the seed process, then remove only the owned fixture:

```sh
docker rm -f "$FIXTURE"
docker exec know-db-1 psql -U know -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE $SHOT_DB WITH (FORCE)"
rm -f /tmp/know-shot-knowledge.html /tmp/know-shot-tasks.html
```

Remove the disposable capture build only if this run created it. Verify that the fixture container
and scratch database are absent, and report that evidence with the image dimensions/sizes.
Never stop live services or remove unrelated containers, caches, images or backups.
