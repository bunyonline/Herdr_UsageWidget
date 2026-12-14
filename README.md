# Herdr Usage Widget

A usage strip for the [Herdr](https://herdr.dev) desktop app's sidebar. It shows how full your current agent's context is, and how much of your **Claude Code**, **Codex** and **Antigravity** limits you've used.

<p align="center"><img src="docs/screenshot.png" alt="The usage strip: a context bar, then 5-hour and weekly limit bars for Claude Code, Codex and Antigravity" width="420"></p>

> **Author's note:** This is very much vibe coded. I'm releasing it because I don't see any further upgrades for it, and I've since moved away from Herdr. Feel free to f*ck around with this repo and fix it however you like. I'll check on it once in a while.

## What it shows

The strip sits in the sidebar, above Settings, and is always visible.

- **CONTEXT**: the focused agent's context window, e.g. `325K / 1M`, whether it runs Claude Code, Codex or the Antigravity CLI (`agy`). For Claude Code, a thin line marks roughly where the agent will next auto-compact (see [Notes](#notes)).
- **One row per tool**: the 5-hour (**5H**) and weekly (**WK**) limits side by side. The bars blend from green through yellow to red as they fill. Per-model limits (such as Claude's per-model weekly limit) and each Antigravity model pool get their own row. Hover over a bar to see when it resets.
- **Pace line**: each limit bar has a thin mark showing how much of that window has already passed. If the fill is past the mark, you're using the limit faster than an even pace would.
- **Toasts**: one when a limit passes 80%, one at 95%, and one if, at your recent pace, a limit will run out within 30 minutes.
- **Narrow sidebar**: below 160px wide, the strip drops its heading and shows one thin bar per limit, with the values in tooltips.

A tool that isn't installed or signed in gets no row, and the strip grows or shrinks to fit.

## Requirements

- The Herdr desktop app (`herdr-app` on your `PATH`). The sidebar layout was copied from Herdr 0.1.18.
- macOS is what it was built and tested on. Claude limits also work on other systems through `~/.claude/.credentials.json`.
- Any of: Claude Code, Codex (`codex`), Antigravity CLI (`agy`). Each one is optional.
- `python3`, only so the installer can add the Antigravity status-line hook.

## Install

```sh
git clone https://github.com/bunyonline/Herdr_UsageWidget
cd Herdr_UsageWidget
./install.sh --sidebar
```

Then switch to the **my-main** layout (`cmd-shift-L`) to see the strip.

To install only the mod and place it in a layout of your own, leave out `--sidebar` and add a block whose content is:

```json
{ "mod": "claude-usage", "props": { "view": "strip" } }
```

`install.sh` copies the files into `~/.config/herdr-app` (or `$HERDR_APP_HOME`). A symlinked mod folder doesn't draw its icons. Run the script again after you pull updates.

### Signing in

You don't need to sign in to the widget. It uses the sign-ins your tools already have:

| Tool | Where the limits come from |
|---|---|
| Claude Code | Claude Code's saved sign-in: the macOS Keychain item `Claude Code-credentials`, else `~/.claude/.credentials.json`. On macOS, the first read may ask you to allow Keychain access. Choose **Always Allow**. |
| Codex | Starts `codex app-server` briefly and asks it for your limits. Codex handles its own sign-in. |
| Antigravity | `agy usage --json`. If that fails, it asks the Antigravity desktop app's local server. |

Limits show up within a few minutes of Herdr starting. Claude is checked every 2 minutes, Antigravity every 3 and Codex every 5.

`codex` and `agy` must be on the `PATH` that Herdr sees. If a tool has no row even though it works in your terminal, check this first.

### Custom Claude folder

If your Claude Code folder isn't `~/.claude` (or `$CLAUDE_CONFIG_DIR`), create `~/.config/herdr-app/claude-usage.json`:

```json
{ "claude_dir": "~/somewhere/.claude" }
```

## What it touches

**Claude Code**
- Reads each running agent's transcript (`~/.claude/projects/**/<session>.jsonl`) to get its context size. After the first read, it only reads bytes added since the last check.
- Reads `~/.claude/sessions/<pid>.json` to match agents to sessions, and Claude Code's settings files for the auto-compact window.
- Reads your sign-in token and sends it **only** to `api.anthropic.com/api/oauth/usage`, at most every 2 minutes (every 5 after an error). The token is never stored, shown, logged or refreshed. Claude Code refreshes its own token.

**Codex**
- Every 5 minutes, runs `codex -s read-only -a never app-server` briefly and asks it `account/rateLimits/read`. It never reads `~/.codex/auth.json`.
- Gets a Codex agent's context from its session log (found with `lsof` and `ps`, or the newest log started in that folder).

**Antigravity**
- Every 3 minutes, runs `agy usage --json`. That sends no prompt and makes no model call. If it fails, it asks the desktop app's local server on `127.0.0.1`, using the port and token from `~/.gemini/antigravity/daemon/hub_*.json`.
- If you don't already have a `statusLine`, `install.sh` adds one to `~/.gemini/antigravity-cli/settings.json`. It uses `stack_with_default`, so agy's own status line stays. The hook saves agy's status to `~/.config/herdr-app/agy-status/<terminal>.json`, which is where an agy agent's context comes from.

**Files it writes**
- `~/.config/herdr-app/claude-usage.cache.json`: how far it has read each live transcript, so a restart doesn't read them all again. You can delete it at any time.
- `~/.config/herdr-app/agy-status/`: the Antigravity hook's output.

**Commands it runs**
- `sh`, `find`, `wc`, `tail`, `head`, `awk`, `cat`, `ls`, `ps`, `lsof`, `security` (macOS), `codex` and `agy`.

## Uninstall

```sh
rm -rf ~/.config/herdr-app/mods/claude-usage \
       ~/.config/herdr-app/mods/my-workspace-chrome \
       ~/.config/herdr-app/layouts/my-main.json \
       ~/.config/herdr-app/claude-usage.cache.json \
       ~/.config/herdr-app/claude-usage.json \
       ~/.config/herdr-app/agy-status
```

Then remove the `statusLine` entry from `~/.gemini/antigravity-cli/settings.json` if the installer added it, and switch Herdr back to its `main` layout.

## Troubleshooting

- **No Claude row.** Check that Claude Code is signed in. On macOS, check that you allowed the Keychain prompt. The CONTEXT bar works without a sign-in.
- **No Codex or Antigravity row.** Check that `codex` or `agy` is on the `PATH` Herdr runs with, and that the tool is signed in.
- **Every Codex turn fails with "Your access token could not be refreshed because you have since logged out or signed in to another account", even after `codex login`.** Codex's app-server daemon (used for remote control and by the Codex app) keeps the sign-in it started with. Restart it:

  ```sh
  codex app-server daemon restart
  ```

  This can interrupt Codex work running through the daemon. The widget isn't the cause: its limit check starts its own short-lived app-server.
- **Numbers freeze for up to ~100 seconds after a reinstall.** That's expected: the old copy's lease has to expire before the new one takes over.
- **The sidebar looks wrong after a Herdr update.** `my-main` and `my-workspace-chrome` are copies of Herdr's own `main` layout and `workspace-chrome` mod. Herdr resets edits to its shipped files, which is why they're installed under new names. When Herdr changes the originals, the copies may need refreshing.

## Notes

- Claude's limit endpoint (`/api/oauth/usage`) is not a documented public API. It may change or stop working.
- Claude Code doesn't document exactly when it auto-compacts. The compaction line follows `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, `--autocompact`, `modelSettings.<model>.autoCompactWindow` and `autoCompactWindow`, else Claude Code's default. It sits about 33K below that window, so treat it as approximate. For Codex, the line shows only if you set `model_auto_compact_token_limit`.
- `demo/make-demo.py` writes made-up data for screenshots. Point the widget at it with `{ "demo": "/path/to/demo-folder" }` in `claude-usage.json`. The demo fires real toasts.

## Credits

Based on [cunderw/herdr-claude-usage](https://github.com/cunderw/herdr-claude-usage) by Carson Underwood (MIT), cut down to the sidebar strip and extended to Codex and Antigravity. Icons are from [Lucide](https://lucide.dev) (ISC).

## License

[MIT](LICENSE)
