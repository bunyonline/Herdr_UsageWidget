// Codex for the usage strip: its plan limits, and each Codex agent's context.
//
// Sources, all local except what Codex itself fetches:
//   `codex app-server`, account/rateLimits/read   the account's limits. Codex signs in
//                                   and refreshes its own token; this never reads
//                                   ~/.codex/auth.json.
//   ~/.codex/sessions/**/rollout-*.jsonl   each session's log. Its token_count lines
//                                   carry the context used (last_token_usage against
//                                   model_context_window) and, after every turn, the
//                                   limits as the reply's headers gave them.
// A Codex agent's log is the rollout its process holds open (lsof); a session with
// no turn yet has none, and then the newest log started in its folder stands in.
import { exec, readTextFile, appHome, terminals, agents } from "herdr";
import { addSamples } from "./forecast.js";

const MOD = "claude-usage";
const LIMITS_EVERY = 300000;   // each check starts a short-lived app-server
const LIMITS_BACKOFF = 600000;
const MIN = 60000;

export const isCodex = (a) => a.app === "codex" || a.program?.key === "codex";
const script = () => `${appHome()}/mods/${MOD}/codex.sh`;

/** "5H", "WK", "30D": a window's name from its length. */
export function windowName(mins) {
  if (mins === 300) return { short: "5H", label: "5-hour" };
  if (mins === 10080) return { short: "WK", label: "Weekly" };
  if (mins % 1440 === 0) return { short: `${mins / 1440}D`, label: `${mins / 1440}-day` };
  if (mins % 60 === 0) return { short: `${mins / 60}H`, label: `${mins / 60}-hour` };
  return { short: `${mins}M`, label: `${mins}-minute` };
}

/** "GPT-5.3-Codex-Spark" -> "SPARK", "gpt-5.5" -> "5.5": a per-model limit's name,
 *  short enough for a half-width bar. */
export function modelShort(name) {
  const parts = String(name).split(/[-_\s]+/).filter(Boolean);
  const words = parts.filter((p) => !/^(gpt|codex|openai)$/i.test(p) && !/^\d/.test(p));
  return (words.length ? words : parts.filter((p) => /^\d/.test(p)).slice(-1)).join("-").toUpperCase() || String(name).toUpperCase();
}

/** The app-server's rateLimitsByLimitId as the strip's windows, named by length, not
 *  by slot: Plus has 5-hour (primary) and weekly (secondary); Pro has only a weekly
 *  limit, in either slot; Free has one 30-day window. "codex" (or no id) is the plan's
 *  own limit; any other id is a per-model limit and gets its own row. */
export function parseLimits(byId, now = Date.now()) {
  const windows = [];
  for (const [id, snap] of Object.entries(byId ?? {})) {
    const main = id === "codex" || id === "null" || !id;
    const group = main ? null : (snap?.limitName ?? snap?.normalModelSlug ?? id);
    for (const slot of ["primary", "secondary"]) {
      const w = snap?.[slot];
      if (!w || typeof w.usedPercent !== "number") continue;
      const mins = w.windowDurationMins || guessMins(slot, w.resetsAt, now);
      const n = windowName(mins);
      windows.push({
        key: `${main ? "codex" : id}:${mins}`,
        label: group ? `${group} ${n.label.toLowerCase()}` : n.label,
        pct: w.usedPercent,
        resets: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : null,
        lengthMs: mins * MIN,
        short: group ? `${modelShort(group)} ${n.short}` : n.short,
        group,
      });
    }
  }
  // 5-hour before weekly in a row, whatever slot each came in.
  return windows.sort((a, b) => (a.group ?? "").localeCompare(b.group ?? "") || a.lengthMs - b.lengthMs);
}

// windowDurationMins may be null. A reset more than 6 hours off can't be a 5-hour
// window; with no reset either, go by the slot Plus uses.
function guessMins(slot, resetsAt, now) {
  if (resetsAt && resetsAt * 1000 - now > 6 * 60 * MIN) return 10080;
  if (resetsAt) return 300;
  return slot === "primary" ? 300 : 10080;
}

