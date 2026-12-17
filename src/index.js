import { verifyToken } from '@clerk/backend';
import { sortSpill, SORT_MODEL } from './sort.js';
import { eventsForDay, calendarAllowed } from './calendar.js';

// Shown on Settings. Bump on every deploy, and in public/app.js too.
const VERSION = '2026-12-17.12';

// Pages, styles and scripts are served from public/. This worker only answers /api/.
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      return await api(request, env, ctx, url);
    } catch (e) {
      if (isMissingTable(e)) {
        return json({ error: 'setup', message: 'The database tables have not been created yet.' }, 503);
      }
      console.error(e);
      return json({ error: 'server', message: 'Something went wrong on the server.' }, 500);
    }
  },
};

async function api(request, env, ctx, url) {
  const path = url.pathname;
  const method = request.method;

  if (path === '/api/version') return json({ version: VERSION });
  if (path === '/api/config') {
    return json({ publishableKey: env.CLERK_PUBLISHABLE_KEY || '', devAuth: devAuth(env, url) });
  }

  const { user, reason } = await signedInUser(request, env, url);
  if (!user) return json({ error: 'auth', message: reason }, 401);

  if (path === '/api/me' && method === 'GET') {
    return json({ userId: user, version: VERSION, checks: await setupChecks(env) });
  }

  if (path === '/api/calendar-status' && method === 'GET') {
    if (!env.GCAL_ICS_URL) return json({ status: 'nolink', userId: user });
    if (!calendarAllowed(env, user)) return json({ status: 'notyou', userId: user });
    const today = new Date().toISOString().slice(0, 10);
    const cal = await eventsForDay(env, user, today);
    return json({ status: cal.status, reason: cal.reason || '', userId: user });
  }

  if (path === '/api/day' && method === 'GET') {
    const day = url.searchParams.get('day') || '';
    if (!isDay(day)) return json({ error: 'bad', message: 'Bad day.' }, 400);
    const [data, calendar] = await Promise.all([loadDay(env, user, day), eventsForDay(env, user, day)]);
    data.calendar = { status: calendar.status, events: calendar.events };
    return json(data);
  }

  if (path === '/api/spill' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const text = String(body.text || '').trim().slice(0, 20000);
    const day = String(body.day || '');
    const saidAt = String(body.saidAt || '');
    if (!text) return json({ error: 'bad', message: 'Nothing to save.' }, 400);
    if (!isDay(day) || !/^\d\d:\d\d$/.test(saidAt)) return json({ error: 'bad', message: 'Bad day or time.' }, 400);
    const id = crypto.randomUUID();
    await env.DB.prepare(
      'INSERT INTO spills (id, user_id, day, said_at, text, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(id, user, day, saidAt, text, 'sorting', new Date().toISOString()).run();
    ctx.waitUntil(runSort(env, id));
    return json({ id });
  }

  const m = path.match(/^\/api\/spill\/([0-9a-f-]{36})(\/retry)?$/);
  if (m) {
    const id = m[1];
    const spill = await env.DB.prepare('SELECT id FROM spills WHERE id = ? AND user_id = ?').bind(id, user).first();
    if (!spill) return json({ error: 'missing', message: 'Not found.' }, 404);
    if (m[2] && method === 'POST') {
      await env.DB.prepare("UPDATE spills SET status = 'sorting', error = NULL WHERE id = ?").bind(id).run();
      ctx.waitUntil(runSort(env, id));
      return json({ ok: true });
    }
    if (!m[2] && method === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM items WHERE spill_id = ?').bind(id),
        env.DB.prepare('DELETE FROM spills WHERE id = ?').bind(id),
      ]);
      return json({ ok: true });
    }
  }

  return json({ error: 'missing', message: 'Not found.' }, 404);
}

