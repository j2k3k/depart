// Depart Gate offline fallback service worker (root scope via Service-Worker-Allowed: /).
// No storage. Supply a fallback for failed navigations and a network path
// for an individual page that lost its own connection on wake.
const TIMEOUT_MS = 7000;
const OFFLINE_SCRIPT_HASH = /*{{GATE_SW_SCRIPT_HASH}}*/ '';
const OFFLINE_HEADERS = Object.freeze({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src ${OFFLINE_SCRIPT_HASH ? `'${OFFLINE_SCRIPT_HASH}'` : "'none'"}; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
});

self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('activate', (event) => { event.waitUntil(self.clients.claim()); });

// An installed app can lose both fetch and XHR after suspension. Check the
// network from this worker without sending a session cookie. Return only a
// reachability result to the requesting window, never gate or session data.
async function checkGateNetwork(port) {
    const controller = new AbortController();
    let timer;
    const limit = new Promise(resolve => {
        timer = setTimeout(() => {
            resolve('timeout');
            controller.abort();
        }, 1800);
    });
    async function check() {
        const response = await fetch('/__gate/status', {
            method: 'GET', mode: 'same-origin', credentials: 'omit', cache: 'no-store',
            redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal,
        });
        if (!response.ok) return 'unexpected';
        const data = await response.json().catch(() => null);
        return data?.gate === true && data.locked === true ? 'reachable' : 'unexpected';
    }
    try {
        port.postMessage(await Promise.race([limit, check().catch(() => 'network')]));
    } finally {
        clearTimeout(timer);
        port.close();
    }
}

self.addEventListener('message', event => {
    if (event.origin !== self.location.origin || event.source?.type !== 'window'
        || event.data !== 'depart-check-gate' || event.ports?.length !== 1) return;
    event.waitUntil(checkGateNetwork(event.ports[0]));
});