// A rollout's rate_limits (snake_case, one limit id) in the app-server's shape. Older
// Codex wrote resets_in_seconds, counted from the line's own time.
function fromRollout(r, at) {
  const win = (w) => (w && typeof w.used_percent === "number"
    ? { usedPercent: w.used_percent, windowDurationMins: w.window_minutes, resetsAt: w.resets_at ?? (w.resets_in_seconds != null ? Math.round(at / 1000 + w.resets_in_seconds) : null) }
    : null);
  return { limitId: r.limit_id ?? "codex", limitName: r.limit_name ?? null, primary: win(r.primary), secondary: win(r.secondary), planType: r.plan_type ?? null };
}

export class Codex {
  constructor() {
    this.paths = new Map();  // address -> rollout path
    this.files = new Map();  // path -> { size, ctx: { t, window, at }, model }
    this.rolled = null;      // the newest limits seen in a rollout: { at, snap }
    this.home = undefined;
    this.compact = undefined;
  }

  async codexHome() {
    if (this.home === undefined) {
      const r = await exec("sh", ["-c", 'printf %s "${CODEX_HOME:-$HOME/.codex}"']).catch(() => null);
      this.home = r?.stdout.trim() || null;
    }
    return this.home;
  }

  // model_auto_compact_token_limit, when set: where Codex compacts. Codex's own
  // default isn't documented, so without it there is no line.
  async compactLimit() {
    if (this.compact === undefined) {
      const text = await readTextFile(`${await this.codexHome()}/config.toml`).catch(() => null);
      const m = /^\s*model_auto_compact_token_limit\s*=\s*(\d+)/m.exec(text ?? "");
      this.compact = m ? Number(m[1]) : null;
    }
    return this.compact;
  }

  /** { [address]: usage } for each local Codex agent whose log was found. */
  async contexts() {
    const list = agents().filter((a) => isCodex(a) && !a.address.includes("/"));
    if (!list.length) return {};
    const terms = new Map(terminals().map((t) => [t.address, t]));
    const home = await this.codexHome();
    const out = {};
    const live = new Set();
    const found = new Map(); // address -> rollout path

    // Exact: the rollout the agent's own process tree holds open. Codex run through
    // the app-server daemon (remote control) has the daemon hold it instead, so then:
    const loose = [];
    for (const a of list) {
      const t = terms.get(a.address);
      const fg = t?.foreground;
      if (fg?.pid) {
        const r = await exec("sh", [script(), "open", String(fg.pid)]).catch(() => null);
        const p = r?.stdout.split("\n").find(Boolean);
        if (p) { found.set(a.address, p); continue; }
      }
      loose.push({ a, pid: fg?.pid ?? null, cwd: fg?.cwd ?? t?.cwd ?? null });
    }
    // By folder: newest process first, each takes the newest rollout in its folder that
    // started after it did and no other agent has, so two agents in one folder don't
    // swap. A resumed session started before its process: then any unclaimed one.
    const claimed = new Set(found.values());
    const byCwd = new Map();
    for (const l of loose) l.started = await procStart(l.pid);
    loose.sort((x, y) => (y.started ?? 0) - (x.started ?? 0));
    for (const l of loose) {
      if (home && l.cwd && !byCwd.has(l.cwd)) {
        const r = await exec("sh", [script(), "newest", `${home}/sessions`, l.cwd]).catch(() => null);
        byCwd.set(l.cwd, (r?.stdout ?? "").split("\n").filter(Boolean));
      }
      const cands = (byCwd.get(l.cwd) ?? []).filter((p) => !claimed.has(p));
      const p = cands.find((p) => (rolloutStart(p) ?? 0) >= (l.started ?? 0) - 5000) ?? cands[0] ?? this.paths.get(l.a.address) ?? null;
      if (p) { found.set(l.a.address, p); claimed.add(p); }
    }

    for (const a of list) {
      const path = found.get(a.address);
      if (!path) continue;
      this.paths.set(a.address, path);
      live.add(path);
      const f = await this.read(path);
      if (!f?.ctx) continue;
      const compactAt = await this.compactLimit();
      out[a.address] = {
        provider: "codex", session: path.match(/([0-9a-f-]{36})\.jsonl$/)?.[1] ?? null, how: "codex",
        model: f.model, context: f.ctx.t, contextAt: f.ctx.at, window: Math.max(f.ctx.window, f.ctx.t),
        compactAt: compactAt && compactAt < f.ctx.window ? compactAt : null,
      };
    }
    for (const p of [...this.files.keys()]) if (!live.has(p)) this.files.delete(p);
    for (const [addr, p] of [...this.paths]) if (!list.some((a) => a.address === addr) && p) this.paths.delete(addr);
    return out;
  }

