"""Takes the TUI's screen as plain text, for the screenshots in docs/images.

Runs `know tui` under a pseudo-terminal of a fixed size, sends the keys named on the command line
with a pause between them, and prints the screen as the terminal would show it. Everything it
prints is what the TUI drew: the screen is replayed through a terminal emulator (pyte), nothing is
composed by hand. docs/images/README.md says how it is used.
"""

import fcntl, os, pty, select, struct, sys, termios, time

import pyte

COLUMNS, LINES = int(os.environ.get("SHOT_COLUMNS", 120)), int(os.environ.get("SHOT_LINES", 34))
keys = sys.argv[1:] or []

pid, fd = pty.fork()
if pid == 0:
	os.environ["COLUMNS"], os.environ["LINES"], os.environ["TERM"] = str(COLUMNS), str(LINES), "xterm-256color"
	os.execvp("bun", ["bun", "cli/src/main.ts", "tui"])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", LINES, COLUMNS, 0, 0))

screen = pyte.Screen(COLUMNS, LINES)
stream = pyte.ByteStream(screen)
deadline, nextKey = time.time() + 6, time.time() + 6
pending = list(keys)
while time.time() < deadline:
	ready, _, _ = select.select([fd], [], [], 0.2)
	if ready:
		try:
			stream.feed(os.read(fd, 65536))
		except OSError:
			break
	if pending and time.time() >= nextKey:
		os.write(fd, pending.pop(0).encode())
		nextKey = time.time() + 3
		deadline = max(deadline, nextKey + 3)

os.write(fd, b"q")
time.sleep(0.5)
os.kill(pid, 15)
print("\n".join(line.rstrip() for line in screen.display))
