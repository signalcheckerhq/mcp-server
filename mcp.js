// Cloudflare Pages Function: the SignalCheckerHQ MCP server at https://signalcheckerhq.org/mcp
// Added 2026-11-26 (Ilona: "do it all" on the marketing research, idea 3). AI assistants (Claude, ChatGPT and others that
// speak the Model Context Protocol) can call our free, read-only checks. Streamable HTTP transport, stateless, JSON
// responses only (no SSE stream, no sessions). No request content is stored (only a daily count per tool) and no account or key is needed.
// Tools: check_signal_call (same engine as the Telegram bot), liquidation_price, position_size, leverage_survival,
// leverage_ceiling (added 2026-11-27: today's Leverage Ceiling from /leverage-ceiling/data.json),
// crash_check (rally window for shorts added 2026-12-06 noon; added 2026-12-06: the latest and the biggest 24-hour crash of the last 30 days from /crash-check/data.json).
import { checkMessage, budgetFetch, ORDER } from "./api/tg.js";
import { makeCore, LABELS } from "./_lib/sccore.js";
import { tool, note } from "./_lib/trace.js";
import { sentryMiddleware } from "./_lib/sentry.js";

const VERSION = "1.4.1";
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, GET, OPTIONS",
  "access-control-allow-headers": "content-type, mcp-protocol-version, mcp-session-id, authorization",
  "access-control-expose-headers": "mcp-protocol-version",
};
const NFA = "Past prices, not a forecast. Not financial advice.";
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

