// Collects the numbers the sidebar strip draws, and publishes them as one shared value.
//
// Copies of a mod share no module state, so every layout showing the strip would poll
// on its own. Instead one copy, the collector, holds a lease in the shared value and
// does all the work; every copy draws from shared(KEY).
// A copy takes the lease over when its holder has not written for LEASE_STALE ms.
//
// Sources, all local except the quota:
//   ~/.claude/sessions/<pid>.json   Claude Code's own record of a running process:
//                                   pid -> sessionId. The pid is the terminal's
//                                   foreground process (terminals()[i].foreground).
//   ~/.claude/projects/**/<id>.jsonl  each live agent's transcript; assistant lines
//                                   carry message.usage, which gives its context size.
//   api.anthropic.com/api/oauth/usage   the account's 5-hour and weekly use, with
//                                   Claude Code's OAuth token (Keychain on macOS,
//                                   ~/.claude/.credentials.json elsewhere).
// How far each transcript has been read is cached in <Herdr home>/claude-usage.cache.json,
// so a restart or a new collector reads only what was written since.
//
// Codex (codex.js) and Antigravity (antigravity.js) add their own limits and their
// agents' context. The shared value (v4) holds providers: { claude, codex,
// antigravity }, each { state, windows: [{ key, label, pct, resets, lengthMs, short,
// group }] }, and usage: { [address]: context } for agents of any of the three.
import { exec, readTextFile, writeTextFile, appHome, home, agents, terminals, shared, setShared, notify, window as appWindow } from "herdr";
import { addSamples, clock, forecast, resetKey } from "./forecast.js";
import { Codex, parseLimits } from "./codex.js";
import { Antigravity, parseGroups } from "./antigravity.js";

const TOOL_NAMES = { claude: "Claude", codex: "Codex", antigravity: "Antigravity" };
// "Weekly" -> "weekly", "Fable weekly" and "Gemini Models weekly" keep their names.
const lower = (label) => String(label).replace(/^(Weekly|\d+-\w+)/, (m) => m.toLowerCase());

export const MOD = "claude-usage";
export const KEY = "claude-usage";
const TICK = 20000;           // transcripts: a cheap listing, then only the new bytes
const QUOTA_EVERY = 120000;   // the usage endpoint answers 429 when asked too often
const QUOTA_BACKOFF = 300000; // after an error or an expired sign-in
const LEASE_STALE = 100000;
const HEARTBEAT = 45000;
const READ_BATCH = 150e6;     // bytes per scan.sh read, to stay inside exec's 30 s
const SAVE_EVERY = 120000;
const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const ALERTS = [80, 95];
const RUNS_OUT_SOON = 30 * 60000;

const me = Math.random().toString(36).slice(2);
const expand = (p) => p.replace(/^~(?=\/|$)/, home());
const pad = (n) => String(n).padStart(2, "0");
// The endpoint writes six fractional digits; keep three so any Date parser takes it.
export const parseTime = (s) => (s ? new Date(String(s).replace(/(\.\d{3})\d+/, "$1")).getTime() : null);

// Context window by model: 1M on current models, 200K on Haiku 4.5 and older ones.
const SMALL_CONTEXT = /claude-(haiku-4|opus-4-[015]|sonnet-4-[05]|opus-4$|sonnet-4$|opus-4-\d{8}|sonnet-4-\d{8}|3)/;
export const contextWindow = (model) => (model && SMALL_CONTEXT.test(model) ? 200000 : 1000000);