function offlineHtml(reason) {
    const note = reason === 'gateway' ? 'The host answered, but Depart isn\'t ready yet.'
        : reason === 'timeout' ? 'Depart took too long to open.'
            : 'The app lost its connection. Try again to open a fresh connection to the host.';
    return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, viewport-fit=cover, initial-scale=1">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Depart"><meta name="theme-color" content="#030914"><title>Depart - Reconnect</title>
<style>
/*{{GATE_SW_THEME_CSS}}*/
html,body{margin:0;width:100%;height:100%;background:var(--dg-bg-color)}
@media (display-mode: standalone), (display-mode: fullscreen){html,body{height:100vh;min-height:100vh}}
/*{{GATE_CORE_CSS}}*/
.dgate ul{margin:4px 0;padding:14px 8px 14px 24px;text-align:left;border-block:1px solid var(--dg-rule);color:var(--dg-list);font-size:14px;display:flex;flex-direction:column;gap:8px}
.dgate li::marker{color:var(--dg-eyebrow)}
.dgate_msg{min-height:1.4em}
</style></head><body><div class="dgate"><div class="dgate_card">
<div class="dgate_brand" aria-hidden="true"><div class="dgate_logo"><!--{{GATE_LOGO_SVG}}--></div><span class="dgate_eyebrow">Depart</span></div>
<h1>Reconnect to Depart</h1>
<p>${note}</p>
<ul>
<li>If Depart works in Safari, swipe this app away in the app switcher and reopen it.</li>
<li>If your browser also fails, check Tailscale on both devices and make sure the host computer is awake.</li>
</ul>
<button class="dgate_btn dgate_primary" id="retry">Try again</button>
<div class="dgate_msg ok" id="msg" role="status">Checking automatically…</div>
</div></div>
<script>
/*{{GATE_THEME_BOOT_JS}}*/
const btn = document.getElementById('retry');
const msg = document.getElementById('msg');
let checking = false;
async function probe() {
  if (checking) return;
  checking = true;
  const ctl = new AbortController();
  let timer;
  const limit = new Promise(resolve => {
    timer = setTimeout(() => { resolve(null); ctl.abort(); }, 4000);
  });
  try {
    const request = fetch('/__gate/status', { cache: 'no-store', credentials: 'same-origin', signal: ctl.signal,
      redirect: 'error', referrerPolicy: 'no-referrer' }).then(r => r.ok ? r.json() : null);
    const data = await Promise.race([request, limit]);
    if (data?.gate === true && typeof data.locked === 'boolean' && !document.hidden) {
      msg.textContent = 'Back online! Opening Depart...';
      location.replace('/?reconnect=1');
    }
  } catch {} finally { clearTimeout(timer); checking = false; }
}
// The fallback has no story or input. Let a tap try a fresh navigation even
// when the current page cannot complete a single fetch.
btn.addEventListener('click', () => { location.replace('/?reconnect=1'); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) probe(); });
window.addEventListener('online', () => { if (!document.hidden) probe(); });
setInterval(() => { if (!document.hidden) probe(); }, 5000);
</script></body></html>`;
}

async function navigateWithTimeout(request) {
    // Pass `request` unchanged to fetch(request) so iOS Safari preserves Sec-Fetch-Mode: navigate
    // instead of downgrading it to 'cors' (passing an options object reconstructs the Request).
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'AbortError' })), TIMEOUT_MS);
    });
    try {
        const response = await Promise.race([fetch(request), timeout]);
        clearTimeout(timer);
        if (response.status === 502 || response.status === 503 || response.status === 504) {
            return new Response(offlineHtml('gateway'), {
                status: 503,
                headers: OFFLINE_HEADERS,
            });
        }
        return response;
    } catch (error) {
        clearTimeout(timer);
        const reason = error && error.name === 'AbortError' ? 'timeout' : 'offline';
        return new Response(offlineHtml(reason), {
            status: 503,
            headers: OFFLINE_HEADERS,
        });
    }
}

// The page sends this specific GET only after both of its network APIs
// failed and the independent worker check succeeded. Use the browser's
// original Request throughout. In particular, never manufacture a request
// from a message, read a body, change credentials, or retry a failed write.
// Client IDs are assigned by the browser and change on a new navigation.
const RECOVERING_TTL_MS = 30 * 60_000;
const recovering = new Map(); // clientId -> expiresAt
function pruneRecovering(now = Date.now()) {
    for (const [id, exp] of recovering) {
        if (exp <= now) recovering.delete(id);
    }
}
function rememberRecovering(id) {
    if (!id) return;
    const now = Date.now();
    pruneRecovering(now);
    recovering.delete(id);
    recovering.set(id, now + RECOVERING_TTL_MS);
    if (recovering.size > 16) recovering.delete(recovering.keys().next().value);
}
self.addEventListener('fetch', event => {
    const { request, clientId, resultingClientId } = event;
    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;
    pruneRecovering();
    if (request.method === 'POST' && url.pathname === '/__gate/lock') {
        const wasRecovering = Boolean(clientId && recovering.has(clientId));
        recovering.clear();
        if (wasRecovering) event.respondWith(fetch(request));
        return;
    }
    if (request.mode === 'navigate') {
        // Never intercept Gate auth/pairing/setup/settings routes — let the browser handle
        // WebAuthn, pairing codes, and Set-Cookie transitions natively without SW timeouts
        // or iOS WebKit SW-navigation reload loops.
        if (url.pathname === '/__gate' || url.pathname.startsWith('/__gate/')) return;
        // Explicit recovery or reload must go straight to the same HTTPS gate. An
        // unhealthy worker (or iOS WebKit SW reload bug) would otherwise trap or
        // break subresource loads even when the browser can reach the host.
        if (url.pathname === '/' && url.searchParams.get('reconnect') === '1') return;
        if (request.cache === 'reload' && !recovering.size) return;
        if (recovering.size && resultingClientId) rememberRecovering(resultingClientId);
        if (request.method === 'GET') event.respondWith(navigateWithTimeout(request));
        return;
    }
    if (!clientId) return;
    if (request.method === 'GET' && url.pathname === '/__gate/status' && /^\?fresh=\d+$/.test(url.search)) {
        event.respondWith(fetch(request).then(response => {
            if (response.ok && !response.redirected) rememberRecovering(clientId);
            return response;
        }));
        return;
    }
    if (recovering.has(clientId)) {
        rememberRecovering(clientId);
        event.respondWith(fetch(request));
    }
});