export const TOOLS = [
  {
    name: "check_signal_call",
    title: "Check a crypto signal call after fees",
    description: "Replays a crypto trading signal (a long/short call with entry, stop and targets, as posted in Telegram or Discord) on real exchange prices from the time it was posted, and returns what really happened: whether the entry filled, which targets were hit, whether the stop or liquidation came first, and the result after fees (and on margin when leverage is given). Use it when someone shares a signal and asks if it really won. Covers up to the first 3 calls in the text; the call must be at least 1 hour old and at most 12 months old; the replay covers up to 30 days after the post.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "The signal post as written, e.g. 'BTC LONG entry 91500 SL 89800 TP1 93000 TP2 94500 10x'." },
        posted_at: { type: "string", description: "When the call was posted, ISO 8601 (e.g. 2026-11-20T14:00:00Z). Needed unless the text itself contains the date and time." },
        lang: { type: "string", enum: ["en", "es", "ru", "id", "ar"], description: "Language of the answer. Default en." },
      },
      required: ["text"],
    },
    annotations: RO,
  },
  {
    name: "liquidation_price",
    title: "Liquidation price and stop check",
    description: "Calculates the liquidation price of an isolated-margin crypto futures position (long or short) from entry price and leverage, the distance to it, and, if a stop-loss is given, whether liquidation would come before the stop and the highest leverage the stop allows. Pure calculation, no market data.",
    inputSchema: {
      type: "object",
      properties: {
        side: { type: "string", enum: ["long", "short"], description: "Position direction: long (profits when price rises) or short (profits when price falls)." },
        entry: { type: "number", exclusiveMinimum: 0, description: "Entry price of the position, in the quote currency (e.g. USD)." },
        leverage: { type: "number", minimum: 1, maximum: 200, description: "Leverage multiple, e.g. 10 for 10x. Isolated margin is assumed." },
        stop: { type: "number", exclusiveMinimum: 0, description: "Optional stop-loss price. If given, the answer says whether liquidation comes before the stop." },
        maintenance_margin_pct: { type: "number", minimum: 0, maximum: 10, description: "Maintenance margin in percent. Default 0.5." },
        coin: { type: "string", description: "Optional ticker, e.g. BTC. Only used to link that coin's own liquidation calculator page." },
      },
      required: ["side", "entry", "leverage"],
    },
    annotations: { ...RO, openWorldHint: false },
  },
  {
    name: "position_size",
    title: "Position size from risk",
    description: "Works out how big a trade can be so that hitting the stop-loss loses only the chosen share of the account, fees included, plus the margin needed at a given leverage and whether liquidation comes before the stop. Pure calculation.",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "number", exclusiveMinimum: 0, description: "Account size in USD." },
        risk_pct: { type: "number", exclusiveMinimum: 0, maximum: 100, description: "Share of the account to risk, in percent (e.g. 1)." },
        entry: { type: "number", exclusiveMinimum: 0, description: "Planned entry price." },
        stop: { type: "number", exclusiveMinimum: 0, description: "Stop-loss price. Below the entry for a long, above it for a short; the side is read from this." },
        leverage: { type: "number", minimum: 1, maximum: 200, description: "Leverage used to work out the margin needed. Optional, default 1 (no leverage)." },
        fee_pct: { type: "number", minimum: 0, maximum: 1, description: "Fee per side in percent. Default 0.1 (same as the website calculator and the signal checks)." },
        coin: { type: "string", description: "Optional ticker, e.g. SOL. Only used to link that coin's own position size calculator page." },
      },
      required: ["account", "risk_pct", "entry", "stop"],
    },
    annotations: { ...RO, openWorldHint: false },
  },
  {
    name: "leverage_survival",
    title: "Which leverage survived a coin's normal swings",
    description: "Tests every hour of roughly the last 1,000 hours as an entry on real hourly prices of a coin and reports, for 2x to 100x, the share of entries that would have been liquidated within the holding time by normal price swings (isolated margin), and the highest leverage that 90% and 99% of entries survived. Use it to answer 'how much leverage did this coin's normal swings allow?' with data.",
    inputSchema: {
      type: "object",
      properties: {
        coin: { type: "string", description: "Ticker, e.g. BTC, ETH, SOL." },
        side: { type: "string", enum: ["long", "short"], description: "Position direction to test. Default long." },
        hold_hours: { type: "integer", minimum: 1, maximum: 168, description: "How long the position is held. Default 24." },
        maintenance_margin_pct: { type: "number", minimum: 0, maximum: 5, description: "Maintenance margin in percent. Default 0.5." },
      },
      required: ["coin"],
    },
    annotations: RO,
  },
  {
    name: "leverage_ceiling",
    title: "Today's Leverage Ceiling for a coin",
    description: "Returns SignalCheckerHQ's daily Leverage Ceiling: the highest leverage that 99 in 100 real entries survived over the last 1,000 hourly entries (isolated margin, 0.5% maintenance margin), for a 1-day and 1-week hold, long and short, plus the value 7 and 30 days ago. Covers BTC, ETH, SOL, XRP, DOGE, ADA, LINK, AVAX, LTC, DOT, SUI, XLM. Leave coin empty to get all 12. Use it for quick 'how much leverage is too much on X right now?' answers; use leverage_survival for any other coin or hold time.",
    inputSchema: {
      type: "object",
      properties: {
        coin: { type: "string", description: "Ticker, e.g. BTC. Empty = all 12 coins." },
      },
    },
    annotations: RO,
  },
  {
    name: "crash_check",
    title: "Crash Check: which leverage survived the latest crypto drop",
    description: "Returns SignalCheckerHQ's Crash Check, updated twice a day: for the 24 hours ending at Bitcoin's lowest hour, each coin's fall from high to low, the share of the 24 hourly long entries liquidated before the bottom at 2x to 100x (isolated margin, 0.5% maintenance margin, no fees or funding), and the highest leverage a long opened at the top survived. Windows: 'biggest' = the biggest 24-hour Bitcoin drop of the last 30 days, 'last24' = the last 24 hours, 'rally' = the biggest 24-hour Bitcoin RISE of the last 30 days, for shorts (share of hourly short entries liquidated before the top, and the highest leverage a short opened at the bottom survived). Covers BTC, ETH, SOL, XRP, DOGE, ADA, LINK, AVAX, LTC, DOT, SUI, XLM. Use it for 'how bad was the crash (or the bounce) for leveraged traders?' questions.",
    inputSchema: {
      type: "object",
      properties: {
        window: { type: "string", enum: ["biggest", "last24", "rally", "both", "all"], description: "Which 24-hour window. both = biggest + last24 (the default); all = biggest + last24 + rally." },
        coin: { type: "string", description: "Ticker, e.g. BTC. Empty = all 12 coins." },
      },
    },
    annotations: RO,
  },
];
// 2026-12-01: the Claude directory reads the human-readable name from annotations.title too.
for (const t of TOOLS) t.annotations = { title: t.title, ...t.annotations };

