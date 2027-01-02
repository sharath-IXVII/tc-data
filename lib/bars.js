export function aggregate(rows, timeframe, zone, eveningSession=false) {
  const seconds = {'1m':60,'3m':180,'5m':300,'15m':900,'30m':1800,'1H':3600,'2H':7200,'4H':14400}[timeframe];
  if (!seconds) return mergeCalendarSnapshots(rows,timeframe,zone);
  // Gold and WTI reopen at 18:00 New York time. Anchor to the exchange
  // clock even when the requested history starts in the middle of a session.
  const clock=eveningSession?new Intl.DateTimeFormat('en-GB',{
    timeZone:'America/New_York',hourCycle:'h23',hour:'2-digit',minute:'2-digit',second:'2-digit'
  }):null;
  const date = new Intl.DateTimeFormat('en-CA',{timeZone:zone});
  let day, anchor, bucket;
  const result = [];
  for (const row of rows) {
    let session;
    if(clock){
      const [h,m,s]=clock.format(row.time*1000).split(':').map(Number);
      session=row.time-(((h+6)%24)*3600+m*60+s);
    }else session=date.format(row.time*1000);
    if (day !== session) {
      day = session;
      anchor = clock ? session : row.time;
      bucket = undefined;
    }
    const start = anchor + Math.floor((row.time-anchor)/seconds)*seconds;
    if (!bucket || bucket.time !== start) {
      bucket = {...row,time:start};
      result.push(bucket);
    } else {
      bucket.high = Math.max(bucket.high,row.high);
      bucket.low = Math.min(bucket.low,row.low);
      bucket.close = row.close;
      bucket.volume += row.volume;
    }
  }
  return result;
}

export function cleanBars(rows) {
  const bars = new Map();
  for (const row of rows) {
    const {time,open,high,low,close,volume} = row;
    if (Number.isSafeInteger(time) && time>0 && [open,high,low,close,volume].every(Number.isFinite)
        && high>=Math.max(open,close) && low<=Math.min(open,close) && volume>=0)
      bars.set(time,row);
  }
  return [...bars.values()].sort((a,b)=>a.time-b.time);
}

// A source may append an intraperiod quote after the current weekly/monthly bar.
// The quote volume can overlap the existing period, so do not add it twice.
function mergeCalendarSnapshots(rows,timeframe,zone){
  if(rows.length<2||!['1D','1W','1M'].includes(timeframe))return rows;
  const fmt=new Intl.DateTimeFormat('en-US',{timeZone:zone,month:'numeric',day:'numeric',year:'numeric'});
  function key(time){
    const [m,d,y]=fmt.format(time*1000).split('/').map(Number);
    if(timeframe==='1M')return y*12+m;
    const day=Date.UTC(y,m-1,d)/86400000;
    return timeframe==='1W'?Math.floor((day+3)/7):day;
  }
  const last=rows.at(-1),prev=rows.at(-2);
  if(key(prev.time)!==key(last.time))return rows;
  return [...rows.slice(0,-2),{...prev,high:Math.max(last.high,prev.high),low:Math.min(last.low,prev.low),
    close:last.close,volume:Math.max(last.volume,prev.volume)}];
}

// Daily/weekly/monthly bars keyed by the exchange calendar date (stamped at 00:00 UTC of that date),
// so DST-shifted source timestamps never land in the wrong day or month. Monthly bars are built
// from daily bars because the source's own monthly series skips months.
export function calendarBars(rows, timeframe, zone = 'UTC') {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const out = [];
  let cur;
  for (const row of rows) {
    const [y, m, d] = fmt.format(row.time * 1000).split('-').map(Number);
    const day = Date.UTC(y, m - 1, d) / 1000;
    let key;
    if (timeframe === '1M') key = Date.UTC(y, m - 1, 1) / 1000;
    else if (timeframe === '1W') {
      const dow = (new Date(day * 1000).getUTCDay() + 6) % 7; // Monday = 0
      key = day - dow * 86400;
    } else key = day;
    if (!cur || cur.time !== key) {
      cur = { ...row, time: key };
      out.push(cur);
    } else {
      cur.high = Math.max(cur.high, row.high);
      cur.low = Math.min(cur.low, row.low);
      cur.close = row.close;
      // A trailing live quote repeats the session volume; avoid double counting it.
      cur.volume = timeframe === '1D' ? Math.max(cur.volume, row.volume) : cur.volume + row.volume;
    }
  }
  return out;
}