async function loadDay(env, user, day) {
  const spills = await env.DB.prepare(
    'SELECT id, said_at, text, status, error FROM spills WHERE user_id = ? AND day = ? ORDER BY created_at'
  ).bind(user, day).all();
  const items = await env.DB.prepare(
    'SELECT id, spill_id, kind, text, time, part, themes, sort FROM items WHERE user_id = ? AND day = ? ORDER BY sort, position'
  ).bind(user, day).all();
  return {
    day,
    spills: spills.results.map((s) => ({ id: s.id, saidAt: s.said_at, text: s.text, status: s.status, error: s.error })),
    items: items.results.map((i) => ({
      id: i.id, spillId: i.spill_id, kind: i.kind, text: i.text, time: i.time, part: i.part, sort: i.sort,
      themes: safeJson(i.themes, []),
    })),
  };
}

// Sorts a saved spill into items. Runs after the reply has been sent.
export async function runSort(env, id) {
  const spill = await env.DB.prepare('SELECT * FROM spills WHERE id = ?').bind(id).first();
  if (!spill) return;
  try {
    const cal = await eventsForDay(env, spill.user_id, spill.day);
    const items = await sortSpill(env, spill.text, spill.said_at, cal.events);
    const said = toMinutes(spill.said_at);
    const statements = [env.DB.prepare('DELETE FROM items WHERE spill_id = ?').bind(id)];
    items.forEach((it, position) => {
      statements.push(
        env.DB.prepare(
          'INSERT INTO items (id, spill_id, user_id, day, kind, text, time, part, themes, sort, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(crypto.randomUUID(), id, spill.user_id, spill.day, it.kind, it.text, it.time, it.part,
          JSON.stringify(it.themes), sortKey(it, said), position)
      );
    });
    statements.push(env.DB.prepare("UPDATE spills SET status = 'sorted', error = NULL, model = ? WHERE id = ?").bind(SORT_MODEL, id));
    await env.DB.batch(statements);
  } catch (e) {
    console.error('sort failed', e);
    await env.DB.prepare("UPDATE spills SET status = 'failed', error = ? WHERE id = ?")
      .bind(String((e && e.message) || e).slice(0, 300), id).run();
  }
}

// Where an item sits in the day, in minutes after midnight.
export function sortKey(item, saidMinutes) {
  if (item.time) return toMinutes(item.time);
  if (item.part === 'morning') return 9 * 60;
  if (item.part === 'afternoon') return 14 * 60;
  if (item.part === 'evening') return 19 * 60;
  if (item.kind === 'plan') return 25 * 60;
  return saidMinutes;
}

function toMinutes(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function isDay(s) {
  return /^\d{4}-\d\d-\d\d$/.test(s);
}

function safeJson(s, fallback) {
  try { return JSON.parse(s); } catch { return fallback; }
}

function isMissingTable(e) {
  return /no such table/i.test(String((e && e.message) || e));
}

// Local testing only: a fixed user, never on the live address.
function devAuth(env, url) {
  return !!env.DEV_USER && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
}

// Returns { user } with the Clerk user id, or { reason } saying why not.
async function signedInUser(request, env, url) {
  if (devAuth(env, url)) return { user: env.DEV_USER };
  if (!env.CLERK_SECRET_KEY) return { reason: 'The Clerk secret key is missing from Cloudflare.' };
  const header = request.headers.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return { reason: 'No sign-in token was sent.' };
  try {
    const claims = await verifyToken(token, { secretKey: env.CLERK_SECRET_KEY });
    return claims.sub ? { user: claims.sub } : { reason: 'The sign-in token had no user.' };
  } catch (e) {
    return { reason: 'Sign-in check failed: ' + String((e && (e.reason || e.message)) || e).slice(0, 200) };
  }
}

// Confirms each setup piece works, without spending anything.
async function setupChecks(env) {
  const checks = { database: false, ai: false };
  try {
    if (env.DB) checks.database = !!(await env.DB.prepare('SELECT 1 AS ok').first());
  } catch {}
  try {
    if (env.ANTHROPIC_API_KEY) {
      const res = await fetch('https://api.anthropic.com/v1/models?limit=1', {
        headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      });
      checks.ai = res.ok;
    }
  } catch {}
  return checks;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}
