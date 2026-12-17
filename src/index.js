import { verifyToken } from '@clerk/backend';

// Shown on Settings. Bump on every deploy.
const VERSION = '2026-12-17.6';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/version') {
      return json({ version: VERSION });
    }

    if (url.pathname === '/api/me') {
      const { user, reason } = await signedInUser(request, env);
      if (!user) return json({ error: reason }, 401);
      return json({ userId: user, version: VERSION, checks: await setupChecks(env) });
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      return new Response(page(env.CLERK_PUBLISHABLE_KEY || ''), {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        },
      });
    }

    return new Response('Not found', { status: 404 });
  },
};

// Returns { user } with the Clerk user id, or { reason } saying why not.
async function signedInUser(request, env) {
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

// The Clerk script is served from the app's own Clerk address, which is
// encoded inside the publishable key.
function clerkHost(key) {
  try {
    const encoded = key.split('_').slice(2).join('_');
    return atob(encoded).replace(/\$$/, '');
  } catch {
    return '';
  }
}

function page(publishableKey) {
  const host = publishableKey ? clerkHost(publishableKey) : '';
  const clerkScript = host
    ? `<script crossorigin="anonymous" src="https://${host}/npm/@clerk/ui@1/dist/ui.browser.js"></script>
<script crossorigin="anonymous" data-clerk-publishable-key="${publishableKey}" src="https://${host}/npm/@clerk/clerk-js@6/dist/clerk.browser.js"></script>
<script>start();</script>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#f6f4ef" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#16161a" media="(prefers-color-scheme: dark)">
<title>Reflections</title>
<style>
  :root { color-scheme: light dark; --bg: #f6f4ef; --fg: #1d1d1f; --muted: #6b6b70; }
  @media (prefers-color-scheme: dark) { :root { --bg: #16161a; --fg: #f2f2f4; --muted: #9a9aa2; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; background: var(--bg); color: var(--fg);
    font: 17px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    padding: 24px; gap: 16px; text-align: center; }
  h1 { font-size: 28px; margin: 0; }
  p { margin: 0; }
  .muted { color: var(--muted); font-size: 14px; }
  button { font: inherit; padding: 10px 18px; border-radius: 12px; border: 1px solid var(--muted);
    background: transparent; color: var(--fg); }
</style>
</head>
<body>
  <h1>Reflections</h1>
  <p id="status">Loading</p>
  <div id="signin"></div>
  <button id="signout" hidden>Sign out</button>
  <p class="muted">Version ${VERSION}</p>
  ${host ? '' : '<script>document.getElementById("status").textContent = "Sign-in is not set up yet.";</script>'}
<script>
async function start() {
  const status = document.getElementById('status');
  try {
    // The sign-in screens come in a separate script, handed over here.
    await window.Clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor } });
  } catch (e) {
    status.textContent = 'Sign-in could not load.';
    return;
  }
  if (!window.Clerk.user) {
    status.textContent = 'Please sign in.';
    try {
      window.Clerk.mountSignIn(document.getElementById('signin'));
    } catch (e) {
      // Fall back to Clerk's own sign-in page.
      window.Clerk.redirectToSignIn({ redirectUrl: location.href });
    }
    window.Clerk.addListener(function (r) { if (r.user) location.reload(); });
    return;
  }
  const token = await window.Clerk.session.getToken();
  const res = await fetch('/api/me', { headers: { authorization: 'Bearer ' + token } });
  if (res.ok) {
    const data = await res.json();
    const c = data.checks || {};
    status.textContent = 'You are signed in. Database: ' + (c.database ? 'working' : 'not working') +
      '. AI key: ' + (c.ai ? 'working' : 'not working') + '.';
  } else {
    let reason = 'Error ' + res.status;
    try { reason = (await res.json()).error || reason; } catch (e) {}
    status.textContent = 'Signed in, but the server could not confirm it. ' + reason;
  }
  const out = document.getElementById('signout');
  out.hidden = false;
  out.onclick = function () { window.Clerk.signOut().then(function () { location.reload(); }); };
}
</script>
${clerkScript}
</body>
</html>`;
}
