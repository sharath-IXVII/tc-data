// Reads the published numbers, dates and announcements straight from the offices that publish them. No keys, no cost.
// Used by the data job (tc-data) and by the server right after a release. Every reader may fail alone: the rest still works.

const text = (s = '') => s.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, ' ').replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, c) => {
  if (c[0] === '#') { const n = c[1].toLowerCase() === 'x' ? parseInt(c.slice(2), 16) : Number(c.slice(1)); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ' '; }
  return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', ndash: '–', mdash: '—', deg: '°' }[c] ?? m;
}).replace(/\s+/g, ' ').trim();
const tag = (x, t) => (x.match(new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>`)) || [])[1];
const items = (xml) => [...xml.matchAll(/<item[\s>][\s\S]*?<\/item>/g)].map((m) => m[0]);
const pct = (v, sign = true) => (Number.isFinite(v) ? `${v < 0 ? '−' : sign && v > 0 ? '+' : ''}${Math.abs(v).toFixed(1)}%` : undefined);
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const two = (n) => String(n).padStart(2, '0');
/** "20 January 2027" or "January 28, 2027" */
export function plainDate(s = '') {
  const m = s.match(/(\d{1,2}) ([A-Za-z]+),? (\d{4})/) || (s.match(/([A-Za-z]+) (\d{1,2}),? (\d{4})/) || []).filter((_, i) => i < 4).map((x, i, a) => (i === 1 ? a[2] : i === 2 ? a[1] : x));
  const i = m?.length ? MONTHS.findIndex((x) => x.startsWith(m[2].toLowerCase().slice(0, 3))) : -1;
  return i < 0 ? undefined : `${m[3]}-${two(i + 1)}-${two(m[1])}`;
}
/** Release day in the publisher's own time zone, taken as written in a feed ("Wed, 23 Dec 2026 08:30:00 EST"). */
const feedDay = (s) => plainDate((s || '').replace(/^\w+, /, ''));

/* ---------- US labour statistics: jobs, CPI, PPI, JOLTS ---------- */
const BLS = { jobs: 'CES0000000001', rate: 'LNS14000000', pay: 'CES0500000003', cpi: 'CUSR0000SA0', cpiY: 'CUUR0000SA0', core: 'CUSR0000SA0L1E', coreY: 'CUUR0000SA0L1E', ppi: 'WPSFD4', ppiY: 'WPUFD4', jolts: 'JTS000000000000000JOL' };
export function parseBls(json) {
  if (json.status !== 'REQUEST_SUCCEEDED') throw new Error('BLS: ' + (json.message || []).join(' ').slice(0, 120));
  const s = {};
  for (const x of json.Results.series) s[x.seriesID] = new Map(x.data.filter((d) => /^M(0\d|1[0-2])$/.test(d.period) && Number(d.value)).map((d) => [`${d.year}-${d.period.slice(1)}`, Number(d.value)]));
  const back = (p, n) => { const [y, m] = p.split('-').map(Number), t = y * 12 + m - 1 - n; return `${Math.floor(t / 12)}-${two((t % 12) + 1)}`; };
  // `n` months back: a number whose comparison month is missing is left out, never guessed
  const points = (id, n, show) => { const m = s[BLS[id]] || new Map(); return [...m.keys()].sort().flatMap((p) => { const was = n ? m.get(back(p, n)) : 0; const v = was === undefined ? undefined : show(m.get(p), was); return v === undefined ? [] : [[p, v]]; }).slice(-8); };
  const change = (a, b) => pct(Math.round((a / b - 1) * 1000 + Number.EPSILON) / 10);
  const jobs = (a, b) => `${a - b < 0 ? '−' : a - b > 0 ? '+' : ''}${Math.abs(a - b)}K`;
  return {
    nfp: { by: 'period', metrics: [{ n: 'New jobs', pts: points('jobs', 1, jobs) }, { n: 'Unemployment rate', pts: points('rate', 0, (v) => pct(v, false)) }, { n: 'Hourly pay, month', pts: points('pay', 1, change) }] },
    cpi: { by: 'period', metrics: [{ n: 'Year', pts: points('cpiY', 12, change) }, { n: 'Month', pts: points('cpi', 1, change) }, { n: 'Core, year', pts: points('coreY', 12, change) }, { n: 'Core, month', pts: points('core', 1, change) }] },
    ppi: { by: 'period', metrics: [{ n: 'Month', pts: points('ppi', 1, change) }, { n: 'Year', pts: points('ppiY', 12, change) }] },
    jolts: { by: 'period', metrics: [{ n: 'Open jobs', pts: points('jolts', 0, (v) => `${(v / 1000).toFixed(2)}M`) }] },
  };
}

/* ---------- US Census Bureau ---------- */
export function parseCensus(xml) {
  const out = {};
  const find = (name) => { const x = items(xml).find((i) => text(tag(i, 'title')) === name); return x && { day: feedDay(tag(x, 'pubDate')), d: text(tag(x, 'description')) }; };
  const put = (kind, x, n, now, was) => { if (x?.day && now !== undefined) out[kind] = { by: 'release', metrics: [{ n, pts: [[x.day, now, was]] }] }; };
  for (const [kind, name] of [['retail', 'Advance Monthly Sales for Retail and Food Services'], ['durable', "Advance Monthly Manufacturers' Shipments, Inventories, and Orders"]]) {
    const x = find(name), v = [...(x?.d ?? '').matchAll(/20\d\d(?: \(r\))?: ([+\-−]?[\d.]+)[*°]* % Change/g)].map((m) => Number(m[1].replace('−', '-')));
    put(kind, x, 'Month', pct(v[0]), pct(v[1]));
  }
  for (const [kind, name] of [['housing', 'New Residential Construction'], ['newhome', 'New Home Sales']]) {
    const x = find(name), k = (s) => (s ? `${Math.round(Number(s.replace(/,/g, '')) / 1000).toLocaleString('en-US')}K` : undefined);
    put(kind, x, 'Homes a year', k(x?.d.match(/annual rate of ([\d,]+\d)/)?.[1]), k(x?.d.match(/estimate of ([\d,]+\d)/)?.[1]));
  }
  const t = find('U.S. International Trade in Goods and Services'), b = t?.d.match(/deficit in goods and services (?:increased|decreased) to \$([\d.]+) billion in \w+ from \$([\d.]+) billion/);
  if (b) put('trade', t, 'Balance', `−$${b[1]}B`, `−$${b[2]}B`);
  return out;
}

/* ---------- US Bureau of Economic Analysis ---------- */
export function parseGdp(rss) {
  const x = items(rss).find((i) => /^<item name="GDP">/.test(i)), v = (part) => { const m = tag(tag(x, 'main'), part), n = tag(m, 'percentChange')?.trim(); return n ? pct(Number(n)) : undefined; };
  const day = x && feedDay(tag(x, 'pubDate')), now = day && v('current');
  return now ? { gdp: { by: 'release', metrics: [{ n: 'Yearly rate', pts: [[day, now, v('previous')]] }] } } : {};
}
export const incomePage = (rss) => { const x = items(rss).find((i) => /^<item name="Personal Income and Outlays">/.test(i)); return x && { url: tag(x, 'link').trim(), day: feedDay(tag(x, 'pubDate')) }; };
export function parsePce(html, day) {
  const t = text(html.replace(/<script[\s\S]*?<\/script>/g, '')), num = (m) => (m ? pct((/decreased/.test(m[1]) ? -1 : 1) * Number(m[2])) : undefined);
  const year = t.match(/From the same month one year ago, the PCE price index for \w+ (increased|decreased) ([\d.]+) percent\s?\. Excluding food and energy, the PCE price index (increased|decreased) ([\d.]+) percent/);
  const row = (name) => t.match(new RegExp(`${name} (-?[\\d.]+) (-?[\\d.]+)`));
  const core = row('PCE price index excluding food and energy'), all = row('Real PCE -?[\\d.]+ -?[\\d.]+ PCE price index');
  const metrics = [];
  if (year) metrics.push({ n: 'Core, year', pts: [[day, num([0, year[3], year[4]])]] }, { n: 'Year', pts: [[day, num(year)]] });
  if (core) metrics.push({ n: 'Core, month', pts: [[day, pct(Number(core[2])), pct(Number(core[1]))]] });
  if (all) metrics.push({ n: 'Month', pts: [[day, pct(Number(all[2])), pct(Number(all[1]))]] });
  return metrics.length ? { pce: { by: 'release', metrics } } : {};
}

/* ---------- central bank rates ---------- */
/** [[day, text]] with only the days on which the rate changed */
const changes = (list) => list.filter((x, i) => !i || x[1] !== list[i - 1][1]);
const plus = (d, days) => new Date(Date.parse(d + 'T12:00Z') + days * 86400000).toISOString().slice(0, 10);
/** `said`: { day, rate } from the bank's own statement. It is there within a minute; the rate files follow a day or a week later. */
function rate(list, lag, said) {
  if (said?.day && said.rate && plus(said.day, lag) > (list.at(-1)?.[0] ?? '')) list.push([plus(said.day, lag), said.rate]);
  return { by: 'effective', lag, upto: list.at(-1)[0], metrics: [{ n: 'Rate', pts: changes(list) }] };
}
/** "3-3/4" -> 3.75 */
const mixed = (s) => { const m = s.match(/^(\d+)(?:-(\d)\/(\d))?$/); return m ? Number(m[1]) + (m[2] ? Number(m[2]) / Number(m[3]) : 0) : NaN; };
export function fedSaid(html) {
  const m = text(html).replace(/[‑–]/g, '-').match(/target range for the federal funds rate (?:by [\d/ -]+ percentage points? )?(?:to|at) ([\d/-]+) to ([\d/-]+) percent/), a = m && mixed(m[1]), b = m && mixed(m[2]);
  return a < b ? `${a.toFixed(2)}–${b.toFixed(2)}%` : undefined;
}
export function ecbSaid(html) {
  const m = text(html).match(/interest rates on the deposit facility, the main refinancing operations and the marginal lending facility will (?:be (?:increased|decreased|reduced|lowered|raised) to|remain unchanged at) ([\d.]+)%/);
  return m ? `${Number(m[1]).toFixed(2)}%` : undefined;
}
export function boeSaid(rss) {
  const x = items(rss).find((i) => /^Bank Rate .*Monetary Policy Summary/i.test(text(tag(i, 'title')))), m = x && text(tag(x, 'title')).match(/^Bank Rate [a-z ]+ ([\d.]+)%/i);
  return m ? { day: feedDay(text(tag(x, 'pubDate'))), rate: `${Number(m[1]).toFixed(2)}%` } : undefined;
}
/** The newest statement in a bank's feed, read from the bank's own site only. */
async function statement(feed, title, site, parse) {
  const x = items(await txt(feed)).find((i) => title.test(text(tag(i, 'title')))), url = x && text(tag(x, 'link'));
  return url?.startsWith(site) ? { day: feedDay(text(tag(x, 'pubDate'))), rate: parse(await txt(url)) } : undefined;
}
export const parseFed = (j, said) => ({ fomc: rate(j.refRates.filter((r) => r.targetRateTo).map((r) => [r.effectiveDate, `${r.targetRateFrom.toFixed(2)}–${r.targetRateTo.toFixed(2)}%`]).sort(), 1, said) });
export function parseEcb(j, said) {
  const o = Object.values(j.dataSets[0].series)[0].observations, days = j.structure.dimensions.observation[0].values;
  return { ecb: rate(Object.keys(o).map((k) => [days[k].id, `${Number(o[k][0]).toFixed(2)}%`]).sort(), 6, said) };
}
export const parseBoe = (csv, said) => ({ boe: rate(csv.trim().split(/\r?\n/).slice(1).map((l) => l.split(',')).map(([d, v]) => [plainDate(d), `${Number(v).toFixed(2)}%`]).filter((x) => x[0]), 0, said) });

/* ---------- UK and euro area ---------- */
const onsDay = (s) => new Date(Date.parse(s) + 7200000).toISOString().slice(0, 10); // midnight in London, written as UTC
export function parseOns(j, kind, n, sign) {
  const m = j.months.map((x) => Number(x.value)).filter(Number.isFinite), show = (i) => pct(m[i], sign);
  const i = m.length - 1, day = onsDay(j.description.releaseDate), next = plainDate(j.description.nextRelease);
  return { points: { [kind]: { by: 'release', metrics: [{ n, pts: [[day, show(i), show(i - 1)]] }] } }, dates: next ? { [kind]: [next] } : {} };
}
export function parseEuro(all, core) {
  const series = (j) => { const t = j.dimension.time.category.index; return Object.keys(t).sort().flatMap((p) => (j.value[t[p]] === undefined ? [] : [[p, pct(j.value[t[p]])]])); };
  return { ehicp: { by: 'period', metrics: [{ n: 'Year', pts: series(all) }, ...(core ? [{ n: 'Core, year', pts: series(core) }] : [])] } };
}

/* ---------- dates that publishers keep up to date ---------- */
const nyDay = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
export const parseBeaDates = (j, today) => { const list = (k) => (j[k]?.release_dates || []).map(nyDay).filter((d) => d >= today); return { gdp: list('Gross Domestic Product'), pce: list('Personal Income and Outlays') }; };
export const parseEuroDates = (j, today) => ({ ehicp: j.filter((e) => /^Flash estimate inflation euro area/i.test(e.title)).map((e) => e.start.slice(0, 10)).filter((d) => d >= today) });

/* ---------- announcements ---------- */
const FEEDS = [
  ['Federal Reserve', 'https://www.federalreserve.gov/feeds/press_monetary.xml', null],
  ['Federal Reserve', 'https://www.federalreserve.gov/feeds/speeches.xml', null, 'Speech: '],
  ['European Central Bank', 'https://www.ecb.europa.eu/rss/press.html', null],
  ['Bank of England', 'https://www.bankofengland.co.uk/rss/news', /bank rate|monetary policy|inflation|interest rate|governor|financial stability|gilt|speech/i],
  ['Bank of Japan', 'https://www.boj.or.jp/en/rss/whatsnew.xml', /monetary policy|outlook|summary of opinions|speech|governor|interest rate|foreign exchange|yen/i],
  ['Reserve Bank of India', 'https://www.rbi.org.in/pressreleases_rss.xml', /monetary policy|repo rate|governor|foreign exchange|forex|rupee|inflation|gold|interest rate|bulletin –/i],
  ['US CFTC', 'https://www.cftc.gov/RSS/RSSGP/rssgp.xml', /crypto|bitcoin|digital|forex|foreign|gold|silver|metal|futures|leverage|retail|fraud/i],
  ['US SEC', 'https://www.sec.gov/news/pressreleases.rss', /crypto|bitcoin|ether|digital asset|token|etf|stablecoin/i],
];
/* Market headlines, found with the free GDELT index (updated every 15 minutes). Only known publishers; each opens on the publisher's own page. */
const PAPERS = { 'cnbc.com': 'CNBC', 'reuters.com': 'Reuters', 'marketwatch.com': 'MarketWatch', 'rttnews.com': 'RTTNews', 'morningstar.com': 'Morningstar', 'bnnbloomberg.ca': 'BNN Bloomberg', 'businesstimes.com.sg': 'Business Times', 'thehindu.com': 'The Hindu', 'thehindubusinessline.com': 'BusinessLine', 'livemint.com': 'Mint', 'economictimes.indiatimes.com': 'Economic Times', 'moneycontrol.com': 'Moneycontrol', 'business-standard.com': 'Business Standard', 'businesstoday.in': 'Business Today', 'fxstreet.com': 'FXStreet', 'kitco.com': 'Kitco', 'investing.com': 'Investing.com', 'finance.yahoo.com': 'Yahoo Finance', 'coindesk.com': 'CoinDesk', 'cointelegraph.com': 'Cointelegraph' };
const HEADLINES = 'https://api.gdeltproject.org/api/v2/doc/doc?' + new URLSearchParams({ query: '("gold price" OR "gold prices" OR "forex" OR "federal reserve" OR "bitcoin price" OR "rupee") sourcelang:english', mode: 'artlist', maxrecords: '200', timespan: '24h', sort: 'datedesc', format: 'json' });
const MARKET = /\b(gold|silver|bullion|forex|dollar|rupee|euro|yen|sterling|pound|fed|fomc|federal reserve|rbi|ecb|bitcoin|ethereum|crypto|inflation|interest rates?|rate (cut|hike)s?|treasur(y|ies)|yields?)\b/i;
export function parseHeadlines(j) {
  const seen = new Set();
  return (j?.articles ?? []).flatMap((a) => {
    const d = String(a.domain ?? '').replace(/^www\./, ''), s = PAPERS[d], z = String(a.seendate ?? '').match(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/);
    // the index puts spaces around signs: "3 . 58 %"
    const t = text(String(a.title ?? '')).replace(/(\d) ([.,]) (\d)/g, '$1$2$3').replace(/(\d) %/g, '$1%').replace(/\$ (\d)/g, '$$$1').replace(/ ([,;:?!.])(?= |$)/g, '$1').replace(/(\w) - (\w)/g, '$1-$2').replace(/ (['’])s\b/g, '$1s').replace(/S & P/g, 'S&P').replace(/\bU\. ?S\./g, 'US').trim();
    const key = t.toLowerCase().replace(/\W/g, '').slice(0, 60);
    if (!s || !z || !MARKET.test(t) || t.length < 20 || !/^https?:\/\//.test(a.url) || seen.has(key)) return [];
    seen.add(key);
    return [{ t: t.slice(0, 220), u: String(a.url).replace(/^http:/, 'https:'), s, at: Date.UTC(+z[1], z[2] - 1, +z[3], +z[4], +z[5], +z[6]) }];
  });
}
export function parseFeed(xml, source, keep, prefix = '') {
  return items(xml).flatMap((x) => {
    const t = text(tag(x, 'title')), url = text(tag(x, 'link')), at = Date.parse(text(tag(x, 'pubDate') ?? tag(x, 'dc:date') ?? '').replace(/^(\w+, )?(\d+ \w+), /, '$2 ') + (source === 'Reserve Bank of India' ? ' +0530' : ''));
    return t && /^https:\/\//.test(url) && Number.isFinite(at) && (!keep || keep.test(t)) ? [{ t: (prefix + t).slice(0, 220), u: url, s: source, at }] : [];
  });
}

/* ---------- reading ---------- */
const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; TradingCanvas/1.0)' };
export const get = async (url, opt = {}) => { const r = await fetch(url, { headers: { ...UA, ...opt.headers }, method: opt.method, body: opt.body, signal: AbortSignal.timeout(opt.ms ?? 12000) }); if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}`); return r; };
const json = async (u, o) => (await get(u, o)).json(), txt = async (u, o) => (await get(u, o)).text();
// ONS publishes these growth rates itself. Never work them out from the rounded index: that can be 0.1 off.
const ONS = { ukcpi: ['economy/inflationandpriceindices/timeseries/d7g7/mm23', 'Year', false], ukgdp: ['economy/grossdomesticproductgdp/timeseries/ecyx/mgdp', 'Month', true], ukjobs: ['employmentandlabourmarket/peoplenotinwork/unemployment/timeseries/mgsx/lms', 'Rate', false], ukretail: ['businessindustryandtrade/retailindustry/timeseries/j5ec/drsi', 'Month', true] };
const eurostat = (code) => `https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/prc_hicp_minr?geo=EA&unit=RCH_A&coicop18=${code}&lastTimePeriod=8&format=JSON`;

