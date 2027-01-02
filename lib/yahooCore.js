import { aggregate, calendarBars, cleanBars } from './bars.js';

// symbol -> { t, p }: the source's latest real quote (time in seconds, price)
export const LAST_QUOTE = new Map();

export const INTERVAL_MAP = {
  '1m': { yInterval: '1m', range: '7d', agg: null, ttl: 4000 },
  '3m': { yInterval: '1m', range: '5d', agg: '3m', ttl: 4000 },
  '5m': { yInterval: '5m', range: '60d', agg: null, ttl: 4000 },
  '15m': { yInterval: '15m', range: '60d', agg: null, ttl: 5000 },
  '30m': { yInterval: '30m', range: '60d', agg: null, ttl: 5000 },
  '1H': { yInterval: '1h', range: '730d', agg: null, ttl: 8000 },
  '2H': { yInterval: '1h', range: '730d', agg: '2H', ttl: 8000 },
  '4H': { yInterval: '1h', range: '730d', agg: '4H', ttl: 8000 },
  '1D': { yInterval: '1d', range: 'max', agg: null, ttl: 30000 },
  '1W': { yInterval: '1wk', range: 'max', agg: null, ttl: 60000 },
  '1M': { yInterval: '1d', range: 'max', agg: '1M', ttl: 60000 },
};

export const RANGE_SECONDS = {
  '5d': 5 * 86400,
  '7d': 7 * 86400,
  '60d': 58 * 86400,
  '730d': 700 * 86400,
  '5y': 5 * 365 * 86400,
  '10y': 10 * 365 * 86400,
  max: 25 * 365 * 86400,
};

export function parseYahooChart(payload, timeframe, zone = 'UTC', eveningSession = false, limit = 500) {
  const result = payload?.chart?.result?.[0];
  if (!result) return [];
  const timestamps = result.timestamp || [];
  const quote = result.indicators?.quote?.[0] || {};
  const opens = quote.open || [];
  const highs = quote.high || [];
  const lows = quote.low || [];
  const closes = quote.close || [];
  const volumes = quote.volume || [];

  const raw = [];
  for (let i = 0; i < timestamps.length; i++) {
    const time = Number(timestamps[i]);
    const close = Number(closes[i]);
    if (!Number.isSafeInteger(time) || !Number.isFinite(close) || close <= 0) continue;
    const open = Number.isFinite(Number(opens[i])) && Number(opens[i]) > 0 ? Number(opens[i]) : close;
    const high = Number.isFinite(Number(highs[i])) && Number(highs[i]) > 0 ? Math.max(Number(highs[i]), open, close) : Math.max(open, close);
    const low = Number.isFinite(Number(lows[i])) && Number(lows[i]) > 0 ? Math.min(Number(lows[i]), open, close) : Math.min(open, close);
    const volume = Number.isFinite(Number(volumes[i])) && Number(volumes[i]) >= 0 ? Number(volumes[i]) : 0;
    raw.push({ time, open, high, low, close, volume });
  }

  const mTime = Number(result.meta?.regularMarketTime);
  const mPrice = Number(result.meta?.regularMarketPrice);
  const sym = result.meta?.symbol;
  if (sym && Number.isSafeInteger(mTime) && mPrice > 0) {
    const prev = LAST_QUOTE.get(sym);
    if (!prev || mTime >= prev.t) LAST_QUOTE.set(sym, { t: mTime, p: mPrice });
  }
  const lastRaw = raw.at(-1);
  if (Number.isSafeInteger(mTime) && mTime > 0 && Number.isFinite(mPrice) && mPrice > 0) {
    if (!lastRaw || mTime >= lastRaw.time) {
      raw.push({ time: mTime, open: mPrice, high: mPrice, low: mPrice, close: mPrice, volume: 0 });
    }
  }

  let bars = cleanBars(raw);
  if (['1D', '1W', '1M'].includes(timeframe)) bars = calendarBars(bars, timeframe, zone);
  else bars = aggregate(bars, timeframe, zone, eveningSession);
  return bars.slice(-limit);
}


/** Query string for a Yahoo v8 chart request. */
export function yahooParams(timeframe, endTimeSec, eveningSession = false, limit = 0) {
  const spec = INTERVAL_MAP[timeframe];
  if (!spec) throw Error('Unsupported timeframe');
  const params = new URLSearchParams({ interval: spec.yInterval, includePrePost: eveningSession ? 'true' : 'false', events: 'div,splits' });
  const STEP = { '1m': 60, '3m': 180, '5m': 300, '15m': 900, '30m': 1800, '1H': 3600, '2H': 7200, '4H': 14400, '1D': 86400, '1W': 604800, '1M': 2678400 };
  if (endTimeSec !== undefined && Number.isFinite(Number(endTimeSec))) {
    // History page: only ask for about `limit` bars before endTime, and never before Yahoo's
    // intraday window (it answers 422 when period1 is older than e.g. 730 days for 1h, 60 days for 15m).
    const now = Math.floor(Date.now() / 1000);
    const p2 = Math.min(now, Math.floor(Number(endTimeSec)));
    const step = STEP[timeframe];
    const want = Math.ceil((limit > 0 ? limit : 500) * step * (step < 86400 ? 5.5 : 1.6)) + 4 * 86400;
    let p1 = p2 - want;
    if (spec.range !== 'max') p1 = Math.max(p1, now - (RANGE_SECONDS[spec.range] || 60 * 86400) + 3600);
    params.set('period1', String(Math.max(0, p1)));
    params.set('period2', String(p2));
  } else if (limit > 0 && limit <= 1000) {
    // Only download what is needed: ~limit bars (x5.5 intraday for 6.5h stock sessions, x1.6 daily+ for weekends/holidays)
    const step = { '1m': 60, '3m': 180, '5m': 300, '15m': 900, '30m': 1800, '1H': 3600, '2H': 7200, '4H': 14400, '1D': 86400, '1W': 604800, '1M': 2678400 }[timeframe];
    const now = Math.floor(Date.now() / 1000);
    const maxSpan = spec.range === 'max' ? now : RANGE_SECONDS[spec.range] || 60 * 86400;
    params.set('period1', String(Math.max(0, now - Math.min(maxSpan, Math.ceil(limit * step * (step < 86400 ? 5.5 : 1.6)) + 4 * 86400))));
    params.set('period2', String(now));
  } else if (spec.range === 'max') {
    // range=max makes Yahoo silently downsample (e.g. monthly -> quarterly); explicit periods do not
    params.set('period1', '0');
    params.set('period2', String(Math.floor(Date.now() / 1000)));
  } else {
    params.set('range', spec.range);
  }
  return params;
}