const n = (v, d = 2) => Number(v).toLocaleString("en-US", { maximumFractionDigits: v >= 1000 ? 2 : v >= 1 ? 4 : 8, minimumFractionDigits: 0 });
const usd = v => "$" + Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pc = (v, d = 2) => (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v * 100).toFixed(d) + "%";
const txt = s => ({ content: [{ type: "text", text: s }] });
const err = s => ({ content: [{ type: "text", text: s }], isError: true });
const fin = v => typeof v === "number" && isFinite(v);

function htmlToText(h) {
  return String(h).replace(/<br\s*\/?>/g, "\n").replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

// 2026-12-10: the coins with their own calculator pages on the site (coincalc.py); other coins get the general page.
// 2026-12-18: + BNB, PEPE, TON, HYPE (markets.EXTRA; they have liquidation and position size pages, the only two linked here).
export const COIN_SLUG = { BTC: "bitcoin", ETH: "ethereum", SOL: "solana", XRP: "xrp", DOGE: "dogecoin", ADA: "cardano", LINK: "chainlink",
  AVAX: "avalanche", LTC: "litecoin", DOT: "polkadot", SUI: "sui", XLM: "stellar", BNB: "bnb", PEPE: "pepe", TON: "toncoin", HYPE: "hyperliquid" };
export function calcUrl(tool, coin) {
  const c = String(coin || "").toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/(USDT|USDC|USD|PERP)$/, "");
  return "https://signalcheckerhq.org/" + (COIN_SLUG[c] ? `coins/${COIN_SLUG[c]}/` : "") + tool + "/?utm_source=mcp";
}

export function liq(side, entry, lev, mm) { return side === "long" ? entry * (1 - 1 / lev + mm) : entry * (1 + 1 / lev - mm); }

export function liquidationPrice(a) {
  const side = a.side, E = a.entry, L = a.leverage, mm = (fin(a.maintenance_margin_pct) ? a.maintenance_margin_pct : 0.5) / 100;
  if (!(side === "long" || side === "short") || !(fin(E) && E > 0) || !(fin(L) && L >= 1 && L <= 200)) return err("Need side (long/short), entry > 0 and leverage 1–200.");
  const p = liq(side, E, L, mm), dist = Math.abs(p - E) / E, out = [];
  out.push(`${side === "long" ? "Long" : "Short"} ${n(E)} at ${L}x (isolated, ${(mm * 100).toFixed(2)}% maintenance margin):`);
  out.push(1 / L <= mm ? "Liquidation price: at or beyond the entry. This leverage leaves no room at all." : `Liquidation price ≈ ${n(p)} (${pc(side === "long" ? -dist : dist)} from entry).`);
  if (fin(a.stop) && a.stop > 0) {
    const S = a.stop, sd = side === "long" ? (E - S) / E : (S - E) / E;
    if (sd <= 0) out.push(`The stop ${n(S)} is on the wrong side of the entry for a ${side}.`);
    else {
      const first = side === "long" ? p >= S : p <= S;
      const maxL = 1 / (sd + mm);
      out.push(first ? `Liquidation comes BEFORE the stop ${n(S)} (${pc(-sd)} away): the stop would never fire.` : `The stop ${n(S)} (${pc(-sd)} away) comes before liquidation.`);
      out.push(`Highest leverage this stop allows: about ${maxL < 10 ? maxL.toFixed(1) : Math.floor(maxL)}x.`);
    }
  }
  out.push("Exchanges add fees, funding and their own mark price, so real liquidation can come a little earlier. Calculator: " + calcUrl("liquidation-calculator", a.coin));
  return txt(out.join("\n"));
}

