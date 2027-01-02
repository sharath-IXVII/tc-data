// TC data job: keeps deep candle history for every symbol and timeframe in data/<SYMBOL>/<TF>.json.
// Runs on a schedule (GitHub Actions). Each run adds the newest bars; on first run it also backfills history.
import fs from 'fs';
import path from 'path';
import { parseYahooChart, yahooParams } from './lib/yahooCore.js';
import { DUKA_HEADERS, fetchDukaCandles } from './lib/dukaCore.js';
import { calendarBars } from './lib/bars.js';
import { collect } from './lib/econSources.js';
import { ARCHIVE, archive } from './lib/archive.js';

const SYMBOLS = JSON.parse(fs.readFileSync('symbols.json', 'utf8'));
const TFS = ['1m', '5m', '15m', '30m', '1H', '4H', '1D', '1W', '1M'];
const CAP = { '1m': 20000, '5m': 20000, '15m': 20000, '30m': 15000, '1H': 15000, '4H': 8000, '1D': 10000, '1W': 3000, '1M': 1000 };
const RECENT = 1500;
const OUT = 'data';
const RELAY = process.env.DUKA_RELAY || 'https://tc-duka-relay.tradingcanvas.workers.dev/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One Dukascopy call at a time, spaced out, so the free feed never rate-limits us.
let dukaChain = Promise.resolve();
function dukaGet(url) {
  const run = dukaChain.then(async () => {
    for (let i = 0; i < 3; i++) {
      for (const u of [url, RELAY + url.slice(url.indexOf('?'))]) {
        try {
          const t = await (await fetch(u, { headers: DUKA_HEADERS, signal: AbortSignal.timeout(15000) })).text();
          if (t.startsWith('_cb(')) { await sleep(250); return t; }
          if (/too many requests/i.test(t)) { await sleep(15000); break; } // asked too fast: wait, do not try another way
        } catch { /* try next */ }
      }
      await sleep(3000 * (i + 1));
    }
    throw new Error('spot feed unavailable');
  });
  dukaChain = run.catch(() => {});
  return run;
}

async function yahoo(sym, tf, limit, endTimeSec) {
  const params = yahooParams(tf, endTimeSec, sym.e, limit);
  if (Number(params.get('period1')) >= Number(params.get('period2'))) return [];
  for (const [i, host] of ['query1', 'query2', 'query1', 'query2', 'query1'].entries()) {
    try {
      const res = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym.y)}?${params}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36', Accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 422) return [];
      if (!res.ok) { await sleep(res.status === 429 ? 8000 * (i + 1) : 1000); continue; }
      const bars = parseYahooChart(await res.json(), tf, sym.z, sym.e, limit);
      await sleep(400);
      return endTimeSec ? bars.filter((b) => b.time < endTimeSec) : bars;
    } catch { await sleep(800); }
  }
  throw new Error('yahoo unavailable');
}

const fetchBars = (sym, tf, limit, end) => (sym.d ? fetchDukaCandles(dukaGet, sym.s, tf, limit, end) : yahoo(sym, tf, limit, end));

function merge(old, fresh) {
  if (!fresh.length) return old;
  const first = fresh[0].time;
  return old.filter((b) => b.time < first).concat(fresh);
}
const row = (b) => [b.time, +b.open, +b.high, +b.low, +b.close, Math.round((b.volume || 0) * 1000) / 1000];

async function update(sym, tf) {
  const file = path.join(OUT, sym.s, tf + '.json');
  let bars = [];
  let before = 0;
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    bars = saved.b.map(([time, open, high, low, close, volume]) => ({ time, open, high, low, close, volume }));
    // Spot files hold the middle of the buy and sell price. Files from before that change are rebuilt once.
    if (sym.d && saved.src !== 'mid') {
      if (Date.now() - t0 > 22 * 60_000) return bars.length; // no time left in this run: the next one carries on
      before = bars.length; bars = [];
    }
  } catch { /* new */ }
  // Weekly/monthly stock bars are built from the daily file (same calendar rules as the app): no extra calls.
  if (!sym.d && (tf === '1W' || tf === '1M')) {
    const daily = JSON.parse(fs.readFileSync(path.join(OUT, sym.s, '1D.json'), 'utf8')).b.map(([time, open, high, low, close, volume]) => ({ time, open, high, low, close, volume }));
    return save(sym, tf, calendarBars(daily, tf, sym.z).slice(-CAP[tf]));
  }
  // Daily stock history comes in one request (the whole record), not page by page.
  const latest = await fetchBars(sym, tf, !sym.d && tf === '1D' && !bars.length ? CAP['1D'] : bars.length ? 300 : 1000);
  // A gap between saved bars and the newest page: refetch so the series stays continuous.
  if (bars.length && latest.length && bars[bars.length - 1].time < latest[0].time) bars = [];
  bars = merge(bars, latest);
  // Backfill older history until the cap or the source has nothing older.
  for (let page = 0; bars.length && bars.length < CAP[tf] && page < (before ? 120 : 25); page++) {
    const older = await fetchBars(sym, tf, 1000, bars[0].time);
    const add = older.filter((b) => b.time < bars[0].time);
    if (!add.length) break;
    bars = add.concat(bars);
  }
  if (bars.length < before * 0.98) throw new Error('rebuilt history is shorter: ' + bars.length + ' of ' + before); // keep the old file
  return save(sym, tf, bars.slice(-CAP[tf]));
}

function save(sym, tf, bars) {
  const file = path.join(OUT, sym.s, tf + '.json');
  if (!bars.length) return 0;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const meta = { s: sym.s, tf, u: Math.floor(Date.now() / 1000), src: sym.d ? 'mid' : 'yahoo' };
  fs.writeFileSync(file, JSON.stringify({ ...meta, b: bars.map(row) }));
  fs.writeFileSync(path.join(OUT, sym.s, tf + '.r.json'), JSON.stringify({ ...meta, b: bars.slice(-RECENT).map(row) }));
  return bars.length;
}

