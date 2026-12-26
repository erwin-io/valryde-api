import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const origin = process.env.ADMIN_SMOKE_ORIGIN ?? 'http://127.0.0.1:4200';
const password = process.env.DEV_FIXTURE_PASSWORD;
if (!password || Array.from(password).length > 128 || new URL(origin).hostname !== '127.0.0.1') {
  throw new Error('Use a loopback Admin server and a disposable fixture password.');
}
const browserProfile = await mkdtemp(join(tmpdir(), 'valryde-admin-smoke-'));
const child = spawn(process.env.CHROMIUM_BIN ?? 'chromium', [
  '--headless', '--disable-gpu', '--disable-dev-shm-usage', '--disable-extensions',
  '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
  '--remote-debugging-address=127.0.0.1', `--user-data-dir=${browserProfile}`,
  ...(process.env.CHROMIUM_NO_SANDBOX === '1' ? ['--no-sandbox'] : []), 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let browserError;
let browserPort;
let socket;
let lastError;
child.on('error', (error) => { browserError = error; });
child.stderr.on('data', (chunk) => {
  const line = chunk.toString();
  const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(line);
  if (match) browserPort = Number(match[1]);
  lastError = line.trim();
});
try {
  await waitFor(() => { if (browserError) throw browserError; return browserPort; }, 'Chromium startup');
  const tabs = await (await fetch(`http://127.0.0.1:${browserPort}/json/list`)).json();
  assert.ok(tabs[0]?.webSocketDebuggerUrl, 'Chromium must provide a page debugger');
  socket = new WebSocket(tabs[0].webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  socket.addEventListener('message', ({ data }) => {
    const m = JSON.parse(data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject, timer } = pending.get(m.id);
      clearTimeout(timer);
      pending.delete(m.id);
      if (m.error) reject(new Error(m.error.message));
      else resolve(m.result);
    }
  });
  function cdp(method, params) {
    return new Promise((resolve, reject) => {
      const commandId = ++id;
      const timer = setTimeout(() => { pending.delete(commandId); reject(new Error(`CDP timeout: ${method}`)); }, 8000);
      pending.set(commandId, { resolve, reject, timer });
      socket.send(JSON.stringify({ id: commandId, method, params }));
    });
  }
  async function evaluate(expression) {
    const result = await cdp('Runtime.evaluate', { expression, returnByValue: true });
    if (result.exceptionDetails) throw new Error('Browser script evaluation failed.');
    return result.result.value;
  }
  async function signIn(email) {
    await waitFor(() => evaluate('!!document.querySelector("input[formcontrolname=email]") && !!document.querySelector("input[formcontrolname=password]")'), 'sign-in form');
    for (const [selector, value] of [['input[formcontrolname=email]', email], ['input[formcontrolname=password]', password]]) {
      await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event("input", {bubbles:true})); e.dispatchEvent(new Event("blur")); })()`);
    }
    await evaluate('document.querySelector("button[type=submit]").click()');
  }
  await cdp('Page.navigate', { url: `${origin}/sign-in` });
  await signIn('dev.commuter@valryde.test');
  await waitFor(() => evaluate('document.body.innerText.includes("does not have Administrator access")'), 'Commuter denied Admin access');
  await cdp('Page.navigate', { url: `${origin}/sign-in` });
  await signIn('dev.admin@valryde.test');
  await waitFor(() => evaluate('location.pathname === "/dashboard" && document.body.innerText.includes("Operational summary")'), 'Admin dashboard');
  await evaluate(`document.querySelector('a[href="/system/reports/operations"]').click()`);
  await waitFor(() => evaluate('location.pathname === "/system/reports/operations" && document.body.innerText.includes("Export counts CSV") && document.body.innerText.includes("Ready")'), 'Admin operational snapshot and real API readiness');
  for (const [path, fixture] of [
    ['/identity/commuters', 'dev.commuter@valryde.test'],
    ['/fleet/drivers', 'dev.driver-a@valryde.test'],
    ['/fleet/operators', 'dev.operator-a@valryde.test'],
    ['/fleet/jeepneys', 'DEV-ACTIVE-01'],
    ['/fleet/groups', 'DEV Primary Route Group'],
    ['/transit/routes', 'DEV-10A'],
    ['/applications/vehicles', 'DEV-PENDING-01'],
    ['/applications/gps', 'DEV-NOASSIGN-01'],
  ]) {
    await evaluate(`Array.from(document.querySelectorAll('a[href]')).find(el => el.getAttribute('href') === ${JSON.stringify(path)})?.click()`);
    await waitFor(() => evaluate(`location.pathname === ${JSON.stringify(path)} && document.body.innerText.includes(${JSON.stringify(fixture)})`), `fixture data at ${path}`);
  }
  console.log('PASS: pinned Web Admin, non-Admin denied, Admin signed in; dashboard, operational snapshot and 8 business screens loaded seeded Fastify/PostGIS data.');
} catch (error) {
  if (!browserPort && lastError) console.error(lastError);
  throw error;
} finally {
  socket?.close();
  child.kill('SIGKILL');
  await rm(browserProfile, { recursive: true, force: true, maxRetries: 3 });
}

async function waitFor(probe, label) {
  const until = Date.now() + 30000;
  while (Date.now() < until) {
    if (await probe()) return;
    await sleep(150);
  }
  throw new Error(`Timed out: ${label}`);
}