export function positionSize(a) {
  const A = a.account, r = a.risk_pct / 100, E = a.entry, S = a.stop, L = fin(a.leverage) ? a.leverage : 1, f = (fin(a.fee_pct) ? a.fee_pct : 0.1) / 100;
  if (![A, r, E, S].every(v => fin(v) && v > 0) || E === S || !(L >= 1 && L <= 200) || r > 1) return err("Need account, risk_pct, entry and stop > 0, entry ≠ stop, leverage 1–200.");
  const side = S < E ? "long" : "short", sd = Math.abs(E - S) / E, risk = A * r;
  const lossPerUnit = sd + 2 * f;                     // stop distance plus fees on the way in and out
  const size = risk / lossPerUnit, units = size / E, margin = size / L;
  const out = [`${side === "long" ? "Long" : "Short"}: entry ${n(E)}, stop ${n(S)} (${(sd * 100).toFixed(2)}% away), risking ${(r * 100).toFixed(2)}% of ${usd(A)} = ${usd(risk)}.`,
    `Position size ≈ ${usd(size)} (${n(units)} coins). Fees of ${(f * 100).toFixed(3)}% per side are included in the loss at the stop.`,
    `Margin needed at ${L}x: ${usd(margin)}${margin > A ? " — more than the whole account, so this risk is not possible at this leverage." : "."}`];
  if (L > 1) {
    const p = liq(side, E, L, 0.005), before = side === "long" ? p >= S : p <= S;
    out.push(before ? `Warning: at ${L}x liquidation (≈ ${n(p)}) comes before the stop. Use at most about ${Math.floor(1 / (sd + 0.005))}x.` : `At ${L}x liquidation (≈ ${n(p)}) is beyond the stop. Leverage changes the margin, not the risk.`);
  }
  out.push("Calculator: " + calcUrl("position-size-calculator", a.coin));
  return txt(out.join("\n"));
}

// Dec 31: edge cache for price requests (2xx only, 10 minutes; a negative TTL means never cache 3xx-5xx). Outside Cloudflare (tests) cf is ignored.
// Coins a price source lists under another name.
const ALIAS = { TON: "GRAM" };
export const cachedFetch = (u, o) => fetch(u, Object.assign({}, o, { cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 600, "300-599": -1 } } }));

