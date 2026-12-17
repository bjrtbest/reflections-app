import ICAL from 'ical.js';

// Reads the owner's Google Calendar through its private iCal link (secret GCAL_ICS_URL)
// and returns the events on one day. Read only. Only CALENDAR_USER sees it.

export function calendarAllowed(env, user) {
  return Boolean(env.GCAL_ICS_URL && env.CALENDAR_USER && user === env.CALENDAR_USER);
}

// Kept in memory for 5 minutes so opening the app stays quick.
const memo = new Map();
const KEEP_MS = 5 * 60 * 1000;

// Returns { status: 'off' | 'ok' | 'error', events: [...] }.
export async function eventsForDay(env, user, day) {
  if (!calendarAllowed(env, user)) return { status: 'off', events: [] };
  const hit = memo.get(day);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.result;
  try {
    const text = await fetchIcs(env.GCAL_ICS_URL);
    const result = { status: 'ok', events: pickDay(text, day, env.TIMEZONE || 'Europe/London') };
    if (memo.size > 60) memo.clear();
    memo.set(day, { at: Date.now(), result });
    return result;
  } catch (e) {
    console.error('calendar failed', e);
    return { status: 'error', reason: String((e && e.message) || e).slice(0, 160), events: [] };
  }
}

async function fetchIcs(raw) {
  // Forgive stray spaces, quotes and webcal:// links when the link was pasted.
  const pasted = String(raw).trim();
  // Find the Google link even if extra text or a missing https:// came along with it.
  const m = pasted.match(/(?:https?:\/\/|webcal:\/\/)?(calendar\.google\.com\/calendar\/ical\/\S+?\.ics)/i);
  const url = m ? 'https://' + m[1] : pasted.replace(/^["']|["']$/g, '').replace(/^webcal:\/\//i, 'https://');
  if (!/^https:\/\//i.test(url)) {
    throw new Error('The saved value is not a Google Calendar link. It starts "' + pasted.slice(0, 12) + '" and is ' + pasted.length + ' characters long.');
  }
  let res;
  try {
    res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; Reflections calendar reader)' } });
  } catch (e) {
    throw new Error('Could not reach the link (' + String((e && e.message) || e).slice(0, 80) + ')');
  }
  if (!res.ok) throw new Error('Google answered ' + res.status + (res.status === 404 ? ' (link not found)' : res.status === 403 ? ' (not allowed)' : ''));
  const text = await res.text();
  if (!text.includes('BEGIN:VCALENDAR')) throw new Error('The link returned a web page, not a calendar file');
  return text;
}

// A calendar can hold years of events. Only fully read the ones that could fall on this day:
// repeating events, and events that start within two weeks before it.
function trim(text, day) {
  const unfolded = text.replace(/\r?\n[ \t]/g, '');
  const head = unfolded.split(/BEGIN:VEVENT/)[0];
  const lo = shift(day, -14).replace(/-/g, '');
  const hi = shift(day, 1).replace(/-/g, '');
  const blocks = unfolded.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/g) || [];
  const keep = blocks.filter((b) => {
    if (/\n(RRULE|RECURRENCE-ID)[:;]/.test(b)) return true;
    const m = b.match(/\nDTSTART[^:]*:(\d{8})/);
    return !m || (m[1] >= lo && m[1] <= hi);
  });
  return head + keep.join('\r\n') + '\r\nEND:VCALENDAR\r\n';
}

export function pickDay(text, day, tz) {
  const cal = new ICAL.Component(ICAL.parse(trim(text, day)));
  cal.getAllSubcomponents('vtimezone').forEach((v) => {
    try { ICAL.TimezoneService.register(v); } catch (e) {}
  });

  const winStart = zonedMidnight(day, tz);
  const winEnd = zonedMidnight(nextDay(day), tz);

  // Changed or moved single repeats of a repeating event come as separate entries.
  const masters = new Map();
  const exceptions = [];
  cal.getAllSubcomponents('vevent').forEach((v) => {
    const ev = new ICAL.Event(v);
    if (ev.isRecurrenceException()) exceptions.push(ev);
    else masters.set(ev.uid + '|' + masters.size, ev);
  });
  const byUid = new Map();
  for (const ev of masters.values()) byUid.set(ev.uid, ev);
  exceptions.forEach((ex) => {
    const m = byUid.get(ex.uid);
    if (m) m.relateException(ex);
  });

  const out = [];
  const add = (item, start, end) => {
    const status = item.component.getFirstPropertyValue('status');
    if (status && String(status).toUpperCase() === 'CANCELLED') return;
    const ev = toEvent(item, start, end, day, tz, winStart, winEnd);
    if (ev) out.push(ev);
  };

  for (const ev of masters.values()) {
    if (!ev.startDate) continue;
    if (!ev.isRecurring()) {
      add(ev, ev.startDate, ev.endDate || ev.startDate);
      continue;
    }
    const it = ev.iterator();
    let next;
    let guard = 0;
    while ((next = it.next()) && guard++ < 20000) {
      const d = ev.getOccurrenceDetails(next);
      if (d.startDate.isDate) {
        if (d.startDate.toString() > day) break;
      } else if (d.startDate.toJSDate().getTime() >= winEnd) {
        break;
      }
      add(d.item, d.startDate, d.endDate);
    }
  }

  const seen = new Set();
  return out
    .filter((e) => {
      const k = e.title + '|' + e.time + '|' + e.allDay;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => a.sort - b.sort || a.title.localeCompare(b.title));
}

function toEvent(item, start, end, day, tz, winStart, winEnd) {
  const title = String(item.summary || 'Busy').trim().slice(0, 150);
  const location = String(item.location || '').split('\n')[0].trim().slice(0, 80);
  if (start.isDate) {
    const s = start.toString();
    let e = end && end.isDate ? end.toString() : s;
    if (e <= s) e = nextDay(s);
    if (!(s <= day && day < e)) return null;
    return { title, location, time: null, allDay: true, sort: -1 };
  }
  const s = start.toJSDate().getTime();
  let e = end ? end.toJSDate().getTime() : s;
  if (e < s) e = s;
  const inDay = s < winEnd && (e > winStart || (e === s && s >= winStart));
  if (!inDay) return null;
  if (s < winStart) return { title, location, time: null, allDay: true, sort: -1 };
  const time = clock(s, tz);
  const [h, m] = time.split(':').map(Number);
  return { title, location, time, allDay: false, sort: h * 60 + m };
}

const formats = new Map();
function fmt(tz, full) {
  const key = tz + full;
  if (!formats.has(key)) {
    formats.set(key, new Intl.DateTimeFormat('en-GB', full
      ? { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }
      : { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }));
  }
  return formats.get(key);
}

function clock(ms, tz) {
  const parts = fmt(tz, false).formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t).value;
  return get('hour') + ':' + get('minute');
}

// The moment a day starts in the owner's time zone, in milliseconds.
function zonedMidnight(day, tz) {
  const [y, mo, d] = day.split('-').map(Number);
  const guess = Date.UTC(y, mo - 1, d);
  let t = guess - offset(guess, tz);
  t = guess - offset(t, tz);
  return t;
}

function offset(ms, tz) {
  const parts = fmt(tz, true).formatToParts(new Date(ms));
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - Math.floor(ms / 1000) * 1000;
}

function nextDay(day) {
  return shift(day, 1);
}

function shift(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