// Where Claude Code auto-compacts (code.claude.com/docs/en/model-config, "Set the
// auto-compact window"). The window comes from, highest first: the
// CLAUDE_CODE_AUTO_COMPACT_WINDOW env var, --autocompact, modelSettings.<model>.
// autoCompactWindow, then autoCompactWindow (local > project > user settings), else
// "auto": 400K on 1M models, 200K on others. Capped at the model's window. The docs'
// examples (400K -> ~367K, 1M -> ~967K) put the trigger about 33K below the window.
const COMPACT_MARGIN = 33000;
function compactTokens(v) {
  if (typeof v === "number") return v;
  const m = /^\s*(\d+(?:\.\d+)?)\s*([kKmM]?)\s*$/.exec(String(v ?? ""));
  if (!m) return null;
  const n = Number(m[1]);
  return m[2] ? n * (/k/i.test(m[2]) ? 1e3 : 1e6) : n;
}
export function compactPoint({ model, window, env = {}, flag = null, settings = [] }) {
  if (env.DISABLE_AUTO_COMPACT === "1" || env.DISABLE_COMPACT === "1") return null;
  let enabled = true, chosen = null;
  for (const s of settings) { // lowest precedence first
    if (typeof s?.autoCompactEnabled === "boolean") enabled = s.autoCompactEnabled;
    const v = s?.modelSettings?.[model]?.autoCompactWindow ?? s?.autoCompactWindow;
    if (v != null && v !== "auto") chosen = compactTokens(v);
    else if (v === "auto") chosen = null;
  }
  if (!enabled) return null;
  // A bare 100-1000 on the flag means thousands; the env var takes plain tokens.
  const f = flag == null || flag === "auto" ? null : /^\d+$/.test(flag) && +flag <= 1000 ? +flag * 1000 : compactTokens(flag);
  if (flag != null) chosen = f;
  if (env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) chosen = compactTokens(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) ?? chosen;
  const native = env.CLAUDE_CODE_DISABLE_1M_CONTEXT === "1" ? Math.min(window, 200000) : window;
  const win = Math.min(chosen != null && chosen >= 100000 ? chosen : native >= 1000000 ? 400000 : native, native);
  let at = win - COMPACT_MARGIN;
  const pct = Number(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE);
  if (pct >= 1 && pct <= 100) at = Math.min(at, (win * pct) / 100);
  return Math.max(0, Math.round(at));
}

export const isClaude = (a) => a.app === "claude-code" || a.program?.key === "claude";

async function config() {
  let c = {};
  const text = await readTextFile(appHome() + "/claude-usage.json").catch(() => null);
  try { c = text ? JSON.parse(text) : {}; } catch (e) { return { error: `claude-usage.json: ${e.message}`, claude: expand("~/.claude") }; }
  if (c.demo) return { demo: expand(c.demo), claude: expand(c.demo) };
  return { claude: expand(c.claude_dir ?? (await envClaudeDir()) ?? "~/.claude") };
}

let envDir;
async function envClaudeDir() {
  if (envDir === undefined) {
    const r = await exec("sh", ["-c", 'printf %s "$CLAUDE_CONFIG_DIR"']).catch(() => null);
    envDir = r?.stdout.trim() || null;
  }
  return envDir;
}

export class Collector {
  constructor() {
    this.files = new Map();    // path -> { offset, model, ctx: { t, at } }
    this.paths = new Map();    // session id -> its transcript's path
    this.sessions = new Map(); // address -> { session, how }
    this.pids = new Map(); // address -> Claude Code's pid
    this.procs = new Map(); // pid -> { env, flag }
    this.busy = false;
    this.cache = undefined;    // the cache file's text as last read or written
    this.cacheRoot = null;
    this.savedAt = 0;
    this.dirty = false;
    this.codex = new Codex();
    this.agy = new Antigravity();
  }

  start(cx) {
    this.tick(cx);
    cx.timer.every(TICK, (cx) => this.tick(cx));
  }

  // A closing copy saves what it read and hands the lease back.
  async release() {
    const s = shared(KEY);
    if (s?.owner !== me) return;
    setShared(KEY, { ...s, owner: null, beat: 0 });
    if (this.dirty) await this.save().catch(() => {});
  }

