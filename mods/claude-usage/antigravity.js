// Antigravity for the usage strip: its plan limits, and each agy agent's context.
//
// Sources, all local:
//   `agy usage --json`              the account's limits (official; sends no prompt).
//                                   Each call starts agy's language server, so it runs
//                                   every few minutes, not every tick.
//   ~/.gemini/antigravity/daemon/hub_<port>.json   when agy can't answer: the desktop
//                                   app's local server, asked RetrieveUserQuotaSummary.
//   <Herdr home>/agy-status/<terminal>.json   what agy's status line last saw, written
//                                   by agy-status.sh: the context, and fresher limits.
// Limits come in pools ("Gemini Models", "Claude and GPT models"), each with a 5-hour
// and a weekly window, each pool on its own row.
import { exec, readTextFile, appHome, agents } from "herdr";
import { addSamples } from "./forecast.js";

const LIMITS_EVERY = 180000;
const LIMITS_BACKOFF = 600000;
const HOUR = 3600000;

export const isAgy = (a) => ["antigravity", "agy", "antigravity-cli"].includes(a.app) || ["antigravity", "agy"].includes(a.program?.key);

const realTime = (t) => { const ms = t ? Date.parse(t) : NaN; return Number.isFinite(ms) && ms > 86400000 ? ms : null; };

// "Gemini Models" -> "GEMINI", "Claude and GPT models" -> "C+GPT": names joined by
// "and" shrink to initials (acronyms stay) so "C+GPT 5H 100%" fits a half-width bar.
// A single name ("Gemini 4 Argon") stays whole and is cut short with an ellipsis.
const poolShort = (name) => {
  const parts = String(name ?? "").replace(/\bmodels?\b/gi, "").split(/\s+and\s+/i).map((p) => p.trim()).filter(Boolean);
  return (parts.length > 1 ? parts.map((p) => (/^[A-Z0-9]+$/.test(p) ? p : p[0])) : parts).join("+").toUpperCase();
};

/** One bucket, snake_case (agy) or camelCase (the local server), as a window. */
function bucketWindow(pool, b) {
  const id = b.id ?? b.bucketId;
  const reset = realTime(b.reset_time ?? b.resetTime);
  let left = b.remaining_fraction ?? b.remainingFraction;
  // Left out when it is 0 or 1: spent if a reset is coming, else untouched.
  if (typeof left !== "number") left = reset ? 0 : 1;
  if (b.disabled) left = 0;
  const weekly = /week/i.test(b.window ?? id);
  return {
    key: id,
    label: `${pool} ${weekly ? "weekly" : "5-hour"}`,
    // To a tenth: a float "1" left would otherwise draw a sliver of fill at "0%".
    pct: Math.max(0, Math.min(100, Math.round((1 - left) * 1000) / 10)),
    resets: reset ? new Date(reset).toISOString() : null,
    lengthMs: weekly ? 7 * 24 * HOUR : 5 * HOUR,
    short: `${poolShort(pool)} ${weekly ? "WK" : "5H"}`,
    group: pool,
  };
}

/** groups[] (either spelling) as windows, a row per pool, 5-hour before weekly. A pool
 *  never used has no reset time: it shows at 0% with no pace line. */
export function parseGroups(groups) {
  const windows = [];
  for (const g of groups ?? []) {
    const pool = g.name ?? g.displayName ?? "Models";
    windows.push(...(g.buckets ?? []).map((b) => bucketWindow(pool, b)).sort((a, b) => a.lengthMs - b.lengthMs));
  }
  return windows;
}

export class Antigravity {
  constructor() {
    this.overlay = null; // the newest limits from a status-line snapshot: { at, quota }
  }

