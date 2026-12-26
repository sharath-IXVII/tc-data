// True spot candles (middle of the buy and sell price) for metals and major FX from the Dukascopy chart feed.
// Shared by the web server and the Android app so both build identical candles.

export const DUKA_INSTRUMENTS = {
  XAUUSD: 'XAU/USD',
  XAGUSD: 'XAG/USD',
  EURUSD: 'EUR/USD',
  GBPUSD: 'GBP/USD',
  USDJPY: 'USD/JPY',
};

export const DUKA_HEADERS = {
  Referer: 'https://freeserv.dukascopy.com/2.0/?path=chart/index',
  'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36',
};

// timeframe -> source interval, seconds per source bar, and whether buckets follow the 17:00 New York session
const PLAN = {
  '1m': { iv: '1MIN', sec: 60 },
  '3m': { iv: '1MIN', sec: 60, agg: 180 },
  '5m': { iv: '5MIN', sec: 300 },
  '15m': { iv: '15MIN', sec: 900 },
  '30m': { iv: '30MIN', sec: 1800 },
  '1H': { iv: '1HOUR', sec: 3600 },
  '2H': { iv: '1HOUR', sec: 3600, agg: 7200, session: true },
  '4H': { iv: '1HOUR', sec: 3600, agg: 14400, session: true },
  '1D': { iv: '1HOUR', sec: 3600, agg: 86400, session: true },
  '1W': { iv: '1DAY', sec: 86400, agg: 604800, session: true },
  '1M': { iv: '1MONTH', sec: 2592000 },
};

export function dukaUrl(instrument, iv, limit, endMs, side = 'B') {
  const q = new URLSearchParams({
    path: 'chart/json3',
    instrument,
    offer_side: side,
    interval: iv,
    splits: 'true',
    stocks: 'true',
    limit: String(limit),
    time_direction: 'P',
    timestamp: String(endMs),
    jsonp: '_cb',
  });
  return 'https://freeserv.dukascopy.com/2.0/index.php?' + q;
}

export function parseDuka(text) {
  const s = String(text || '');
  const a = s.indexOf('('), b = s.lastIndexOf(')');
  if (a < 0 || b < a) return [];
  let rows;
  try { rows = JSON.parse(s.slice(a + 1, b)); } catch { return []; }
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 5) continue;
    const [t, o, h, l, c, v] = r.map(Number);
    if (![t, o, h, l, c].every(Number.isFinite) || c <= 0) continue;
    out.push({ time: Math.floor(t / 1000), open: o, high: Math.max(h, o, c), low: Math.min(l, o, c), close: c, volume: Number.isFinite(v) ? Math.round(v * 1000) / 1000 : 0 });
  }
  return out.sort((x, y) => x.time - y.time);
}

// Last known half of the buy/sell difference, per instrument (live prices only).
const halfSpread = new Map(); // instrument -> { half, at }
const tidy = (x) => Math.round(x * 1e6) / 1e6;

/** Middle price candles from sell-side and buy-side candles. A bar with no buy side uses the nearest earlier spread. */
export function midRows(bid, ask, half) {
  const byTime = new Map(ask.map((r) => [r.time, r]));
  let h = half;
  const first = bid.find((b) => byTime.has(b.time));
  if (first) h = (byTime.get(first.time).close - first.close) / 2;
  if (h === undefined) return { rows: [], half: undefined };
  const rows = bid.map((b) => {
    const a = byTime.get(b.time);
    if (a) h = (a.close - b.close) / 2;
    const m = (k) => tidy(a ? (a[k] + b[k]) / 2 : b[k] + h);
    return { time: b.time, open: m('open'), high: m('high'), low: m('low'), close: m('close'), volume: b.volume };
  });
  return { rows, half: h };
}

// Finished bars do not change, so live requests reuse them; only the 1-second bars are asked for every
// time (their buy side every 10 s). fetchDukaCandles fills any part newer than the reused bars.
// This keeps the free feed's rate limit far away: about half the calls of one-sided prices without reuse.
const memo = new Map(); // key -> { at, ttl, job }
const TTL = { '1SEC': 800, '1MIN': 20_000 };
const SPREAD_MS = 10_000;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
// One retry, so a single hiccup never shows on the chart (if the feed says we ask too fast, the line below rests first).
const twice = (f) => f().catch(async (e) => { await pause(100); return f(); });

