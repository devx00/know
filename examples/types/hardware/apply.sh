#!/usr/bin/env bash
# Defines the types in this directory in knowd, as the person in `user.name`. Safe to run again:
# a type that is already defined the same way is left alone. A type can only be defined after the
# types it refers to, so the files are tried in passes until none is left or none makes progress.
set -u
cd "$(dirname "$0")"

pending=(*.json)
while [ "${#pending[@]}" -gt 0 ]; do
	failed=()
	for file in "${pending[@]}"; do
		args=(--name "$(jq -r .name "$file")" --description "$(jq -r .description "$file")" --schema -)
		while IFS= read -r field; do args+=(--key "$field"); done < <(jq -r '.key // [] | .[]' "$file")
		[ "$(jq -r '.embed == false' "$file")" = true ] && args+=(--no-embed)
		[ "$(jq -r '.notify == false' "$file")" = true ] && args+=(--no-notify)
		if out=$(jq -c .schema "$file" | know types define "${args[@]}" 2>&1); then
			echo "$out"
		else
			failed+=("$file")
			last_error="$file: $out"
		fi
	done
	if [ "${#failed[@]}" -eq "${#pending[@]}" ]; then
		echo "Could not define ${failed[*]}. Last error: $last_error" >&2
		exit 1
	fi
	pending=("${failed[@]}")
done