  // The last token_count of a rollout, read again only when the file has grown.
  async read(path) {
    const r = await exec("sh", [script(), "last", path]).catch(() => null);
    if (!r || r.code !== 0) return this.files.get(path) ?? null;
    const [size, ...lines] = r.stdout.split("\n");
    const old = this.files.get(path);
    if (old && old.size === Number(size)) return old;
    const f = { size: Number(size), ctx: old?.ctx ?? null, model: old?.model ?? null };
    for (const line of lines) {
      if (line.startsWith("model\t")) { f.model = line.slice(6); continue; }
      if (!line.startsWith("{")) continue;
      let j;
      try { j = JSON.parse(line); } catch { continue; }
      const at = Date.parse(j.timestamp) || Date.now();
      const p = j.payload ?? {};
      const last = p.info?.last_token_usage;
      if (last && p.info.model_context_window) f.ctx = { t: last.total_tokens ?? (last.input_tokens ?? 0) + (last.output_tokens ?? 0), window: p.info.model_context_window, at };
      // Only the plan's own bucket has windows; others ("premium") come empty.
      if (p.rate_limits?.primary || p.rate_limits?.secondary) {
        if (!this.rolled || at > this.rolled.at) this.rolled = { at, snap: fromRollout(p.rate_limits, at) };
      }
    }
    this.files.set(path, f);
    return f;
  }

  /** The limits, from the app-server every few minutes, and from any rollout that has
   *  newer numbers in between. { state, plan, windows, byId, dataAt, fetched, samples } */
  async limits(last, now) {
    const wait = last?.state === "ok" ? LIMITS_EVERY : LIMITS_BACKOFF;
    // A demo result is never a recent check: it holds no byId to reuse.
    let q = last?.source === "live" && last.fetched && now - last.fetched < wait ? { ...last } : null;
    if (!q) {
      const r = await exec("sh", [script(), "limits"], { timeout: 60000 }).catch(() => null);
      if (r?.code === 3) return { state: "absent", source: "live", windows: [], fetched: now };
      let res = null;
      try { res = r?.code === 0 ? JSON.parse(r.stdout.split("\n").find((l) => l.startsWith("{")))?.result : null; } catch {}
      if (res) {
        const byId = res.rateLimitsByLimitId ?? (res.rateLimits ? { [res.rateLimits.limitId ?? "codex"]: res.rateLimits } : {});
        q = { state: "ok", source: "live", plan: planName(res.rateLimits?.planType), byId, dataAt: now, fetched: now };
      } else {
        const keep = last?.source === "live" ? last : {};
        q = { ...keep, source: "live", state: "error", error: r ? `codex app-server: exit ${r.code}` : "codex app-server didn't start", fetched: now };
      }
    }
    if (this.rolled && this.rolled.at > (q.dataAt ?? 0)) {
      const s = this.rolled.snap;
      q.byId = { ...(q.byId ?? {}), [s.limitId]: s };
      q.dataAt = this.rolled.at;
      q.plan ??= planName(s.planType);
      if (q.state !== "ok") q.state = "ok";
    }
    q.windows = parseLimits(q.byId);
    if (!q.windows.length && q.state === "ok") q.state = "none";
    q.samples = q.state === "ok" ? addSamples(last?.samples ?? {}, q.windows, now) : (last?.samples ?? {});
    return q;
  }
}

// rollout-2026-12-13T00-12-26-<uuid>.jsonl: when the session started, in local time.
function rolloutStart(path) {
  const m = /rollout-(\d{4})-(\d\d)-(\d\d)T(\d\d)-(\d\d)-(\d\d)/.exec(path);
  return m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : null;
}

// When a process started: now minus its elapsed time ("[[dd-]hh:]mm:ss").
async function procStart(pid) {
  if (!pid) return null;
  const r = await exec("ps", ["-o", "etime=", "-p", String(pid)]).catch(() => null);
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(r?.stdout.trim() ?? "");
  if (!m) return null;
  const secs = (+(m[1] ?? 0)) * 86400 + (+(m[2] ?? 0)) * 3600 + +m[3] * 60 + +m[4];
  return Date.now() - secs * 1000;
}

const planName = (t) => (t ? String(t)[0].toUpperCase() + String(t).slice(1) : null);