/** Every reader gives { points?, dates?, news? }. */
export const READERS = {
  bls: { kinds: ['nfp', 'cpi', 'ppi', 'jolts'], read: async (now) => { const y = new Date(now).getUTCFullYear(); return { points: parseBls(await json('https://api.bls.gov/publicAPI/v1/timeseries/data/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seriesid: Object.values(BLS), startyear: String(y - 2), endyear: String(y) }) })) }; } },
  census: { kinds: ['retail', 'durable', 'housing', 'newhome', 'trade'], read: async () => ({ points: parseCensus(await txt('https://www.census.gov/economic-indicators/indicator.xml')) }) },
  bea: { kinds: ['gdp', 'pce'], read: async () => { const rss = await txt('https://apps.bea.gov/rss/rss.xml'), page = incomePage(rss); return { points: { ...parseGdp(rss), ...(page && /^https:\/\/www\.bea\.gov\//.test(page.url) ? parsePce(await txt(page.url), page.day) : {}) } }; } },
  fed: { kinds: ['fomc'], read: async () => { const [j, said] = await Promise.all([json('https://markets.newyorkfed.org/api/rates/unsecured/effr/last/250.json'), statement('https://www.federalreserve.gov/feeds/press_monetary.xml', /issues FOMC statement/, 'https://www.federalreserve.gov/', fedSaid).catch(() => undefined)]); return { points: parseFed(j, said) }; } },
  ecb: { kinds: ['ecb'], read: async (now) => { const [j, said] = await Promise.all([json(`https://data-api.ecb.europa.eu/service/data/FM/D.U2.EUR.4F.KR.DFR.LEV?startPeriod=${new Date(now - 300 * 86400000).toISOString().slice(0, 10)}&format=jsondata`), statement('https://www.ecb.europa.eu/rss/press.html', /^Monetary policy decisions$/, 'https://www.ecb.europa.eu/', ecbSaid).catch(() => undefined)]); return { points: parseEcb(j, said) }; } },
  boe: { kinds: ['boe'], read: async (now) => { const d = new Date(now - 300 * 86400000), from = `${two(d.getUTCDate())}/${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]}/${d.getUTCFullYear()}`; const [csv, said] = await Promise.all([txt(`https://www.bankofengland.co.uk/boeapps/database/_iadb-fromshowcolumns.asp?csv.x=yes&Datefrom=${from}&Dateto=now&SeriesCodes=IUDBEDR&CSVF=TN&UsingCodes=Y&VPD=Y&VFD=N`), txt('https://www.bankofengland.co.uk/rss/news').then(boeSaid).catch(() => undefined)]); return { points: parseBoe(csv, said) }; } },
  ...Object.fromEntries(Object.entries(ONS).map(([k, [path, n, sign]]) => [k, { kinds: [k], read: async () => parseOns(await json(`https://www.ons.gov.uk/${path}/data`), k, n, sign) }])),
  euro: { kinds: ['ehicp'], read: async () => { const [a, c] = await Promise.all([json(eurostat('TOTAL')), json(eurostat('TOT_X_NRG_FOOD')).catch(() => null)]); return { points: parseEuro(a, c) }; } },
  dates: { kinds: [], read: async (now) => {
    const today = new Date(now).toISOString().slice(0, 10), end = `${new Date(now).getUTCFullYear() + 1}-12-31`;
    const [bea, euro] = await Promise.all([json('https://apps.bea.gov/API/signup/release_dates.json').then((j) => parseBeaDates(j, today)).catch(() => ({})), json(`https://ec.europa.eu/eurostat/o/calendars/eventsJson?theme=0&category=0&keywords=&isEuroindicator=true&authorInclude=&authorExclude=&start=${today}T00%3A00%3A00%2B01%3A00&end=${end}T00%3A00%3A00%2B01%3A00&timeZone=Europe%2FLuxembourg`, { ms: 25000 }).then((j) => parseEuroDates(j, today)).catch(() => ({}))]);
    return { dates: { ...bea, ...euro } };
  } },
  news: { kinds: [], read: async (now, had = []) => {
    const down = new Set(), names = new Set(Object.values(PAPERS));
    const [heads, ...lists] = await Promise.all([json(HEADLINES, { ms: 30000 }).then(parseHeadlines).catch(() => null), ...FEEDS.map(([s, u, keep, prefix]) => txt(u).then((x) => parseFeed(x, s, keep, prefix)).catch(() => { down.add(s); return []; }))]);
    if (!heads && down.size === new Set(FEEDS.map((f) => f[0])).size) throw new Error('no news feed answered');
    const pick = (list, days, max) => { const seen = new Set(); return list.filter((n) => n.at <= now + 60000 && n.at > now - days * 86400000 && !seen.has(n.u) && seen.add(n.u)).sort((a, b) => b.at - a.at).slice(0, max); };
    // a source that did not answer keeps what it had
    const news = [...pick([...lists.flat(), ...had.filter((n) => down.has(n.s))], 45, 80), ...pick([...(heads ?? []), ...had.filter((n) => names.has(n.s))], 3, 60)].sort((a, b) => b.at - a.at);
    if (!news.length) throw new Error('no news feed answered');
    return { news };
  } },
};

/** Offices with one number per release only publish the newest: earlier ones are kept, so past releases stay filled. */
function keepOlder(old, fresh) {
  if (fresh.by !== 'release' || old?.by !== 'release') return fresh;
  return { ...fresh, metrics: fresh.metrics.map((m) => { const had = old.metrics.find((x) => x.n === m.n)?.pts ?? []; return { n: m.n, pts: [...had.filter((p) => p[0] < m.pts[0][0]), ...m.pts].slice(-4) }; }) };
}
const mergePoints = (a = {}, b = {}) => ({ ...a, ...Object.fromEntries(Object.entries(b).map(([k, v]) => [k, keepOlder(a[k], v)])) });
export const merge = (a, b) => ({ points: mergePoints(a?.points, b?.points), dates: { ...a?.dates, ...b?.dates }, news: b?.news ?? a?.news ?? [] });

/** Reads everything; what cannot be read keeps its value from `old`. */
export async function collect(old, names = Object.keys(READERS), now = Date.now()) {
  const errors = [];
  let out = merge(old, {});
  const ok = { ...old?.ok };
  for (const part of await Promise.all(names.map((n) => READERS[n].read(now, old?.news).then((x) => { ok[n] = now; return x; }).catch((e) => { errors.push(`${n}: ${String(e?.message || e).slice(0, 100)}`); return null; })))) if (part) out = merge(out, part);
  return { updated: now, ...out, ok, errors };
}