  tick(cx) {
    const s = shared(KEY);
    if (s?.owner && s.owner !== me && Date.now() - (s.beat ?? 0) < LEASE_STALE) return;
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async () => {
      try { await this.collect(); } catch (e) { this.publish({ ...(shared(KEY) ?? {}), error: String(e?.message ?? e) }); }
      this.busy = false;
    });
  }

  async collect() {
    const cfg = await config();
    const prev = shared(KEY) ?? {};
    const now = Date.now();
    if (cfg.demo && this.cacheRoot) { this.files.clear(); this.cacheRoot = null; } // demo data never reaches the cache
    if (!cfg.demo && this.cacheRoot !== cfg.claude) await this.load(cfg.claude);
    const rows = await this.agentSessions(cfg);
    await this.scan(cfg, rows.map((r) => r.session).filter(Boolean));

    const usage = {};
    for (const r of rows) {
      const f = r.session ? this.files.get(this.paths.get(r.session)) : null;
      if (!f?.ctx) continue;
      const u = { session: r.session, how: r.how, model: f.model, context: f.ctx.t, contextAt: f.ctx.at };
      u.window = Math.max(contextWindow(u.model), u.context);
      const settings = await this.settingsFor(cfg, r.cwd);
      const proc = await this.proc(r.pid);
      u.compactAt = compactPoint({ model: u.model, window: u.window, env: proc.env, flag: proc.flag, settings });
      usage[r.address] = u;
    }

    const was = prev.v === 4 ? prev.providers ?? {} : { claude: prev.quota };
    const providers = { claude: await this.quota(cfg, was.claude) };
    if (!cfg.demo) {
      Object.assign(usage, await this.codex.contexts().catch(() => ({})));
      providers.codex = await this.codex.limits(was.codex, now).catch((e) => ({ ...(was.codex ?? {}), state: "error", error: String(e?.message ?? e) }));
      Object.assign(usage, await this.agy.contexts().catch(() => ({})));
      providers.antigravity = await this.agy.limits(was.antigravity, now).catch((e) => ({ ...(was.antigravity ?? {}), state: "error", error: String(e?.message ?? e) }));
    } else {
      // The demo folder's codex.json and antigravity.json, in each tool's own shape.
      const demo = async (file, parse) => {
        const text = await readTextFile(`${cfg.demo}/${file}`).catch(() => null);
        try { const windows = parse(JSON.parse(text)); return { state: windows.length ? "ok" : "none", source: "demo", windows, fetched: now }; }
        catch { return { state: "none", source: "demo", windows: [], fetched: now }; }
      };
      providers.codex = await demo("codex.json", (j) => parseLimits(j.rateLimitsByLimitId));
      providers.antigravity = await demo("antigravity.json", (j) => parseGroups(j.groups));
    }
    let alerts = prev.alerts ?? {};
    for (const [id, q] of Object.entries(providers)) {
      for (const w of q.windows ?? []) w.forecast = forecast(w, q.samples?.[w.key], now, parseTime(w.resets));
      alerts = this.alert(id, q, alerts, now);
    }
    const next = { v: 4, demo: Boolean(cfg.demo), error: cfg.error ?? null, providers, usage, alerts, demoAgents: cfg.demo ? rows : null };
    this.publish(next, prev);
    if (!cfg.demo && this.dirty && now - this.savedAt > SAVE_EVERY) await this.save().catch(() => {});
  }

  // Each write redraws every mod in the window, so write only what changed, plus a
  // heartbeat that keeps the lease and the "resets in" minutes current.
  publish(next, prev = shared(KEY) ?? {}) {
    const { owner, beat, updated, ...old } = prev;
    const same = JSON.stringify(old) === JSON.stringify(next);
    const now = Date.now();
    if (same && owner === me && now - (beat ?? 0) < HEARTBEAT) return;
    setShared(KEY, { ...next, owner: me, beat: now, updated: same ? (updated ?? now) : now });
  }

  // Which session each Claude Code agent is in. The terminal's foreground process
  // is Claude Code itself, and Claude Code records its session under its pid.
  /** User, project and local settings, lowest precedence first. */
  async settingsFor(cfg, cwd) {
    const read = async (path) => {
      const text = await readTextFile(path).catch(() => null);
      try { return text ? JSON.parse(text) : null; } catch { return null; }
    };
    const files = [`${cfg.claude}/settings.json`];
    if (cwd) files.push(`${cwd}/.claude/settings.json`, `${cwd}/.claude/settings.local.json`);
    return (await Promise.all(files.map(read))).filter(Boolean);
  }

  /** A Claude Code process's compaction env vars and --autocompact flag; fixed for its life. */
  async proc(pid) {
    if (!pid) return { env: {}, flag: null };
    if (this.procs.has(pid)) return this.procs.get(pid);
    const r = await exec("ps", ["eww", "-o", "command=", "-p", String(pid)]).catch(() => null);
    const line = r?.stdout ?? "";
    const env = {};
    for (const k of ["CLAUDE_CODE_AUTO_COMPACT_WINDOW", "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", "DISABLE_AUTO_COMPACT", "DISABLE_COMPACT", "CLAUDE_CODE_DISABLE_1M_CONTEXT"]) {
      const m = new RegExp(`(?:^|\\s)${k}=(\\S*)`).exec(line);
      if (m) env[k] = m[1];
    }
    const flag = /--autocompact[= ](\S+)/.exec(line)?.[1] ?? null;
    const out = { env, flag };
    if (r) this.procs.set(pid, out);
    return out;
  }

  async agentSessions(cfg) {
    if (cfg.demo) {
      const text = await readTextFile(cfg.demo + "/agents.json").catch(() => null);
      try { return (JSON.parse(text) ?? []).map((a) => ({ ...a, how: "demo" })); } catch { return []; }
    }
    const terms = new Map(terminals().map((t) => [t.address, t]));
    const out = [];
    for (const a of agents()) {
      if (!isClaude(a) || a.address.includes("/")) continue; // remote: no transcript here
      const t = terms.get(a.address);
      const fg = t?.foreground;
      let found = null;
      if (fg?.pid) {
        const text = await readTextFile(`${cfg.claude}/sessions/${fg.pid}.json`).catch(() => null);
        try { const id = text && JSON.parse(text).sessionId; if (id) found = { session: id, how: "pid" }; } catch {}
      }
      // While Claude Code runs a tool the foreground can be the tool: keep the last answer.
      found ??= this.sessions.get(a.address) ?? null;
      const cwd = fg?.cwd ?? t?.cwd;
      if (!found && cwd) {
        const slug = cwd.replace(/[^A-Za-z0-9]/g, "-");
        const r = await exec("sh", ["-c", 'ls -t "$1"/*.jsonl 2>/dev/null | head -n 1', "sh", `${cfg.claude}/projects/${slug}`]).catch(() => null);
        const newest = r?.stdout.trim().split("/").pop()?.replace(/\.jsonl$/, "");
        if (newest) found = { session: newest, how: "folder" };
      }
      if (found) this.sessions.set(a.address, found);
      if (found?.how === "pid") this.pids.set(a.address, fg.pid);
      out.push({ address: a.address, session: found?.session ?? null, how: found?.how ?? null, pid: this.pids.get(a.address) ?? null, cwd: cwd ?? null });
    }
    return out;
  }

  // Reads only the live agents' own transcripts, and only what was added since last time.
  async scan(cfg, sessions) {
    const script = `${appHome()}/mods/${MOD}/scan.sh`;
    this.paths = new Map(); // session id -> its transcript's path
    const sizes = new Map();
    if (sessions.length) {
      const listed = await exec("sh", [script, "list", `${cfg.claude}/projects`, ...new Set(sessions)], { cwd: home() });
      for (const line of listed.stdout.split("\n")) {
        const m = /^\s*(\d+)\s+(\/.*\/([^/]+)\.jsonl)$/.exec(line);
        if (m) { sizes.set(m[2], Number(m[1])); this.paths.set(m[3], m[2]); }
      }
    }
    for (const path of [...this.files.keys()]) if (!sizes.has(path)) { this.files.delete(path); this.dirty = true; }

    let batch = [], bytes = 0;
    const flush = async () => {
      if (!batch.length) return;
      const r = await exec("sh", [script, "read", `${appHome()}/mods/${MOD}/scan.awk`, ...batch.flat()], { cwd: home() });
      this.ingest(r.stdout);
      this.dirty = true;
      batch = []; bytes = 0;
    };
    for (const [path, size] of sizes) {
      let f = this.files.get(path);
      if (!f || size < f.offset) this.files.set(path, (f = { offset: 0, model: null, ctx: null }));
      if (size === f.offset) continue;
      batch.push([path, String(f.offset), String(size)]);
      bytes += size - f.offset;
      if (bytes > READ_BATCH || batch.length >= 80) await flush();
    }
    await flush();
  }

  ingest(out) {
    let f = null;
    const now = Date.now();
    for (const line of out.split("\n")) {
      if (!line) continue;
      const cols = line.split("\t");
      if (cols[0] === "#file") { f = this.files.get(cols[1]) ?? null; continue; }
      if (!f) continue;
      if (cols[0] === "#used") { f.offset += Number(cols[1]) || 0; continue; }
      const [, model, ts, ...n] = cols;
      const [input, output, read, w5, w1] = n.slice(0, 5).map((x) => Number(x) || 0);
      const when = parseTime(ts) || now;
      f.model = model;
      // How full the context is after this reply: what it read plus what it wrote.
      if (!f.ctx || when >= f.ctx.at) f.ctx = { t: input + read + w5 + w1 + output, at: when };
    }
  }

  // The cache holds each transcript's offset, model and context size, nothing of the content.
  async load(root) {
    this.cacheRoot = root;
    const path = `${appHome()}/claude-usage.cache.json`;
    const r = await exec("cat", [path]).catch(() => null);
    this.cache = r?.code === 0 ? r.stdout : null;
    let c = null;
    try { c = this.cache ? JSON.parse(this.cache) : null; } catch {}
    if (c?.v !== 3 || c.root !== root) return; // v3 drops the per-day cost totals
    for (const [p, f] of Object.entries(c.files ?? {})) this.files.set(p, { offset: f.o, model: f.m, ctx: f.c ?? null });
  }

  async save() {
    if (!this.cacheRoot) return;
    const path = `${appHome()}/claude-usage.cache.json`;
    const files = {};
    for (const [p, f] of this.files) files[p] = { o: f.offset, m: f.model, c: f.ctx };
    const text = JSON.stringify({ v: 3, root: this.cacheRoot, files });
    try {
      await writeTextFile(path, text, this.cache ?? null);
    } catch {
      // Another copy wrote it since: take its text as the snapshot and write over it.
      const r = await exec("cat", [path]).catch(() => null);
      await writeTextFile(path, text, r?.code === 0 ? r.stdout : null);
    }
    this.cache = text;
    this.savedAt = Date.now();
    this.dirty = false;
  }

  async quota(cfg, last) {
    const now = Date.now();
    const wait = last?.state === "ok" ? QUOTA_EVERY : QUOTA_BACKOFF;
    if (!cfg.demo && last?.fetched && now - last.fetched < wait && last.source === "live") return last;
    if (cfg.demo) {
      const text = await readTextFile(cfg.demo + "/quota.json").catch(() => null);
      try {
        const j = JSON.parse(text);
        const q = parseQuota(j);
        // The demo's samples are given as [minutes ago, percent].
        const samples = {};
        for (const w of q.windows) {
          const pts = (j.demo_samples?.[w.key] ?? []).map(([ago, p]) => [now - ago * 60000, p]);
          samples[w.key] = { reset: resetKey(w.resets), points: pts };
        }
        return { ...q, plan: "Demo", source: "demo", fetched: now, samples };
      } catch { return { state: "none", source: "demo", fetched: now, windows: [] }; }
    }
    const samples = last?.source === "live" ? last.samples : {};
    const result = (q) => ({ ...q, source: "live", fetched: now, samples: q.state === "ok" ? addSamples(samples, q.windows, now) : samples ?? {} });
    const oauth = await credentials(cfg);
    if (!oauth?.accessToken) return result({ state: "signed-out", windows: [] });
    const plan = planName(oauth);
    if (oauth.expiresAt && oauth.expiresAt < now) return result({ state: "expired", plan, windows: last?.windows ?? [] });
    try {
      const res = await fetch(USAGE_URL, { headers: { Authorization: `Bearer ${oauth.accessToken}`, "anthropic-beta": "oauth-2025-04-20" } });
      if (res.status === 401 || res.status === 403) return result({ state: "expired", plan, windows: last?.windows ?? [] });
      if (!res.ok) return result({ state: "error", error: `HTTP ${res.status}`, plan, windows: last?.windows ?? [] });
      return result({ ...parseQuota(await res.json()), plan });
    } catch (e) {
      return result({ state: "error", error: String(e?.message ?? e).slice(0, 120), plan, windows: last?.windows ?? [] });
    }
  }

  // Toasts, each once per reset period: a limit passing 80%, then 95%, and a
  // forecast that says the limit runs out within 30 minutes.
  // Claude's keys stay unprefixed, so the alerts it already fired don't fire again.
  alert(id, quota, fired, now) {
    const name = TOOL_NAMES[id] ?? id;
    const mine = (k) => (id === "claude" ? !/^[a-z]+\//.test(k) : k.startsWith(`${id}/`));
    const next = Object.fromEntries(Object.entries(fired).filter(([k]) => !mine(k)));
    for (const w of quota.windows ?? []) {
      const key = `${id === "claude" ? "" : `${id}/`}${w.key}@${resetKey(w.resets)}`;
      const was = fired[key] ?? {};
      const at = { level: was.level ?? 0, soon: was.soon ?? false };
      const reached = ALERTS.filter((a) => w.pct >= a).pop() ?? 0;
      if (reached > at.level) {
        at.level = reached;
        notify({
          title: `${name} ${lower(w.label)} limit at ${Math.round(w.pct)}%`,
          body: w.resets ? `Resets in ${until(parseTime(w.resets))}.` : undefined,
          level: reached >= 95 ? "error" : "warning",
          timeout: 10000,
        });
      }
      const f = w.forecast;
      if (!at.soon && f?.state === "runs-out" && f.at - now <= RUNS_OUT_SOON) {
        at.soon = true;
        notify({
          title: `${name} ${lower(w.label)} limit runs out around ${clock(f.at, now)}`,
          body: `At this pace, in ${until(f.at)}, before it resets in ${until(parseTime(w.resets))}.`,
          level: "warning",
          timeout: 12000,
        });
      }
      if (at.level || at.soon) next[key] = at;
    }
    return next;
  }
}