export async function leverageSurvival(a, nowMs = Date.now()) {
  const coin = String(a.coin || "").toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/(USDT|USDC|USD|PERP)$/, "").slice(0, 12);
  const lng = (a.side || "long") !== "short", H = Number.isInteger(a.hold_hours) ? a.hold_hours : 24, mm = (fin(a.maintenance_margin_pct) ? a.maintenance_margin_pct : 0.5) / 100;
  if (!coin || !(H >= 1 && H <= 168) || !(mm >= 0 && mm <= 0.05)) return err("Need a coin ticker, hold_hours 1–168 and maintenance_margin_pct 0–5.");
  // Dec 31: always the same window (enough for the longest hold), so every side and hold time shares one cached price set
  const end = Math.floor(nowMs / 3600e3) * 3600e3, start = end - (1000 + 168 + 2) * 3600e3;
  const sym = ALIAS[coin] || coin;   // Gate.io renamed Toncoin to GRAM (Dec 2026); the answer still says TON
  // Dec 31 fix (ChatGPT dashboard: 8.9% errors, P95 4.1 s): closed hourly candles never change, so price answers are cached
  // at Cloudflare's edge for 10 minutes (the URLs are fixed to the hour, so every caller in the same hour shares them);
  // only 2xx answers are cached, never a busy 429/5xx. A busy price source is now said as busy, not as "no prices".
  const bf = budgetFetch(12, nowMs, undefined, cachedFetch);
  const core = makeCore(LABELS.en, { order: ORDER, fetch: bf });
  let cs;
  try { cs = (await core.candles(sym, start, end)).filter(c => c[0] * 1000 < end); } catch (e) {
    if (bf.busy) return err(`The price source is busy right now, so ${coin} could not be checked. Please try again in a minute.`);
    return err(`No hourly prices found for ${coin} on Gate.io, Coinbase or Binance. Check the ticker (for example BTC, ETH, SOL, PEPE).`); }
  const E = Math.min(1000, cs.length - H);
  if (E < 50) return err(`Not enough hourly prices for ${coin}.`);
  const off = cs.length - H - E, w = [];
  for (let i = 0; i < E; i++) {
    const e = cs[off + i][4]; let m = 0;
    for (let k = 1; k <= H; k++) { const b = cs[off + i + k]; const mv = lng ? (e - b[1]) / e : (b[2] - e) / e; if (mv > m) m = mv; }
    w.push(m);
  }
  const share = L => { const d = 1 / L - mm; let c = 0; for (const x of w) if (d <= 0 || x >= d) c++; return c / w.length; };
  const s = w.slice().sort((x, y) => x - y), q = p => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
  const safe = p => { const x = 1 / (q(p) + mm); return x < 10 ? x.toFixed(1) + "x" : Math.floor(x) + "x"; };
  const from = new Date(cs[off][0] * 1000).toISOString().slice(0, 10), to = new Date(cs[cs.length - 1][0] * 1000).toISOString().slice(0, 10);
  const rows = [2, 3, 5, 10, 20, 25, 50, 75, 100].map(L => `${String(L).padStart(3)}x: ${(share(L) * 100).toFixed(1).padStart(5)}% of entries liquidated`);
  return txt([`${coin} ${lng ? "long" : "short"}, held ${H}h, ${E} hourly entries from ${from} to ${to} (source: ${({ cb: "Coinbase", gt: "Gate.io", bn: "Binance", gf: "Gate.io futures" })[core.src(sym)] || "exchange"}${sym !== coin ? `, listed there as ${sym}` : ""}; isolated margin, ${(mm * 100).toFixed(2)}% maintenance margin):`,
    ...rows,
    `Highest leverage that 90% of entries survived: ${safe(0.9)}; 99% of entries: ${safe(0.99)}.`,
    "Fees and funding not included. Interactive version: https://signalcheckerhq.org/leverage-survival-calculator/?utm_source=mcp", NFA].join("\n"));
}

// The closing lines of a signal check, in the answer's language (the check itself is already translated).
const DEMO = "https://signalcheckerhq.org/{p}signal-checker-demo/?utm_source=mcp";
export const CHECK_FOOT = {
  en: "Check more calls or a whole channel: " + DEMO.replace("{p}", "") + "\nPast prices, not a forecast. Not financial advice.",
  es: "Comprueba más señales o un canal entero: " + DEMO.replace("{p}", "es/") + "\nPrecios pasados, no una previsión. No es asesoramiento financiero.",
  ru: "Проверить больше сигналов или весь канал: " + DEMO.replace("{p}", "ru/") + "\nПрошлые цены, не прогноз. Не финансовый совет.",
  id: "Cek lebih banyak sinyal atau seluruh channel: " + DEMO.replace("{p}", "") + "\nHarga masa lalu, bukan prediksi. Bukan nasihat keuangan.",
  ar: "افحص توصيات أكثر أو قناة كاملة: " + DEMO.replace("{p}", "") + "\nأسعار سابقة، لا توقعات. ليس نصيحة مالية."
};

