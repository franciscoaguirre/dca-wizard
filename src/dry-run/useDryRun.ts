/**
 * React hooks for the dry-run server: which server to use, whether it is up,
 * and one dry-run session over its WebSocket.
 *
 * The server is chosen in the panel at run time, not at build time: "This
 * computer" (http://localhost:8210, the default port of `npm run dry-run-server`)
 * or any other URL. The choice is kept in localStorage. `VITE_DRY_RUN_URL`, when
 * set at build time, only pre-fills the other-server URL.
 *
 * The server sends a full state snapshot after every step, so the session hook
 * just keeps the latest one. Unmounting closes the socket, which ends the
 * session and kills its fork on the server.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProposalOrigin } from '../api/constants';
import {
  DRY_RUN_DEFAULT_PORT,
  type ClientMessage,
  type DryRunCommand,
  type DryRunState,
  type HealthResponse,
  type ServerMessage,
} from './protocol';

// ---------------------------------------------------------------------------
// Server choice
// ---------------------------------------------------------------------------

export const LOCAL_SERVER_URL = `http://localhost:${DRY_RUN_DEFAULT_PORT}`;

const BUILD_DEFAULT_URL = (import.meta.env.VITE_DRY_RUN_URL as string | undefined)?.trim() || '';
const STORAGE_KEY = 'dca-wizard:dry-run-server';

export type ServerKind = 'local' | 'other';

export interface ServerChoice {
  kind: ServerKind;
  /** URL typed for "Another server"; kept when switching back and forth. */
  otherUrl: string;
}

function readChoice(): ServerChoice {
  const fallback: ServerChoice = { kind: BUILD_DEFAULT_URL ? 'other' : 'local', otherUrl: BUILD_DEFAULT_URL };
  try {
    const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<ServerChoice> | null;
    if (!stored) return fallback;
    return {
      kind: stored.kind === 'other' ? 'other' : 'local',
      otherUrl: typeof stored.otherUrl === 'string' ? stored.otherUrl : fallback.otherUrl,
    };
  } catch {
    return fallback;
  }
}

/** The selected server, persisted across reloads. */
export function useServerChoice(): [ServerChoice, (next: ServerChoice) => void] {
  const [choice, setChoice] = useState<ServerChoice>(readChoice);
  const update = useCallback((next: ServerChoice) => {
    setChoice(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // localStorage unavailable; the choice lasts until reload
    }
  }, []);
  return [choice, update];
}

export interface Endpoints {
  /** Normalized http(s) base URL, shown to the user. */
  base: string;
  health: string;
  socket: string;
}

/**
 * Endpoints for a server URL. Accepts `host:port`, http(s):// or ws(s)://, with
 * or without a trailing slash or path. Null when the text is not a URL.
 */
export function endpointsFor(url: string): Endpoints | null {
  let text = url.trim();
  if (!text) return null;
  if (!/^[a-z]+:\/\//i.test(text)) text = `http://${text}`;
  let parsed: URL;
  try {
    parsed = new URL(text.replace(/^ws(s?):/i, 'http$1:'));
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const base = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  return {
    base,
    health: `${base}/healthz`,
    socket: `${base.replace(/^http/, 'ws')}/dry-run`,
  };
}

export function selectedEndpoints(choice: ServerChoice): Endpoints | null {
  return endpointsFor(choice.kind === 'local' ? LOCAL_SERVER_URL : choice.otherUrl);
}

/**
 * Why a browser would refuse this server from this page, if it would: an
 * https page cannot open plain http/ws to anything but localhost (mixed content).
 */
export function mixedContentProblem(endpoints: Endpoints): string | null {
  if (window.location.protocol !== 'https:') return null;
  const { protocol, hostname } = new URL(endpoints.base);
  const loopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  if (protocol === 'http:' && !loopback) {
    return 'This page is served over https, so the browser blocks a plain http server other than localhost. Use an https URL.';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

export type ServerAvailability =
  | { kind: 'checking' }
  | { kind: 'available'; health: HealthResponse }
  | { kind: 'unreachable' };

/** Health check of the given server, re-run when it changes or on demand. */
export function useDryRunAvailability(endpoints: Endpoints | null): [ServerAvailability, () => void] {
  const [attempt, setAttempt] = useState(0);
  const health = endpoints?.health ?? null;
  // A result belongs to one (URL, attempt) pair; anything else reads as "checking".
  const key = `${health}#${attempt}`;
  const [result, setResult] = useState<{ key: string; availability: ServerAvailability } | null>(null);

  useEffect(() => {
    if (!health) return;
    let cancelled = false;
    const finish = (availability: ServerAvailability) => !cancelled && setResult({ key, availability });
    // Debounced so typing a URL does not fire a request per keystroke.
    const timer = setTimeout(() => {
      fetch(health)
        .then((response) => (response.ok ? (response.json() as Promise<HealthResponse>) : Promise.reject()))
        .then((body) => finish({ kind: 'available', health: body }))
        .catch(() => finish({ kind: 'unreachable' }));
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [health, key]);

  const recheck = useCallback(() => setAttempt((value) => value + 1), []);
  const availability: ServerAvailability = !health
    ? { kind: 'unreachable' }
    : result?.key === key
      ? result.availability
      : { kind: 'checking' };
  return [availability, recheck];
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

export type ConnectionStatus = 'idle' | 'connecting' | 'open' | 'closed';

export interface DryRunSession {
  connection: ConnectionStatus;
  state: DryRunState | null;
  /** Latest progress line while the server works. */
  progress: string | null;
  /** Latest error the server reported (a failed command, a refused start). */
  error: string | null;
  start: (endpoints: Endpoints, callHex: string, origin: ProposalOrigin) => void;
  command: (command: DryRunCommand) => void;
  stop: () => void;
}

export function useDryRun(): DryRunSession {
  const socketRef = useRef<WebSocket | null>(null);
  const [connection, setConnection] = useState<ConnectionStatus>('idle');
  const [state, setState] = useState<DryRunState | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => () => socketRef.current?.close(), []);

  const send = useCallback((message: ClientMessage) => {
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }, []);

  const start = useCallback((endpoints: Endpoints, callHex: string, origin: ProposalOrigin) => {
    socketRef.current?.close();
    setState(null);
    setError(null);
    setProgress(null);
    setConnection('connecting');

    const socket = new WebSocket(endpoints.socket);
    socketRef.current = socket;
    socket.onopen = () => {
      setConnection('open');
      socket.send(JSON.stringify({ type: 'start', callHex, origin } satisfies ClientMessage));
    };
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data as string) as ServerMessage;
      if (message.type === 'state') {
        setState(message.state);
        if (message.state.session.status !== 'busy' && message.state.session.status !== 'spawning' &&
          message.state.session.status !== 'injecting') {
          setProgress(null);
        }
      } else if (message.type === 'progress') {
        setProgress(message.text);
      } else if (message.type === 'error') {
        setError(message.message);
      }
    };
    socket.onclose = () => {
      if (socketRef.current === socket) setConnection('closed');
    };
    socket.onerror = () => setError('Lost the connection to the dry-run server.');
  }, []);

  const command = useCallback(
    (next: DryRunCommand) => {
      setError(null);
      send({ type: 'command', command: next });
    },
    [send],
  );

  const stop = useCallback(() => {
    send({ type: 'stop' });
  }, [send]);

  return { connection, state, progress, error, start, command, stop };
}
