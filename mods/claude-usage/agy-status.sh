#!/bin/sh
# Antigravity CLI status-line hook (statusLine in ~/.gemini/antigravity-cli/settings.json,
# with stack_with_default so agy's own line stays). agy pipes its state as JSON on
# stdin; this keeps the latest copy per Herdr terminal for the usage strip, and
# prints nothing. Outside Herdr (no HC_TERMINAL_ID) it does nothing.
[ -n "$HC_TERMINAL_ID" ] || { cat >/dev/null; exit 0; }
dir=${HERDR_APP_HOME:-$HOME/.config/herdr-app}/agy-status
mkdir -p "$dir" || exit 0
tmp=$dir/.$HC_TERMINAL_ID.$$
cat >"$tmp" && mv -f "$tmp" "$dir/$HC_TERMINAL_ID.json"
rm -f "$tmp"
exit 0