export async function checkSignal(a, nowMs = Date.now()) {
  const text = typeof a.text === "string" ? a.text.slice(0, 5000) : "";
  if (!text.trim()) return err("Need the signal text.");
  let posted = null;
  if (a.posted_at) { posted = Date.parse(a.posted_at); if (!isFinite(posted)) return err("posted_at must be an ISO 8601 date and time, e.g. 2026-11-20T14:00:00Z."); }
  const lang = ["en", "es", "ru", "id", "ar"].includes(a.lang) ? a.lang : "en";
  const r = await checkMessage(text, posted, lang, nowMs);
  let t = htmlToText(r.html); const cut = t.indexOf("\n\n" + t.split("\n").find(x => x.includes("utm_source=telegram")));
  if (cut > 0) t = t.slice(0, cut);
  const out = txt(t + "\n\n" + CHECK_FOOT[lang]);
  out.structuredContent = { calls: r.calls || [], only_first_3_checked: !!r.more, method: "https://signalcheckerhq.org/mcp-server/" };
  return out;
}

export async function leverageCeiling(a, fetcher = fetch) {
  let d;
  try { const r = await fetcher("https://signalcheckerhq.org/leverage-ceiling/data.json"); if (!r.ok) throw new Error(r.status); d = await r.json(); }
  catch (e) { return err("The Leverage Ceiling data didn't load just now. Try again in a minute."); }
  const want = typeof a.coin === "string" && a.coin.trim() ? a.coin.trim().toUpperCase() : null;
  if (want && !d.coins[want]) return err(`No Leverage Ceiling for ${want}. Covered: ${Object.keys(d.coins).join(", ")}. Use leverage_survival for other coins.`);
  const ago = (h, k) => (h && h.length > k ? h[h.length - 1 - k][1] : null);
  const line = (c, v) => {
    const k = v.ceiling, w7 = ago(v.history_1d_long, 7), w30 = ago(v.history_1d_long, 30);
    return `${v.name} (${c}): 1-day long ${k["1d_long"]}x, 1-day short ${k["1d_short"]}x, 1-week long ${k["1w_long"]}x, 1-week short ${k["1w_short"]}x` +
      (w7 != null ? ` · 1-day long 7 days ago ${w7}x` : "") + (w30 != null ? `, 30 days ago ${w30}x` : ""); // Dec 31: one link per answer (below), not one per coin
  };
  const rows = Object.entries(d.coins).filter(([c]) => !want || c === want).map(([c, v]) => line(c, v));
  return txt([`Leverage Ceiling (made ${d.made}): the highest leverage that 99 in 100 real entries survived over the last 1,000 hours, ${d.source}.`, ...rows,
    (want ? `Chart for ${want}: ${d.coins[want].page}?utm_source=mcp` : "All coins and chart: https://signalcheckerhq.org/leverage-ceiling/?utm_source=mcp"), "Data: CC BY 4.0, credit SignalCheckerHQ. Past price moves, fees and funding not included. Not a forecast, not financial advice."].join("\n"));
}

