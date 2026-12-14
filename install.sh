#!/usr/bin/env bash
# Copies the mod into Herdr's home. A symlinked mod folder loads its JavaScript
# but not its icons, so this copies instead; run it again after pulling.
#
#   ./install.sh            the claude-usage mod only
#   ./install.sh --sidebar  also the my-main layout (the usage strip above
#                           Settings) and my-workspace-chrome (its footer).
#                           Overwrites both if present.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
home=${HERDR_APP_HOME:-$HOME/.config/herdr-app}
dest=$home/mods/claude-usage
mkdir -p "$dest"
cp "$here"/mods/claude-usage/*.js "$here"/mods/claude-usage/*.svg "$here"/mods/claude-usage/*.sh "$here"/mods/claude-usage/scan.awk "$here"/mods/claude-usage/mod.json "$dest"/
chmod +x "$dest"/*.sh
herdr-app check "$dest"

# Antigravity CLI: a status line that hands the strip each agy agent's context. Added
# only when settings.json has no statusLine; stack_with_default keeps agy's own line.
agy_settings=$HOME/.gemini/antigravity-cli/settings.json
if command -v agy >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
  mkdir -p "$(dirname "$agy_settings")"
  python3 - "$agy_settings" "$dest/agy-status.sh" <<'PY'
import json, os, sys
path, hook = sys.argv[1], sys.argv[2]
s = {}
if os.path.exists(path):
    with open(path) as f:
        s = json.load(f)
if "statusLine" in s:
    if hook not in json.dumps(s["statusLine"]):
        print("agy already has a statusLine; left it alone, so agy agents show no context")
    sys.exit(0)
s["statusLine"] = {"type": "command", "command": hook, "stack_with_default": True}
tmp = path + ".tmp"
with open(tmp, "w") as f:
    json.dump(s, f, indent=2)
    f.write("\n")
os.chmod(tmp, 0o600)
os.replace(tmp, path)
print("agy statusLine added:", path)
PY
fi

if [[ "${1:-}" == "--sidebar" ]]; then
  mkdir -p "$home/layouts" "$home/mods/my-workspace-chrome"
  cp "$here"/herdr/layouts/my-main.json "$home/layouts/"
  cp "$here"/herdr/mods/my-workspace-chrome/* "$home/mods/my-workspace-chrome/"
  herdr-app check "$home/mods/my-workspace-chrome"
  echo "Sidebar installed. Switch to the \"my-main\" layout (cmd-shift-L) to see it."
fi
