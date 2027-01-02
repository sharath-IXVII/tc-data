// Long history: data/<SYMBOL>/<TF>.a.json, up to 3 years or 80,000 candles, next to the main file.
// Built once (page by page, over a few runs), then only topped up from the main file.
import fs from 'fs';
import path from 'path';

export const ARCHIVE = { '15m': 60, '1H': 60, '30m': 60, '5m': 40, '1m': 8 }; // timeframe -> days between top-ups; the main file always reaches back further
const MAX = 80000, DAY = 86400, YEARS3 = 1100 * DAY;
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

/** page(limit, endSec) gives candles before endSec. Returns 'ok', 'built', 'topped up' or 'waiting'. */
export async function archive(dir, s, tf, page, hasTime = () => true, now = Math.floor(Date.now() / 1000)) {
  const file = path.join(dir, tf + '.a.json'), main = read(path.join(dir, tf + '.json'));
  if (!main?.b?.length || main.src !== 'mid') return 'waiting';
  const old = read(file), from = now - YEARS3;
  const write = (b, done) => fs.writeFileSync(file, JSON.stringify({ s, tf, u: now, src: 'mid', done, b }));
  // finished candles only: the newest ones may still change
  let bars = main.b.filter((r) => r[0] < now - DAY);
  const joined = old?.b?.length && old.b.at(-1)[0] >= bars[0][0];
  if (joined && old.done && now - old.b.at(-1)[0] < ARCHIVE[tf] * DAY) return 'ok';
  if (joined) bars = old.b.filter((r) => r[0] < bars[0][0]).concat(bars);
  let done = !!(joined && old.done);
  const start = bars.length;
  while (!done) {
    if (bars.length >= MAX || bars[0][0] <= from) { done = true; break; }
    if (!hasTime()) break;
    let add;
    try { add = (await page(1999, bars[0][0])).filter((c) => c.time < bars[0][0]); } catch { break; } // the next run carries on from here
    if (!add.length) { done = true; break; }
    bars = add.map((c) => [c.time, +c.open, +c.high, +c.low, +c.close, Math.round((c.volume || 0) * 1000) / 1000]).concat(bars);
  }
  if (!done && bars.length === start && joined) return 'waiting';
  write(bars.filter((r) => r[0] > from - 30 * DAY).slice(-MAX), done);
  return start === bars.length ? 'topped up' : done ? 'built' : 'part ' + bars.length;
}