// The free feed refuses fast bursts (it gives no number; about 150 calls a minute was too much in Dec 2026), so all
// calls share one budget: a burst, then a steady rate. Order: 0 live price, 1 the chart on screen,
// 2 background preloading, which always leaves some calls spare for the other two.
export const PACE = { burst: 24, perSec: 1.5, spare: 12, tickMs: 600 };
const budget = { left: Infinity, at: 0, restUntil: 0 };
const waiting = []; // { rank, key, start }
let pumping = false;
async function pump() {
  if (pumping) return;
  pumping = true;
  while (waiting.length) {
    const now = Date.now(), past = now - budget.at;
    budget.left = Math.min(PACE.burst, budget.left + (Math.max(0, past) / 1000) * PACE.perSec);
    budget.at = now;
    if (budget.restUntil > now + 5000) budget.restUntil = 0; // the device clock was set back
    let next = 0;
    for (let i = 1; i < waiting.length; i++) if (waiting[i].rank < waiting[next].rank) next = i;
    if (now < budget.restUntil || budget.left < 1 + (waiting[next].rank === 2 ? PACE.spare : 0)) { await pause(100); continue; }
    budget.left--;
    waiting.splice(next, 1)[0].start();
  }
  pumping = false;
}
const tooFast = (x) => { if (/too many requests|\b429\b/i.test(x)) { budget.left = 0; budget.restUntil = Date.now() + 5000; } };
function paced(rank, key, run) {
  return new Promise((done, fail) => {
    waiting.push({ rank, key, start: () => run().then(done, (e) => { tooFast(String(e?.message)); fail(e); }) });
    pump();
  });
}

// The more markets are followed at once, the longer each newest price is shared (one market: PACE.tickMs).
const watched = new Map(); // instrument -> { last, before }: times of the last two live requests
function following(instrument) {
  const now = Date.now();
  watched.set(instrument, { last: now, before: watched.get(instrument)?.last ?? 0 });
  let n = 0;
  for (const [k, t] of watched) { if (Math.abs(now - t.last) > 15_000) watched.delete(k); else if (t.last - t.before < 15_000) n++; }
  return Math.max(1, n);
}
const roundUp = (n, steps) => steps.find((x) => x >= n) ?? steps[steps.length - 1];

function midBars(get, instrument, iv, limit, endMs, low = false) {
  const live = endMs === undefined;
  const n = live && iv === '1SEC' ? following(instrument) : watched.size || 1;
  const tick = Math.max(TTL['1SEC'], n * PACE.tickMs);
  const ttl = !live ? 600_000 : iv === '1SEC' ? tick : iv === '1MIN' ? Math.min(60_000, TTL[iv] * n) : 240_000;
  const rank = low ? 2 : live && iv === '1SEC' ? 0 : 1;
  const key = [instrument, iv, live ? 'live' : endMs].join('|');
  const hit = memo.get(key);
  if (hit && Math.abs(Date.now() - hit.at) < hit.ttl && hit.limit >= limit) {
    for (const w of waiting) if (w.key === key && w.rank > rank) w.rank = rank; // now wanted on screen too
    return hit.job;
  }
  const end = live ? Date.now() + 60_000 : endMs;
  const side = (x) => paced(rank, key, () => get(dukaUrl(instrument, iv, limit, end, x))).then((t) => {
    if (!String(t).startsWith('_cb(')) tooFast(String(t).slice(0, 200));
    if (!/^\s*_cb\(/.test(String(t))) throw new Error('Feed reply: ' + String(t).slice(0, 60)); // an error page, not 'no candles'
    return parseDuka(t);
  });
  const known = live ? halfSpread.get(instrument) : undefined;
  const reuse = iv === '1SEC' && known && Math.abs(Date.now() - known.at) < Math.max(SPREAD_MS, 5 * tick);
  const job = Promise.all([side('B'), reuse ? [] : side('A').catch(() => [])]).then(([bid, ask]) => {
    if (!bid.length) return [];
    const { rows, half } = midRows(bid, ask, known?.half);
    if (!rows.length) throw new Error('Buy prices unavailable');
    if (iv === '1SEC' && live && ask.length) halfSpread.set(instrument, { half, at: Date.now() });
    return rows;
  });
  memo.set(key, { at: Date.now(), ttl, limit, job });
  job.then((rows) => { if (!rows.length) memo.delete(key); }, () => memo.delete(key));
  while (memo.size > 40) memo.delete(memo.keys().next().value);
  return job;
}

// Offset (seconds) of 17:00 New York from UTC midnight for a given time, DST aware.
function sessionOffset(tSec) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false, timeZoneName: 'shortOffset' }).formatToParts(new Date(tSec * 1000));
  const tz = parts.find((p) => p.type === 'timeZoneName')?.value || 'GMT-5';
  const off = Number((tz.match(/GMT([+-]\d+)/) || [0, -5])[1]);
  return ((17 - off) % 24) * 3600; // e.g. 22:00 UTC in winter, 21:00 UTC in summer
}

const WEEK_ANCHOR = 3 * 86400; // epoch is a Thursday; weeks start on Sunday's session open

function bucketStart(t, agg, session) {
  if (agg === 604800) {
    const off = sessionOffset(t);
    return Math.floor((t - off - WEEK_ANCHOR) / agg) * agg + off + WEEK_ANCHOR;
  }
  if (!session) return Math.floor(t / agg) * agg;
  const off = sessionOffset(t);
  return Math.floor((t - off) / agg) * agg + off;
}

export function aggregateDuka(bars, agg, session) {
  const map = new Map();
  for (const b of bars) {
    const k = bucketStart(b.time, agg, session);
    const p = map.get(k);
    if (!p) map.set(k, { ...b, time: k });
    else {
      p.high = Math.max(p.high, b.high);
      p.low = Math.min(p.low, b.low);
      p.close = b.close;
      p.volume += b.volume;
    }
  }
  return [...map.values()].sort((x, y) => x.time - y.time);
}

