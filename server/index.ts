/**
 * Dry-run server: forks Collectives + Asset Hub with chopsticks per session and
 * lets the wizard drive a dotUSD proposal tick by tick.
 *
 *   GET /healthz   { capacity, active }  (CORS-enabled for ALLOWED_ORIGINS)
 *   WS  /dry-run   one session per socket; see src/dry-run/protocol.ts
 *
 * Closing the socket ends the session and kills its chopsticks child.
 * Start with: npm run dry-run-server   (configuration: server/config.ts)
 */

import { createServer, type IncomingMessage } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  DRY_RUN_MAX_CALL_BYTES,
  type ClientMessage,
  type HealthResponse,
  type ServerMessage,
} from '../src/dry-run/protocol';
import { config } from './config';
import { Session } from './session';

const sessions = new Set<Session>();

// Large state snapshots are fine to drop for a slow client: the next one supersedes them.
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

function makeEmit(ws: WebSocket) {
  return (message: ServerMessage) => {
    if (ws.readyState !== ws.OPEN) return;
    if (message.type === 'state' && ws.bufferedAmount > MAX_BUFFERED_BYTES) return;
    ws.send(JSON.stringify(message, (_, value) => (typeof value === 'bigint' ? value.toString() : value)));
  };
}

function originAllowed(origin: string | undefined): boolean {
  if (config.allowedOrigins.length === 0) return true;
  return origin !== undefined && config.allowedOrigins.includes(origin);
}

function health(): HealthResponse {
  return { capacity: config.maxSessions, active: sessions.size };
}

function corsHeaders(request: IncomingMessage): Record<string, string> {
  const origin = request.headers.origin;
  if (!origin || !originAllowed(origin)) return {};
  return { 'access-control-allow-origin': origin, vary: 'origin' };
}

const httpServer = createServer((request, response) => {
  // Preflight from a public page (e.g. GitHub Pages) to a server on the user's
  // own machine: Chrome's private-network checks want this explicit opt-in.
  if (request.method === 'OPTIONS' && request.url === '/healthz') {
    const headers = corsHeaders(request);
    if (headers['access-control-allow-origin'] && request.headers['access-control-request-private-network']) {
      headers['access-control-allow-private-network'] = 'true';
    }
    response.writeHead(204, headers);
    response.end();
    return;
  }
  if (request.url === '/healthz') {
    response.writeHead(200, { 'content-type': 'application/json', ...corsHeaders(request) });
    response.end(JSON.stringify(health()));
    return;
  }
  response.writeHead(404);
  response.end();
});

const wss = new WebSocketServer({ noServer: true, maxPayload: DRY_RUN_MAX_CALL_BYTES * 4 });

httpServer.on('upgrade', (request, socket, head) => {
  const path = request.url?.split('?')[0];
  if (path !== '/dry-run' || !originAllowed(request.headers.origin)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request));
});

wss.on('connection', (ws: WebSocket) => {
  const emit = makeEmit(ws);
  emit({ type: 'hello', ...health() });
  let session: Session | null = null;

  ws.on('message', (raw) => {
    let message: ClientMessage;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      emit({ type: 'error', message: 'Invalid JSON message.' });
      return;
    }

    if (message.type === 'start') {
      if (session) {
        emit({ type: 'error', message: 'This connection already has a session.' });
        return;
      }
      if (sessions.size >= config.maxSessions) {
        emit({ type: 'error', message: `The server is busy (${sessions.size}/${config.maxSessions} dry runs active). Try again shortly.` });
        return;
      }
      const hex = typeof message.callHex === 'string' ? message.callHex.replace(/^0x/, '') : '';
      if (hex.length === 0 || hex.length / 2 > DRY_RUN_MAX_CALL_BYTES) {
        emit({ type: 'error', message: 'Missing or oversized call.' });
        return;
      }
      if (message.origin !== 'fellowship' && message.origin !== 'treasury') {
        emit({ type: 'error', message: 'Unknown proposal origin.' });
        return;
      }
      const current = new Session(emit, () => sessions.delete(current));
      session = current;
      sessions.add(current);
      console.log(`[dry-run] session start: origin=${message.origin} (${hex.length / 2} bytes); active ${sessions.size}`);
      void current.start(`0x${hex}`, message.origin);
    } else if (message.type === 'command') {
      if (!session) emit({ type: 'error', message: 'Start a session first.' });
      else void session.command(message.command);
    } else if (message.type === 'stop') {
      void session?.end('Stopped by the user.');
    }
  });

  // Closing the tab is the same as pressing Stop.
  const endSession = () => void session?.end('Connection closed.');
  ws.on('close', endSession);
  ws.on('error', endSession);
});

async function shutdown(signal: string) {
  console.log(`[dry-run] ${signal}: ending ${sessions.size} session(s)`);
  setTimeout(() => process.exit(0), 8_000).unref();
  await Promise.allSettled([...sessions].map((session) => session.end('Server shutting down.')));
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('uncaughtException', (error) => {
  console.error('[dry-run] uncaught exception:', error);
});

httpServer.listen(config.port, () => {
  console.log(
    `[dry-run] listening on http://localhost:${config.port} (ws /dry-run); ` +
      `max ${config.maxSessions} session(s); origins: ${config.allowedOrigins.join(', ') || 'any'}`,
  );
});