// Claude Code's own sign-in. The token stays in this function: it is sent to
// api.anthropic.com and nowhere else, never shared, logged or drawn.
async function credentials(cfg) {
  const parse = (text) => { try { return JSON.parse(text)?.claudeAiOauth ?? null; } catch { return null; } };
  if (appWindow().platform === "macos") {
    const r = await exec("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"]).catch(() => null);
    const found = r?.code === 0 ? parse(r.stdout) : null;
    if (found) return found;
  }
  const text = await readTextFile(`${cfg.claude}/.credentials.json`).catch(() => null);
  return text ? parse(text) : null;
}

function planName(o) {
  const tier = /max_(\d+x)/.exec(o.rateLimitTier ?? "");
  if (tier) return `Max ${tier[1]}`;
  const s = o.subscriptionType ?? "";
  return s ? s[0].toUpperCase() + s.slice(1) : "";
}

export const HOUR = 3600000;
export const WEEK = 7 * 24 * HOUR;

// Each window: key, label (for toasts), pct, resets, and for drawing: lengthMs (the
// pace line), short (the bar's label) and group (null: the tool's main row; otherwise
// its own row, e.g. a per-model weekly limit).
export function parseQuota(j) {
  const windows = [];
  const put = (key, label, pct, resets, lengthMs, short, group = null) => {
    if (typeof pct === "number") windows.push({ key, label, pct, resets: resets ?? null, lengthMs, short, group });
  };
  put("five_hour", "5-hour", j?.five_hour?.utilization, j?.five_hour?.resets_at, 5 * HOUR, "5H");
  put("seven_day", "Weekly", j?.seven_day?.utilization, j?.seven_day?.resets_at, WEEK, "WK");
  put("seven_day_opus", "Opus weekly", j?.seven_day_opus?.utilization, j?.seven_day_opus?.resets_at, WEEK, "OPUS", "opus");
  put("seven_day_sonnet", "Sonnet weekly", j?.seven_day_sonnet?.utilization, j?.seven_day_sonnet?.resets_at, WEEK, "SONNET", "sonnet");
  for (const l of j?.limits ?? []) {
    const name = l?.kind === "weekly_scoped" ? l.scope?.model?.display_name : null;
    if (name && !windows.some((w) => w.label === `${name} weekly`)) put(`scoped:${name}`, `${name} weekly`, l.percent, l.resets_at, WEEK, name.toUpperCase(), name);
  }
  return { state: windows.length ? "ok" : "none", windows };
}

export function until(ms) {
  if (!ms) return "";
  const m = Math.max(0, Math.round((ms - Date.now()) / 60000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${pad(m % 60)}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
