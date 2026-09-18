#!/usr/bin/env bash
#
# Delete the transcripts of sessions that were already removed in the app.
#
# Until the hub learned to delete them, "Remove from History" only wrote
# `"closed": true` into a session's meta file. The session vanished from every
# client — the registry skips closed metas when it restores — and its
# transcript stayed on the disk for good. On one account that was 86
# transcripts holding 1.4 GB, not one of them reachable by anything.
#
# The hub now deletes both files when a session is removed, so this is a
# one-off for the backlog left by the old behaviour. It has to be run per
# account: a state directory is mode 0700 and nobody else can read it, which is
# the same property that keeps colleagues' sessions private from each other.
#
# Safe to run while the hub is running. A closed session is not in the
# registry's maps and nothing appends to it — that is precisely what `closed`
# means.
#
#   scripts/prune-closed-sessions.sh            # report only, deletes nothing
#   scripts/prune-closed-sessions.sh --apply    # delete
#
set -euo pipefail

DIR="${AGENT_REMOTE_STATE_DIR:-$HOME/.agent-remote}/sessions"
APPLY=0

for arg in "$@"; do
	case "$arg" in
		--apply) APPLY=1 ;;
		-h|--help) sed -n '2,25p' "$0" | sed 's/^# \?//'; exit 0 ;;
		*) echo "unknown argument: $arg" >&2; exit 2 ;;
	esac
done

[ -d "$DIR" ] || { echo "no sessions directory at $DIR" >&2; exit 1; }

# Anything the app can still reach must survive, so the test is narrow: the
# meta says closed, and the name is a plain session id. A meta this script
# cannot parse is left alone rather than guessed at.
closed=0
kept=0
bytes=0
orphans=0
candidates=()

for meta in "$DIR"/*.meta.json; do
	[ -e "$meta" ] || break
	id="$(basename "$meta" .meta.json)"
	case "$id" in
		*[!A-Za-z0-9._-]*|""|.|..) echo "skipping unexpected name: $id" >&2; continue ;;
	esac
	if grep -Eq '"closed"[[:space:]]*:[[:space:]]*true' "$meta"; then
		closed=$((closed + 1))
		candidates+=("$id")
		for f in "$meta" "$DIR/$id.jsonl"; do
			[ -f "$f" ] && bytes=$((bytes + $(wc -c < "$f")))
		done
	else
		kept=$((kept + 1))
	fi
done

# A transcript with no meta beside it is unreachable too, but it is not
# evidence of anything this script understands — report it and leave it.
for log in "$DIR"/*.jsonl; do
	[ -e "$log" ] || break
	id="$(basename "$log" .jsonl)"
	[ -f "$DIR/$id.meta.json" ] || orphans=$((orphans + 1))
done

human() { awk -v b="$1" 'BEGIN{ split("B KB MB GB TB", u); i=1; while (b>=1024 && i<5) { b/=1024; i++ } printf "%.1f %s", b, u[i] }'; }

echo "state directory : $DIR"
echo "still in the app: $kept"
echo "already removed : $closed  ($(human "$bytes") to reclaim)"
[ "$orphans" -gt 0 ] && echo "orphan logs     : $orphans (no meta; left alone)"

if [ "$closed" -eq 0 ]; then
	echo
	echo "nothing to do."
	exit 0
fi

if [ "$APPLY" -eq 0 ]; then
	echo
	echo "dry run — nothing was deleted. Re-run with --apply to delete."
	exit 0
fi

deleted=0
for id in "${candidates[@]}"; do
	rm -f -- "$DIR/$id.jsonl" "$DIR/$id.meta.json"
	deleted=$((deleted + 1))
done

echo
echo "deleted $deleted session(s), reclaimed $(human "$bytes")."
