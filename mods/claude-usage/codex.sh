#!/bin/sh
# Codex helpers for the usage strip. Nothing here reads ~/.codex/auth.json: the
# limits come from Codex's own app-server, which signs in and refreshes by itself.
#   codex.sh limits
#     one JSON-RPC line: Codex's answer to account/rateLimits/read. Exit 3: no codex.
#   codex.sh open <pid>...
#     the rollout files those processes and their children hold open, newest first.
#   codex.sh newest <sessions dir> <cwd>
#     up to 8 rollouts of the last two days started in <cwd>, newest first.
#   codex.sh last <rollout>
#     its size, then its last "model<TAB>..." and last token_count line.
cmd=$1; shift
case $cmd in
limits)
  command -v codex >/dev/null 2>&1 || exit 3
  d=$(mktemp -d) || exit 1
  trap 'rm -rf "$d"' EXIT
  mkfifo "$d/in" || exit 1
  codex -s read-only -a never app-server <"$d/in" >"$d/out" 2>/dev/null &
  pid=$!
  exec 3>"$d/in"
  printf '%s\n' \
    '{"method":"initialize","id":1,"params":{"clientInfo":{"name":"herdr_usage","title":"Herdr usage strip","version":"1.0"}}}' \
    '{"method":"initialized"}' \
    '{"method":"account/rateLimits/read","id":2}' >&3
  i=0
  while [ $i -lt 200 ] && ! grep -Eq '"id": ?2[,}]' "$d/out"; do
    kill -0 $pid 2>/dev/null || break
    sleep 0.2; i=$((i + 1))
  done
  exec 3>&-
  kill $pid 2>/dev/null; wait $pid 2>/dev/null
  grep -E '"id": ?2[,}]' "$d/out" || exit 4
  ;;
open)
  [ $# -gt 0 ] || exit 0
  all=$(ps -A -o pid= -o ppid=)
  pids="$*"; frontier="$*"
  while [ -n "$frontier" ]; do
    frontier=$(printf '%s\n' "$all" | awk -v f=" $frontier " 'index(f, " " $2 " ") { printf "%s ", $1 }')
    pids="$pids $frontier"
  done
  files=$(lsof -nP -Fn -p "$(echo $pids | tr ' ' ',')" 2>/dev/null | sed -n 's/^n\(.*\/rollout-[^/]*\.jsonl\)$/\1/p' | sort -u)
  [ -n "$files" ] && printf '%s\n' "$files" | tr '\n' '\0' | xargs -0 ls -t 2>/dev/null
  ;;
newest)
  dir=$1; cwd=$2
  [ -d "$dir" ] || exit 0
  n=0
  find "$dir" -name 'rollout-*.jsonl' -type f -mtime -2 -print0 2>/dev/null | xargs -0 ls -t 2>/dev/null |
    while IFS= read -r f; do
      head -n 1 "$f" | grep -Fq "\"cwd\":\"$cwd\"" || continue
      printf '%s\n' "$f"; n=$((n + 1)); [ $n -ge 8 ] && break
    done
  ;;
last)
  f=$1
  [ -f "$f" ] || exit 0
  wc -c <"$f" | tr -d ' '
  tail -c 2000000 "$f" | LC_ALL=C awk '
    /"type":"turn_context"/ { if (match($0, /"model":"[^"]*"/)) m = substr($0, RSTART + 9, RLENGTH - 10) }
    /"type":"token_count"/ { t = $0 }
    END { if (m != "") print "model\t" m; if (t != "") print t }'
  ;;
esac