const usdP = (x) => "$" + (x >= 100 ? Math.round(x).toLocaleString("en-US") : x >= 1 ? x.toFixed(2) : x.toPrecision(3));
export async function crashCheck(a, fetcher = fetch) {
  let d;
  try { const r = await fetcher("https://signalcheckerhq.org/crash-check/data.json"); if (!r.ok) throw new Error(r.status); d = await r.json(); }
  catch (e) { return err("The Crash Check data didn't load just now. Try again in a minute."); }
  const want = typeof a.coin === "string" && a.coin.trim() ? a.coin.trim().toUpperCase() : null;
  const win = ["biggest", "last24", "rally"].includes(a.window) ? [a.window] : a.window === "all" ? ["biggest", "last24", "rally"] : ["biggest", "last24"];
  const any = d.events && d.events[win[0]] && d.events[win[0]].coins;
  if (!any) return err("The Crash Check data didn't load just now. Try again in a minute.");
  if (want && !any[want]) return err(`No Crash Check for ${want}. Covered: ${Object.keys(any).join(", ")}. Use leverage_survival for other coins.`);
  const show = [5, 10, 20, 50].filter((L) => d.levs.includes(L));
  const head = { biggest: "Biggest 24-hour Bitcoin drop of the last 30 days", last24: "Last 24 hours" };
  const out = [`SignalCheckerHQ Crash Check (made ${d.made}; ${d.source}). For each ${d.win_h}-hour window: each coin's move, the share of the ${d.win_h} hourly entries liquidated (longs in a drop, before the bottom; shorts in a rise, before the top), and the highest leverage that survived from the worst entry.`];
  for (const w of win) {
    const e = d.events[w]; if (!e) continue;
    if (w === "rally") {
      out.push("", `Biggest 24-hour Bitcoin rise of the last 30 days, for SHORTS (top ${e.top}):`);
      for (const [c, v] of Object.entries(e.coins)) {
        if (want && c !== want) continue;
        const liq = show.map((L) => `${L}x ${v.liq[String(L)]}%`).join(", ");
        out.push(`${v.name} (${c}): rose ${v.rise}% (${usdP(v.lo)} to ${usdP(v.hi)}); shorts liquidated: ${liq}; a short opened at the bottom survived up to ${v.bot_lev ? v.bot_lev + "x" : "no leverage tested"}.`);
      }
      continue;
    }
    out.push("", `${head[w]} (bottom ${e.bottom}):`);
    for (const [c, v] of Object.entries(e.coins)) {
      if (want && c !== want) continue;
      const liq = show.map((L) => `${L}x ${v.liq[String(L)]}%`).join(", ");
      out.push(`${v.name} (${c}): fell ${v.drop}% (${usdP(v.hi)} to ${usdP(v.lo)}); longs liquidated: ${liq}; a long opened at the top survived up to ${v.top_lev ? v.top_lev + "x" : "no leverage tested"}.`);
    }
  }
  out.push("", "Full table and chart: https://signalcheckerhq.org/crash-check/?utm_source=mcp",
    "Lows differ by exchange (brief wicks). Data: CC BY 4.0, credit SignalCheckerHQ. Past price moves, fees and funding not included. Not a forecast, not financial advice.");
  return txt(out.join("\n"));
}

export async function callTool(name, args, nowMs) {
  args = args && typeof args === "object" ? args : {};
  if (name === "liquidation_price") return liquidationPrice(args);
  if (name === "position_size") return positionSize(args);
  if (name === "leverage_survival") return leverageSurvival(args, nowMs);
  if (name === "check_signal_call") return checkSignal(args, nowMs);
  if (name === "leverage_ceiling") return leverageCeiling(args);
  if (name === "crash_check") return crashCheck(args);
  return null;
}

const INSTRUCTIONS = "SignalCheckerHQ checks crypto trading claims on real prices with fees counted. If the user has no specific question yet, start by calling leverage_ceiling with no coin and show the result, then offer the other checks. Use check_signal_call when a user shares a signal post and asks whether it really won; liquidation_price and position_size for planning a leveraged trade; leverage_survival to show how often each leverage was liquidated on a coin's real hourly prices; leverage_ceiling for today's daily Leverage Ceiling on 12 major coins; crash_check for which leverage survived the latest and the biggest recent crypto drop (and, with window 'rally', the biggest recent rise for shorts). All tools are free and read-only. Results are about past prices, not forecasts or advice.";

