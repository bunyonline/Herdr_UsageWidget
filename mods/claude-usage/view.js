// The sidebar strip: context, then each limit, as labelled bars. Everything here
// reads shared(KEY) and the live agents(); nothing polls.
import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, shared, theme, focused, fonts, layout, run } from "herdr";
import { KEY, MOD, parseTime, until } from "./data.js";
import { clock } from "./forecast.js";

const ICON = (name) => `mods/${MOD}/${name}.svg`;

function tokens(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}K`;
  return String(Math.round(n));
}

// The agents in Herdr (demo: the demo file's), each with its session's usage
// when it was found.
function agentRows(s) {
  const usage = s?.usage ?? {};
  if (s?.demoAgents) return s.demoAgents.map((a) => ({ ...a, usage: usage[a.address] ?? null }));
  return agents().map((a) => ({ address: a.address, usage: usage[a.address] ?? null }));
}

// Colors and type are fixed, not taken from the theme.
const STRIP = { track: "#696969", context: "#0087cb", ok: "#1f9d55", warn: "#d4a106", high: "#d63c3c", text: "#ffffff", dim: "#ffffffb3", mark: "#ffffffd9" };
// Limit bars blend with the percentage instead of jumping: solid green up to 35%,
// yellow by 60%, red by 85%. The blends are centred near the old 50% and 80% steps.
const LIMIT_STOPS = [[0, STRIP.ok], [35, STRIP.ok], [60, STRIP.warn], [85, STRIP.high], [100, STRIP.high]];
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
function limitColor(pct) {
  const p = Math.max(0, Math.min(100, pct ?? 0));
  const i = LIMIT_STOPS.findIndex(([at], k) => k > 0 && p <= at);
  const [[p0, c0], [p1, c1]] = [LIMIT_STOPS[i - 1], LIMIT_STOPS[i]];
  const f = p1 === p0 ? 0 : (p - p0) / (p1 - p0);
  const [a, b] = [rgb(c0), rgb(c1)];
  return "#" + a.map((v, k) => Math.round(v + (b[k] - v) * f).toString(16).padStart(2, "0")).join("");
}
let stripFont;
function gohu() {
  if (stripFont === undefined) {
    const all = fonts();
    stripFont = ["GohuFont 14 Nerd Font", "GohuFont 14 Nerd Font Mono"].find((f) => all.includes(f)) ?? null;
  }
  return stripFont;
}
const shortTokens = (n) => tokens(n).replace(/\.0(?=[KMB]$)/, "");
function findNode(node, id) {
  if (node?.id === id) return node;
  for (const c of node?.children ?? []) { const f = findNode(c, id); if (f) return f; }
  return null;
}

function stripBar(id, label, value, pct, color, font, slim, note = "", mark = null, tip = "") {
  const p = Math.max(0, Math.min(100, pct ?? 0));
  const h = slim ? 6 : 16;
  const el = div().id(id).relative().h(h).w_full().flex_none().rounded(h / 2).bg(STRIP.track).overflow_hidden()
    .when(p > 0, (el) => el.child(div().id(`${id}-fill`).absolute().top(0).left(0).h_full().w(`${p}%`).min_w(h).rounded(h / 2).bg(color)
      .transition("width", { duration: 450, easing: "ease-out" })))
    // A thin line where something happens next (the context bar: auto-compaction).
    // It moves along the bar's straight middle only, inset by the corner radius at each
    // end (and its own 2px at the right), so near 0% or 100% it stays inside the curve.
    .when(mark != null && mark > 0 && mark < 100, (el) => el.child(div().id(`${id}-marks`).absolute().top(0).bottom(0).left(h / 2).right(h / 2 + 2)
      .child(div().id(`${id}-mark`).absolute().top(0).h_full().w(2).left(`${mark}%`).bg(STRIP.mark))));
  if (slim) return el.tooltip(tip || `${label.toLowerCase()} ${value}${note ? ` · ${note}` : ""}`);
  return el.when(Boolean(tip), (x) => x.tooltip(tip)).child(h_flex().id(`${id}-text`).relative().size_full().px(6).gap(6).items_center().justify_between()
    .text_size(10).text_color(STRIP.text).when(Boolean(font), (x) => x.font_family(font))
    .child(div().min_w(0).truncate().child(label))
    .child(h_flex().min_w(0).gap(6).items_center()
      .when(Boolean(note), (x) => x.child(div().id(`${id}-note`).truncate().text_color(STRIP.dim).child(note)))
      .child(div().flex_none().child(value))));
}

/** Where an even pace would be by now: the share of the window already gone, as a percent. */
function pace(w, now) {
  const at = parseTime(w.resets);
  if (!at || !w.lengthMs) return null;
  return Math.max(0, Math.min(100, 100 - ((at - now) / w.lengthMs) * 100));
}

/** A limit bar: its label and percentage, and a line at the even pace. The bars are
 *  too short to spell out the time left, so the line stands in for it and the
 *  tooltip has the exact reset time. */
function limitBar(prefix, name, w, font, slim, now) {
  const left = w.resets ? until(parseTime(w.resets)) : "";
  const even = pace(w, now);
  const at = parseTime(w.resets);
  const tip = [`${name} ${w.label.toLowerCase()}: ${Math.round(w.pct)}% used`,
    at ? `resets ${clock(at, now)} (in ${left})` : "",
    even != null ? `even pace: ${Math.round(even)}%` : ""].filter(Boolean).join(" · ");
  return stripBar(`s-${prefix}-${w.key}`, w.short ?? w.label.toUpperCase(), `${Math.round(w.pct)}%`, w.pct, limitColor(w.pct), font, slim, "", even, tip);
}

/** A tool's windows as rows: its main 5-hour/weekly pair first, then one row per group. */
function rowsOf(windows) {
  const rows = new Map();
  for (const w of windows) {
    const g = w.group ?? "";
    if (!rows.has(g)) rows.set(g, []);
    rows.get(g).push(w);
  }
  return [...rows.entries()].sort(([a], [b]) => (a === "" ? -1 : b === "" ? 1 : 0)).map(([, ws]) => ws);
}

/** The agent whose context the strip shows: the focused one, else the one that replied last. */
function contextAgent(s) {
  const rows = agentRows(s).filter((a) => a.usage?.context != null);
  const here = focused()?.agent;
  return rows.find((a) => a.address === here) ?? rows.sort((a, b) => (b.usage.contextAt ?? 0) - (a.usage.contextAt ?? 0))[0] ?? null;
}

/** The tools with limits to draw, in a fixed order, each with its icon (Herdr's own,
 *  from its icons folder). A tool with nothing to show has no row. */
const TOOLS = [
  { id: "claude", name: "Claude", icon: "icons/claude.svg" },
  { id: "codex", name: "Codex", icon: "icons/codex.svg" },
  { id: "antigravity", name: "Antigravity", icon: "icons/antigravity.svg" },
];
function tools(s) {
  const p = s?.v === 4 ? s.providers ?? {} : { claude: s?.quota };
  return TOOLS.map((t) => ({ ...t, windows: p[t.id]?.windows ?? [] })).filter((t) => t.windows.length);
}

/** Its icon on a tool's first row; the rows after it are indented to match. */
function rowTag(p, first, t) {
  const tag = div().w(14).h(14).flex_none();
  if (!first) return tag;
  if (p.icon) return tag.child(image(p.icon).w(14).h(14));
  return tag.child(svg(ICON("sparkle")).size(14).text_color(t.ansi3));
}

// The strip's block grows and shrinks with its rows, so a tool that starts or stops
// reporting doesn't leave the bars clipped or a gap below them. Only once the data
// is in (no shrinking to nothing at start-up), and once per height.
const BLOCK = "claude-usage-strip";
let fitted = null;
function fit(s, px) {
  if (s?.v !== 4) return;
  const cur = findNode(layout(), BLOCK)?.size?.px;
  if (cur == null || cur === px || fitted === `${px}@${cur}`) return;
  fitted = `${px}@${cur}`;
  try { run("layout.resize", { id: BLOCK, px }); } catch {}
}

export function strip() {
  const t = theme();
  const s = shared(KEY);
  const font = gohu();
  const now = Date.now();
  const slim = (findNode(layout(), "sidebar")?.size?.px ?? 268) < 160;
  const a = contextAgent(s);
  const u = a?.usage;
  const mark = u?.compactAt ? (u.compactAt / u.window) * 100 : null;
  const context = stripBar("s-context", "CONTEXT", u ? `${shortTokens(u.context)} / ${shortTokens(u.window)}` : "–",
    u ? (u.context / u.window) * 100 : 0, STRIP.context, font, slim, slim && u?.compactAt ? `compacts near ${shortTokens(u.compactAt)}` : "", mark);
  const root = v_flex().id("root").size_full().bg(t.chrome).px(slim ? 10 : 12).pt(8).pb(10).gap(8);

  // Narrow: one thin bar per limit, the details in tooltips.
  const list = tools(s);
  if (slim) {
    fit(s, 8 + 6 + list.reduce((n, p) => n + p.windows.length, 0) * (8 + 6) + 10);
    return root.child(context).children(list.flatMap((p) => p.windows.map((w) => limitBar(p.id, p.name, w, font, true, now))));
  }

  // Wide: a row per tool (5-hour and weekly side by side), then a row per extra limit.
  const rows = list.flatMap((p) => rowsOf(p.windows).map((ws, i) =>
    h_flex().id(`s-row-${p.id}-${i}`).w_full().flex_none().gap(6).items_center()
      .child(rowTag(p, i === 0, t))
      .child(h_flex().flex_1().min_w(0).gap(4)
        .children(ws.map((w) => div().id(`s-cell-${p.id}-${w.key}`).flex_1().min_w(0).child(limitBar(p.id, p.name, w, font, false, now)))))));
  fit(s, 8 + 14 + 8 + 16 + rows.length * (8 + 16) + 10);
  return root
    .child(h_flex().id("s-head").h(14).flex_none().items_center().pl(1)
      .child(div().text_size(10).text_color(STRIP.text).when(Boolean(font), (x) => x.font_family(font)).child("USAGE")))
    .child(context)
    .children(rows);
}
