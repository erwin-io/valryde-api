import { createServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';

export function createGateway({ origins, authorize, readRevision, pollMs = 2000, sessionMs = 60000 }) {
  const server = createServer((_req, res) => { res.writeHead(426).end(); });
  const ws = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
  const clients = new Set();
  let revision = null, timer, reading = false;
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
      const authLimit = setTimeout(() => socket.close(1008, 'Authentication required'), 5000);
      const expiry = setTimeout(() => socket.close(1008, 'Reauthenticate'), sessionMs);
      socket.on('error', () => socket.terminate());
      socket.on('close', () => {
        clearTimeout(authLimit); clearTimeout(expiry); clients.delete(socket);
        if (!clients.size) { clearInterval(timer); timer = undefined; revision = null; }
      });
      socket.on('message', async (data, binary) => {
        if (attempted || binary) { socket.close(1008, 'Read only'); return; }
        attempted = true;
        try {
          const value = JSON.parse(data.toString());
          if (value?.type !== 'authenticate' || typeof value.token !== 'string' ||
              !/^[A-Za-z0-9._-]{20,4000}$/.test(value.token)) {
            socket.close(1008, 'Not authorized'); return;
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
