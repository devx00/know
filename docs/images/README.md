# The pictures

Every picture in this directory is of a **scratch instance seeded with invented data**: the people
`sam` and `dana`, the projects `api`, `webapp` and `infra`, the instances `laptop` and `acme`. None
of it is anyone's real knowledge base, and nothing may be taken from the running instance on
`:7575`, which holds real machine names, addresses and research.

| File | What it shows |
| --- | --- |
| `web-knowledge.png` | Knowledge, list view, with an entry open |
| `web-knowledge-graph.png` | Knowledge, graph view |
| `web-tasks.png` | The Tasks board, with a blocked card naming what it waits for |
| `web-channels.png` | Messaging: the inbox pinned at the top of the conversation list, with `#deploys` open beside it |
| `web-people.png` | People, by person, with a person of a linked instance |
| `tui-knowledge.png` | `know tui`, the Knowledge page |
| `tui-tasks.png` | `know tui`, the Tasks board |

## Retaking them

1. Two scratch daemons and two link endpoints, neither of them the live stack. Build the web bundle
   first (`cd web && bunx vite build`), because knowd serves it from `WEB_DIR`:

   ```sh
   # Databases know_shot_a and know_shot_b, daemons on 127.0.0.1:7741 and :7742, each with a
   # know-link endpoint of its own named laptop and acme (link/target/release/know-link name …).
   ```

   The names `laptop` and `acme` come from the endpoints, not from the daemons: an instance learns
   what it calls itself from its link endpoint, so without one both show as an id.

2. Seed with `scripts/seed.mjs`, pointed at the two daemons:

   ```sh
   A=ws://know-shot-a:7575/ws B=ws://know-shot-b:7575/ws bun docs/images/scripts/seed.mjs
   ```

   The entries **refer to one another** — a finding to the decision that answers it, a decision to
   the fact it rests on — which is what gives the graph view edges and nodes of different sizes; a
   set of unrelated entries makes a picture of six dots that says the feature does not work.

   It also writes two direct messages to `sam`, so that the inbox has something waiting in it:
   the Messaging page pins the inbox at the top of the conversation list with that count, and a
   picture of it with nothing waiting shows none of that.

   It records the entries, the channel, the tasks (one of them blocked by another, one claimed, one
   done) and links the two instances by an invite, so People has somebody to show.

3. The web pictures: open `http://127.0.0.1:7741/#/knowledge` and so on in a browser at 1280×860,
   enter the name `sam` when it asks, and screenshot the page. Shoot the **task board at 1600 wide**
   and scale down: narrower, the board scrolls sideways and the last columns are cut in half, which
   reads as a broken layout rather than as a board. For the **graph**, zoom in twice before
   shooting, so the references are visible as edges and the labels do not sit on one another.

4. The terminal pictures: `scripts/tui-shot.py` runs `know tui` under a pseudo-terminal of a fixed
   size, sends the keys it is given (`4` for the Tasks board, none for Knowledge) and prints the
   screen as the terminal shows it. It needs `python3` and `pyte`:

   ```sh
   SHOT_COLUMNS=150 SHOT_LINES=36 python3 docs/images/scripts/tui-shot.py 4 > tasks.txt
   ```

   The text is then rendered as a picture in a monospace font. The pictures are plain: the screen
   is taken as characters, so the TUI's colours are not in them.

5. Before committing, look at every picture for anything real — a machine name, a path, an address,
   an instance id of your own — and retake it rather than crop it.

Keep each file under 300 KB; 1000 to 1100 pixels wide is enough for GitHub, and scaling down is
what brings a wide shot under the limit.