  /** { [address]: usage } for each agy agent whose status line has written. */
  async contexts() {
    const list = agents().filter((a) => isAgy(a) && !a.address.includes("/"));
    const out = {};
    for (const a of list) {
      const path = `${appHome()}/agy-status/${a.address}.json`;
      const text = await readTextFile(path).catch(() => null);
      let j;
      try { j = text ? JSON.parse(text) : null; } catch { j = null; }
      const cw = j?.context_window;
      if (!cw?.context_window_size) continue;
      const r = await exec("stat", ["-f", "%m", path]).catch(() => null);
      const at = Number(r?.stdout.trim()) * 1000 || Date.now();
      // agy's own percentage, so the bar agrees with agy. It counts more than
      // current_usage does (one live session: 3.6% of 1M, against 12.9K in current_usage).
      const cu = cw.current_usage;
      const used = typeof cw.used_percentage === "number"
        ? Math.round((cw.used_percentage / 100) * cw.context_window_size)
        : (cu?.input_tokens ?? 0) + (cu?.output_tokens ?? 0) + (cu?.cache_creation_input_tokens ?? 0) + (cu?.cache_read_input_tokens ?? 0);
      out[a.address] = {
        provider: "antigravity", session: j.conversation_id ?? j.session_id ?? null, how: "statusline",
        model: j.model?.display_name ?? j.model?.id ?? null, context: used, contextAt: at,
        window: Math.max(cw.context_window_size, used), compactAt: null,
      };
      if (j.quota && (!this.overlay || at > this.overlay.at)) this.overlay = { at, quota: j.quota };
    }
    return out;
  }

  /** { state, plan, groups, windows, dataAt, fetched, samples } */
  async limits(last, now) {
    const wait = last?.state === "ok" ? LIMITS_EVERY : LIMITS_BACKOFF;
    // A demo result is never a recent check: it holds no groups to reuse.
    let q = last?.source === "live" && last.fetched && now - last.fetched < wait ? { ...last } : null;
    if (!q) {
      const groups = (await this.fromCli()) ?? (await this.fromHub());
      if (groups === "absent") return { state: "absent", source: "live", windows: [], fetched: now };
      q = groups
        ? { state: "ok", source: "live", groups, dataAt: now, fetched: now }
        : { ...(last?.source === "live" ? last : {}), source: "live", state: "error", error: "agy usage and the desktop app both failed", fetched: now };
    }
    q.windows = parseGroups(q.groups);
    // A status line that ran since has each bucket's numbers, keyed by bucket id.
    if (this.overlay && this.overlay.at > (q.dataAt ?? 0)) {
      for (const w of q.windows) {
        const b = this.overlay.quota[w.key];
        if (!b) continue;
        const fresh = bucketWindow(w.group, { ...b, id: w.key, window: /week/.test(w.key) ? "weekly" : "5h" });
        if (typeof b.remaining_fraction === "number" || b.disabled) Object.assign(w, { pct: fresh.pct, resets: fresh.resets ?? w.resets });
      }
    }
    if (!q.windows.length && q.state === "ok") q.state = "none";
    q.samples = q.state === "ok" ? addSamples(last?.samples ?? {}, q.windows, now) : (last?.samples ?? {});
    return q;
  }

  async fromCli() {
    const r = await exec("sh", ["-c", 'command -v agy >/dev/null 2>&1 || exit 127; AGY_CLI_DISABLE_AUTO_UPDATE=true exec agy usage --json </dev/null 2>/dev/null'], { timeout: 90000 }).catch(() => null);
    if (r?.code === 127) return (await this.fromHub()) ?? "absent";
    try { return r?.code === 0 ? JSON.parse(r.stdout)?.command?.data?.groups ?? null : null; } catch { return null; }
  }

  // The desktop app's language server. Its hub file (mode 0600) names its port and
  // the CSRF token it expects; the request never leaves 127.0.0.1.
  async fromHub() {
    const r = await exec("sh", ["-c", 'for f in "$HOME"/.gemini/antigravity/daemon/hub_*.json; do [ -f "$f" ] && cat "$f" && echo; done']).catch(() => null);
    for (const line of (r?.stdout ?? "").split("\n")) {
      let h;
      try { h = JSON.parse(line); } catch { continue; }
      if (!h?.httpPort || !h.csrfToken) continue;
      if (h.pid) {
        const alive = await exec("kill", ["-0", String(h.pid)]).catch(() => null);
        if (alive?.code !== 0) continue;
      }
      try {
        const res = await fetch(`http://127.0.0.1:${h.httpPort}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1", "X-Codeium-Csrf-Token": h.csrfToken },
          body: JSON.stringify({ metadata: { ideName: "antigravity", extensionName: "antigravity", locale: "en" } }),
        });
        if (!res.ok) continue;
        const j = await res.json();
        const groups = j?.response?.groups ?? j?.groups;
        if (groups) return groups;
      } catch {}
    }
    return null;
  }
}
