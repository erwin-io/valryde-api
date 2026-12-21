import { createServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { validateScope } from './mobile-scope.mjs';

export function createGateway({ origins, authorize, readRevision, readScope, pollMs = 2000, sessionMs = 60000,
  scopePollMs = 8000, mobileLimit = 4, scopeConcurrency = 3 }) {
  const server = createServer((_req, res) => { res.writeHead(426).end(); });
  const ws = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
  const clients = new Set();
  let revision = null, timer, reading = false;
  const mobile = new Map();
  let scopeTimer, activeScopes = 0;

  function removeScope(socket) {
    const state = mobile.get(socket);
    if (!state) return;
    mobile.delete(socket);
    state.cancel.abort();
    state.token = undefined;
    if (!mobile.size) { clearInterval(scopeTimer); scopeTimer = undefined; }
  }

  function scopedClose(socket, code, reason) {
    removeScope(socket);
    if (socket.readyState === WebSocket.OPEN) socket.close(code, reason);
  }

  function pollScopes() {
    for (const [socket, state] of mobile) {
      if (activeScopes >= scopeConcurrency) break;
      if (state.working || state.next > Date.now() || socket.readyState !== WebSocket.OPEN) continue;
      state.working = true;
      activeScopes++;
      void (async () => {
        try {
          const digest = await readScope(state.scope, state.token, state.cancel.signal);
          if (mobile.get(socket) !== state || socket.readyState !== WebSocket.OPEN) return;
          if (digest === null) { scopedClose(socket, 1008, 'Tracking scope not authorized'); return; }
          if (state.digest === undefined) {
            state.clearAuth();
            emit(socket, 'ready', 'push');
          } else if (state.digest !== digest) emit(socket, 'tracking-changed');
          state.digest = digest;
        } catch {
          scopedClose(socket, 1013, 'Tracking temporarily unavailable');
        } finally {
          state.next = Date.now() + scopePollMs;
          state.working = false;
          activeScopes--;
        }
      })();
    }
  }

  function subscribe(socket, scope, token, clearAuth) {
    if (mobile.size >= mobileLimit) {
      socket.close(1013, 'Tracking capacity reached');
      return;
    }
    mobile.set(socket, { scope, token, clearAuth, next: 0, working: false, cancel: new AbortController() });
    scopeTimer ??= setInterval(pollScopes, Math.max(10, Math.min(250, scopePollMs)));
    pollScopes();
  }
  function emit(socket, type, mode) {
    if (socket.readyState === WebSocket.OPEN && socket.bufferedAmount < 8192) {
      socket.send(JSON.stringify({ type, schemaVersion: 1, ...(mode ? { mode } : {}) }));
    } else socket.terminate();
  }
  async function poll() {
    if (reading || !clients.size) return;
    reading = true;
    try {
      const next = String(await readRevision());
      if (!/^[0-9]+$/.test(next)) throw new Error('Invalid revision');
      if (revision !== null && revision !== next) for (const socket of clients) emit(socket, 'tracking-changed');
      revision = next;
    } catch {
      for (const socket of clients) socket.close(1013, 'Tracking temporarily unavailable');
      revision = null;
    } finally { reading = false; }
  }
  server.on('upgrade', (req, conn, head) => {
    if (!['/api/ws', '/api/admin/tracking/ws'].includes(req.url) || !origins.has(req.headers.origin) || ws.clients.size >= 100) {
      conn.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    ws.handleUpgrade(req, conn, head, async socket => {
      let attempted = false;
      const authLimit = setTimeout(() => scopedClose(socket, 1008, 'Authentication required'), 5000);
      const expiry = setTimeout(() => scopedClose(socket, 1008, 'Reauthenticate'), sessionMs);
      socket.on('error', () => socket.terminate());
      socket.on('close', () => {
        clearTimeout(authLimit); clearTimeout(expiry); clients.delete(socket); removeScope(socket);
        if (!clients.size) { clearInterval(timer); timer = undefined; revision = null; }
      });
      socket.on('message', async (data, binary) => {
        if (attempted || binary) { scopedClose(socket, 1008, 'Read only'); return; }
        attempted = true;
        try {
          const value = JSON.parse(data.toString());
          if (value?.type !== 'authenticate' || typeof value.token !== 'string' ||
              !/^[A-Za-z0-9._-]{20,4000}$/.test(value.token)) {
            socket.close(1008, 'Not authorized'); return;
          }
          if ('scope' in value) {
            const scope = validateScope(value.scope);
            if (scope === null || req.url !== '/api/ws' || Object.keys(value).length !== 3) {
              socket.close(1008, 'Tracking scope not authorized'); return;
            }
            if (readScope === undefined) { socket.close(1013, 'Tracking temporarily unavailable'); return; }
            subscribe(socket, scope, value.token, () => clearTimeout(authLimit));
            return;
          }
          const mode = await authorize(value.token);
          if (mode !== 'push' && mode !== 'poll') { socket.close(1008, 'Not authorized'); return; }
          if (socket.readyState !== WebSocket.OPEN) return;
          clearTimeout(authLimit);
          if (mode === 'poll') { emit(socket, 'ready', 'poll'); return; }
          if (revision === null) {
            const baseline = String(await readRevision());
            if (!/^[0-9]+$/.test(baseline)) throw new Error('Invalid revision');
            revision ??= baseline;
          }
          if (socket.readyState !== WebSocket.OPEN) return;
          clients.add(socket);
          // Clients always reconcile via authorized REST on this message.
          emit(socket, 'ready', 'push');
          if (!timer) {
            timer = setInterval(() => void poll(), pollMs);
            void poll();
          }
        } catch { socket.close(1008, 'Not authorized'); }
      });
    });
  });
  return server;
}