/** get(url) must resolve to the response text. */
// low: background preloading, which waits for spare calls.
export async function fetchDukaCandles(get, symbol, timeframe, limit = 500, endTimeSec, low = false) {
  const instrument = DUKA_INSTRUMENTS[symbol];
  const plan = PLAN[timeframe];
  if (!instrument || !plan) throw new Error('Unsupported spot symbol');
  const ratio = plan.agg ? Math.ceil(plan.agg / plan.sec) : 1;
  let need = Math.min(limit * ratio + ratio, plan.agg === 86400 ? 2000 : plan.agg === 604800 ? 2000 : 6000);
  const end = endTimeSec ? endTimeSec * 1000 : Date.now() + 60000;
  // Pages are fetched in parallel; spacing them by 2000 bars of clock time leaves no gaps (weekends only add overlap).
  const pages = Math.min(6, Math.max(1, Math.ceil(need / 2000)));
  const results = await Promise.all(
    Array.from({ length: pages }, (_, i) => {
      const page = () => midBars(get, instrument, plan.iv, Math.min(2000, need), endTimeSec ? end - i * 2000 * plan.sec * 1000 : i ? Math.ceil(end / 3600_000) * 3600_000 - i * 2000 * plan.sec * 1000 : undefined, low);
      return twice(page).catch((e) => { if (!i) throw e; return null; });
    })
  );
  // An older page that failed twice would leave a hole: keep only the unbroken newest part.
  const broken = results.indexOf(null);
  if (broken > 0) results.length = broken;
  const seen = new Map();
  for (const rows of results) for (const r of rows) seen.set(r.time, r);
  let raw = [...seen.values()];
  raw.sort((a, b) => a.time - b.time);
  if (endTimeSec) {
    const bars = plan.agg ? aggregateDuka(raw, plan.agg, !!plan.session) : raw;
    return bars.filter((x) => x.time < endTimeSec).slice(-limit);
  }
  // The feed's 5m+ intervals hold finished bars only: add the newest hours and minutes, then build candles.
  const tfSec = { '1m': 60, '3m': 180, '5m': 300, '15m': 900, '30m': 1800, '1H': 3600, '2H': 7200, '4H': 14400, '1D': 86400, '1W': 604800 }[timeframe];
  if (tfSec && raw.length) {
    const from = raw[raw.length - 1].time + plan.sec;
    const now = Math.floor(Date.now() / 1000);
    if (now > from) {
      let tail = [];
      if (now - from >= 3600) {
        const hourly = await twice(() => midBars(get, instrument, '1HOUR', roundUp(Math.ceil((now - from) / 3600) + 2, [30, 200, 2000]), undefined, low));
        tail = hourly.filter((x) => x.time >= from);
      }
      const minFrom = tail.length ? tail[tail.length - 1].time + 3600 : from;
      if (now - minFrom >= 60) {
        const minutes = await twice(() => midBars(get, instrument, '1MIN', roundUp(Math.ceil((now - minFrom) / 60) + 3, [20, 70, 300, 2000]), undefined, low));
        tail = tail.concat(minutes.filter((x) => x.time >= minFrom));
      }
      // The forming minute, from 1-second bars (about one second behind the market).
      const secFrom = tail.length && tail[tail.length - 1].time >= minFrom ? tail[tail.length - 1].time + 60 : minFrom;
      const seconds = await twice(() => midBars(get, instrument, '1SEC', Math.min(400, Math.max(5, now - secFrom + 5)), undefined, low));
      raw = raw.concat(tail, seconds.filter((x) => x.time >= secFrom));
    }
  }
  let bars = tfSec ? aggregateDuka(raw, tfSec, timeframe === '1W' || !!plan.session) : raw;
  if (timeframe === '1D' && bars.length && bars.length < limit) {
    // Older days from the daily feed, labelled with the session that opens the evening before.
    const older = (await midBars(get, instrument, '1DAY', Math.min(2000, limit - bars.length + 5), bars[0].time * 1000, low))
      .map((x) => ({ ...x, time: bucketStart(x.time + 43200, 86400, true) }))
      .filter((x) => x.time < bars[0].time);
    bars = older.concat(bars.slice(1));
  }
  if (timeframe === '1M' && bars.length) {
    // The monthly feed is refreshed only now and then: build the newest months from the live daily candles.
    const monthOf = (t) => { const d = new Date((t + 43200) * 1000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000; };
    const days = await fetchDukaCandles(get, symbol, '1D', 70, undefined, low);
    const fresh = new Map();
    for (const d of days) {
      const k = monthOf(d.time), m = fresh.get(k);
      if (!m) fresh.set(k, { ...d, time: k });
      else { m.high = Math.max(m.high, d.high); m.low = Math.min(m.low, d.low); m.close = d.close; m.volume += d.volume; }
    }
    fresh.delete(days.length ? monthOf(days[0].time) : 0); // the first month may be incomplete
    const from = Math.min(...fresh.keys());
    if (fresh.size) bars = bars.filter((b) => b.time < from).concat([...fresh.values()]);
  }
  return bars.slice(-limit);
}
