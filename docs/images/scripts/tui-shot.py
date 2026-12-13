"""Replay an actual scratch TUI PTY into text or a colour-preserving HTML terminal screen.

Set KNOW_URL explicitly and SHOT_COMMAND when Bun is running in a fixture container. The HTML
contains only terminal cells emitted by the CLI, not a reconstruction of its UI. Screenshot it
at device scale 2 without resizing. See docs/images/README.md.
"""

import argparse
import fcntl
import html
import os
import pty
import select
import shlex
import struct
import subprocess
import termios
import time
from collections import namedtuple
from pathlib import Path
from urllib.parse import urlparse

import pyte

# pyte deliberately omits SGR 2 (faint). Keep that attribute on the cells themselves so
# cursor moves, erases and scrolling preserve it just like the other rendition attributes.
DimChar = namedtuple("DimChar", (*pyte.screens.Char._fields, "dim"),
                     defaults=(*pyte.screens.Char._field_defaults.values(), False))


class CaptureScreen(pyte.Screen):
	@property
	def default_char(self):
		return DimChar(**super().default_char._asdict(), dim=False)

	def reset(self):
		super().reset()
		self.cursor.attrs = self.default_char

	def select_graphic_rendition(self, *attrs):
		dim = self.cursor.attrs.dim
		super().select_graphic_rendition(*attrs)
		codes = iter(attrs or (0,))
		for code in codes:
			if code in (38, 48):
				# Colour payloads can contain 0, 2 or 22; they are not SGR attributes.
				mode = next(codes, None)
				for _ in range(3 if mode == 2 else 1 if mode == 5 else 0):
					next(codes, None)
			elif code in (0, 22):
				dim = False
			elif code == 2:
				dim = True
		self.cursor.attrs = self.cursor.attrs._replace(dim=dim)


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--html", type=Path, help="write the terminal cells as a standalone HTML page")
parser.add_argument("keys", nargs="*", help="keys to send after the initial screen settles")
args = parser.parse_args()
url = urlparse(os.environ.get("KNOW_URL", ""))
if not url.hostname or url.port == 7575:
	parser.error("KNOW_URL must explicitly name a scratch daemon, never port 7575")

columns = int(os.environ.get("SHOT_COLUMNS", 150))
lines = int(os.environ.get("SHOT_LINES", 40))
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", lines, columns, 0, 0))
env = {**os.environ, "COLUMNS": str(columns), "LINES": str(lines), "TERM": "xterm-256color"}
command = shlex.split(os.environ.get("SHOT_COMMAND", "bun cli/src/main.ts tui"))
screen = CaptureScreen(columns, lines)
stream = pyte.ByteStream(screen)
proc = subprocess.Popen(command, stdin=slave, stdout=slave, stderr=slave, env=env,
                        cwd=os.environ.get("SHOT_CWD"), start_new_session=True)
os.close(slave)
pending = list(args.keys)
deadline = time.monotonic() + 30 + 3 * len(pending)
settled_since = None
captured = False
try:
	while time.monotonic() < deadline:
		ready, _, _ = select.select([master], [], [], 0.1)
		if ready:
			try:
				chunk = os.read(master, 65536)
			except OSError:
				break
			if not chunk:
				break
			stream.feed(chunk)
		header = screen.display[0]
		live = "● live" in header and "… " not in header
		now = time.monotonic()
		if not live:
			settled_since = None
		elif settled_since is None:
			settled_since = now
		elif now - settled_since >= 1:
			if pending:
				os.write(master, pending.pop(0).encode())
				settled_since = None
			else:
				captured = True
				break
finally:
	if proc.poll() is None:
		os.write(master, b"q")
		try:
			proc.wait(timeout=3)
		except subprocess.TimeoutExpired:
			proc.terminate()
			proc.wait(timeout=3)
	os.close(master)

if proc.returncode:
	raise SystemExit(f"TUI exited with status {proc.returncode}: " + "\n".join(screen.display))
if not captured:
	raise SystemExit("No settled live TUI screen before timeout: " + "\n".join(screen.display))

if args.html:
	palette = {
		"black": "#000000", "red": "#cd0000", "green": "#00cd00", "brown": "#cdcd00",
		"blue": "#0000ee", "magenta": "#cd00cd", "cyan": "#00cdcd", "white": "#e5e5e5",
		"brightblack": "#7f7f7f", "brightred": "#ff0000", "brightgreen": "#00ff00",
		"brightbrown": "#ffff00", "brightblue": "#5c5cff", "brightmagenta": "#ff00ff",
		"brightcyan": "#00ffff", "brightwhite": "#ffffff",
	}

	def colour(value, default):
		if value == "default":
			return default
		return palette[value] if value in palette else f"#{value}"

	rows = []
	for y in range(lines):
		runs = []
		last_style = None
		text = ""
		for x in range(columns):
			cell = screen.buffer[y][x]
			fg, bg = colour(cell.fg, "#e5e5e5"), colour(cell.bg, "#16191f")
			if cell.reverse:
				fg, bg = bg, fg
			if cell.dim:
				# ANSI faint reduces foreground intensity; the cell's background stays unchanged.
				fg = "#" + "".join(f"{(int(fg[i:i + 2], 16) + int(bg[i:i + 2], 16)) // 2:02x}"
				                  for i in (1, 3, 5))
			style = f"color:{fg};background:{bg}"
			if cell.bold:
				style += ";font-weight:bold"
			if cell.italics:
				style += ";font-style:italic"
			if cell.underscore:
				style += ";text-decoration:underline"
			if style != last_style and text:
				runs.append(f'<span style="{last_style}">{html.escape(text)}</span>')
				text = ""
			last_style = style
			text += cell.data
		if text:
			runs.append(f'<span style="{last_style}">{html.escape(text)}</span>')
		rows.append("".join(runs))
	args.html.write_text(
		'<!doctype html><meta charset="utf-8"><title>Scratch TUI capture</title>'
		'<style>html,body{margin:0;background:#16191f}pre{margin:0;padding:16px;'
		'font:15px/20px "Roboto Mono",monospace;font-variant-ligatures:none;'
		'width:max-content;white-space:pre}</style><pre>'
		+ "\n".join(rows) + "</pre>", encoding="utf-8")
else:
	print("\n".join(line.rstrip() for line in screen.display))
