#!/bin/sh
# Run from the checkout root after build:cli.
set -eu

command -v tern >/dev/null || { echo 'Put Tern on PATH before installing.' >&2; exit 1; }
bin="$HOME/.local/bin"
mkdir -p "$bin"
if [ -e "$bin/know" ] || [ -L "$bin/know" ]; then
	if ! [ "$bin/know" -ef "$PWD/dist/know" ]; then
		echo "Not replacing $bin/know. Move it aside or use 'know setup tern' with your existing CLI." >&2
		exit 1
	fi
else
	ln -s "$PWD/dist/know" "$bin/know"
fi

PATH="$bin:$PATH" "$bin/know" setup tern --yes --tern-plugin link --repo "$PWD"
# Setup leaves an already-linked checkout alone, even when its commands changed.
tern plugin reload know
echo 'In Tern’s command palette, choose Open New Know Block.'