export async function handleRpc(m, nowMs = Date.now()) {
  if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return { jsonrpc: "2.0", id: m && m.id !== undefined ? m.id : null, error: { code: -32600, message: "Invalid Request" } };
  const id = m.id, isNote = id === undefined || id === null;
  const ok = result => (isNote ? null : { jsonrpc: "2.0", id, result });
  const bad = (code, message) => (isNote ? null : { jsonrpc: "2.0", id, error: { code, message } });
  const p = m.params || {};
  switch (m.method) {
    case "initialize": {
      const v = PROTOCOLS.includes(p.protocolVersion) ? p.protocolVersion : PROTOCOLS[0];
      return ok({ protocolVersion: v, capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "signalcheckerhq", title: "SignalCheckerHQ", version: VERSION, websiteUrl: "https://signalcheckerhq.org/mcp-server/", icons: [{ src: "https://signalcheckerhq.org/assets/img/icon.png", mimeType: "image/png", sizes: ["256x256"] }] }, instructions: INSTRUCTIONS });
    }
    case "ping": return ok({});
    case "tools/list": return ok({ tools: TOOLS });
    case "tools/call": {
      if (!TOOLS.some(t => t.name === p.name)) return bad(-32602, "Unknown tool: " + p.name);
      try { return ok(await tool(p.name, { "mcp.method": "tools/call" }, async () => { const r = await callTool(p.name, p.arguments, nowMs); note({ "tool.is_error": !!(r && r.isError), "tool.calls_returned": r && r.structuredContent && r.structuredContent.calls ? r.structuredContent.calls.length : null }); return r; })); }
      catch (e) { return ok(err("The check failed: " + (e && e.message || "error") + ". Try again in a minute.")); }
    }
    case "resources/list": return ok({ resources: [] });
    case "prompts/list": return ok({ prompts: [] });
    default:
      if (m.method.startsWith("notifications/")) return null;
      return bad(-32601, "Method not found: " + m.method);
  }
}

const J = (o, status = 200, extra = {}) => new Response(o === null ? null : JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS, ...extra } });

export async function onRequestOptions() { return new Response(null, { status: 204, headers: CORS }); }

export async function onRequestGet({ request }) {
  // No server-to-client stream: MCP clients get 405 here, as the spec allows. People who open the address get the info page.
  if ((request.headers.get("accept") || "").includes("text/event-stream")) return new Response(null, { status: 405, headers: { allow: "POST, OPTIONS", ...CORS } });
  return Response.redirect(new URL("/mcp-server/", request.url).toString(), 302);
}

// How many times each tool is used per day (KV "mcp:<date>:<tool>"; only the count, never the request). Read with /api/tg?stats=1.
export async function countTools(msgs, kv, day = new Date().toISOString().slice(0, 10)) {
  if (!kv) return;
  for (const m of msgs) {
    if (!m || m.method !== "tools/call" || !m.params || !TOOLS.some(t => t.name === m.params.name)) continue;
    const k = `mcp:${day}:${m.params.name}`;
    await kv.put(k, String(parseInt((await kv.get(k)) || "0", 10) + 1), { expirationTtl: 60 * 60 * 24 * 400 });
  }
}

export async function handlePost({ request, env, waitUntil }) {
  let body;
  try { body = await request.json(); } catch (e) { return J({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }
  const cnt = countTools(Array.isArray(body) ? body.slice(0, 10) : [body], env && env.SUBSCRIBERS).catch(() => {});
  if (waitUntil) waitUntil(cnt);
  if (Array.isArray(body)) {
    if (!body.length || body.length > 10) return J({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, 400);
    const out = (await Promise.all(body.map(x => handleRpc(x)))).filter(Boolean);
    return out.length ? J(out) : new Response(null, { status: 202, headers: CORS });
  }
  const r = await handleRpc(body);
  return r ? J(r) : new Response(null, { status: 202, headers: CORS });
}

// Sentry Agent Tracing runs first (does nothing without SENTRY_DSN), then the MCP handler.
export const onRequestPost = [sentryMiddleware, handlePost];