const t0 = Date.now();
const index = {};
const problems = [];
const only = process.argv[2];
await Promise.all([0, 1, 2].map(async (lane) => {
  for (let i = lane; i < SYMBOLS.length; i += 3) {
    const sym = SYMBOLS[i];
    if (only && sym.s !== only) continue;
    index[sym.s] = {};
    for (const tf of TFS) {
      try { index[sym.s][tf] = await update(sym, tf); } catch (e) { console.log('skip', sym.s, tf, e.message); problems.push(sym.s + ' ' + tf + ': ' + e.message); }
    }
    // Stale check: on weekdays (markets open) the newest 15m bar must be under 3 hours old.
    try {
      const last = JSON.parse(fs.readFileSync(path.join(OUT, sym.s, '15m.r.json'), 'utf8')).b.at(-1)[0];
      const now = new Date(), d = now.getUTCDay(), h = now.getUTCHours();
      // Christmas and New Year: markets close early the evening before and reopen late the next day.
      const md = now.toISOString().slice(5, 10);
      const holiday = ['12-25', '01-01'].includes(md) || (['12-24', '12-31'].includes(md) && h >= 18);
      const open = !holiday && ((d >= 1 && d <= 4) || (d === 5 && h < 20) || (d === 0 && h >= 23));
      if (open && Date.now() / 1000 - last > 3 * 3600) problems.push(sym.s + ': newest 15m bar is ' + Math.round((Date.now() / 1000 - last) / 3600) + ' h old (source not updating)');
    } catch { problems.push(sym.s + ': no 15m data'); }
    console.log(sym.s, JSON.stringify(index[sym.s]), Math.round((Date.now() - t0) / 1000) + 's');
  }
}));
fs.writeFileSync(path.join(OUT, 'index.json'), JSON.stringify({ u: Math.floor(Date.now() / 1000), symbols: index }));

// Binance USDT spot pairs (base asset, price decimals) for the app's symbol list.
try {
  const ei = await (await fetch('https://data-api.binance.vision/api/v3/exchangeInfo?permissions=SPOT&symbolStatus=TRADING', { signal: AbortSignal.timeout(30000) })).json();
  const dec = (t) => { const x = String(+t); return x.includes('.') ? x.split('.')[1].length : 0; };
  const list = ei.symbols.filter((s) => s.quoteAsset === 'USDT' && s.status === 'TRADING')
    .map((s) => [s.baseAsset, dec(s.filters.find((f) => f.filterType === 'PRICE_FILTER').tickSize)]);
  if (list.length > 100) fs.writeFileSync(path.join(OUT, 'binance.json'), JSON.stringify(list));
  else problems.push('Binance pair list: only ' + list.length + ' pairs returned');
  console.log('binance pairs', list.length);
} catch (e) { console.log('binance list skipped', e.message); problems.push('Binance pair list: ' + e.message); }

// Economic calendar: published numbers, dates and announcements from the official offices.
try {
  const file = path.join(OUT, 'calendar.json');
  let old = null;
  try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run */ }
  const { errors, ...cal } = await collect(old);
  if (Object.keys(cal.points).length) fs.writeFileSync(file, JSON.stringify(cal));
  // one failed read is normal; two days without one is not
  for (const [name, at] of Object.entries(cal.ok)) if (Date.now() - at > 2 * 86400000) problems.push('Calendar ' + name + ': not read for two days');
  console.log('calendar', Object.keys(cal.points).length, 'kinds', cal.news.length, 'news', errors.join(' | '));
} catch (e) { console.log('calendar skipped', e.message); problems.push('Calendar: ' + e.message); }

// Long history for the Strategy Tester and replay, a part in each run until it is complete.
const tArchive = Date.now();
for (const tf of Object.keys(ARCHIVE)) for (const sym of SYMBOLS.filter((s) => s.d && (!only || s.s === only))) {
  const state = await archive(path.join(OUT, sym.s), sym.s, tf, (n, end) => fetchBars(sym, tf, n, end), () => Date.now() - tArchive < 9 * 60_000 && Date.now() - t0 < 25 * 60_000);
  if (state !== 'ok') console.log('archive', sym.s, tf, state);
}

// Remove data for symbols no longer carried.
for (const d of fs.readdirSync(OUT, { withFileTypes: true })) {
  if (d.isDirectory() && !SYMBOLS.some((s) => s.s === d.name)) fs.rmSync(path.join(OUT, d.name), { recursive: true });
}

// Live site check (Render may be asleep: allow a slow first reply).
try {
  const h = await (await fetch('https://trading-canvas.onrender.com/api/health', { signal: AbortSignal.timeout(90000) })).json();
  if (h.spot && h.spot !== 'ok') problems.push('Website spot gold feed: ' + h.spot);
} catch (e) { problems.push('Website not responding: ' + e.message); }

// Alert only when a problem shows in two runs in a row (one-off blips are ignored).
const hf = path.join(OUT, 'health.json');
let prev = [];
try { prev = JSON.parse(fs.readFileSync(hf, 'utf8')).problems || []; } catch { /* first run */ }
const key = (p) => p.split(':')[0];
const lasting = problems.filter((p) => prev.some((q) => key(q) === key(p)));
fs.writeFileSync(hf, JSON.stringify({ u: Math.floor(Date.now() / 1000), problems }));
fs.writeFileSync(process.env.ALERT_FILE || 'alert.txt', lasting.join('\n'));
console.log('problems', problems.length, 'lasting', lasting.length);
