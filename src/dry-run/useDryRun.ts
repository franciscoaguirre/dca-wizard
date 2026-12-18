/**
 * React hook for one dry-run session over the dry-run server's WebSocket.
 *
 * Server location: `VITE_DRY_RUN_URL` (e.g. https://dry-run.example.org) when
 * set; otherwise, in dev builds only, the Vite proxy on the page's own origin
 * (see vite.config.ts). Production builds without the variable have no dry run.
 *
 * The server sends a full state snapshot after every step, so the hook just
 * keeps the latest one. Unmounting closes the socket, which ends the session
 * and kills its fork on the server.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProposalOrigin } from '../api/constants';
import type {
  ClientMessage,
  DryRunCommand,
  DryRunState,
  HealthResponse,
  ServerMessage,
} from './protocol';

const CONFIGURED_URL = (import.meta.env.VITE_DRY_RUN_URL as string | undefined)?.replace(/\/$/, '');

interface Endpoints {
  health: string;
  socket: string;
}

/** Where the dry-run server lives, or null when this build has none. */
export function dryRunEndpoints(): Endpoints | null {
  if (CONFIGURED_URL) {
    return {
      health: `${CONFIGURED_URL}/healthz`,
      socket: `${CONFIGURED_URL.replace(/^http/, 'ws')}/dry-run`,
    };
  }
  if (!import.meta.env.DEV) return null;
  const { protocol, host } = window.location;
  return {
    health: '/healthz',
    socket: `${protocol === 'https:' ? 'wss:' : 'ws:'}//${host}/dry-run`,
  };
}

export type ServerAvailability =
  | { kind: 'checking' }
  | { kind: 'available'; health: HealthResponse }
  | { kind: 'unreachable' };

/** Poll-free health check, re-run on demand. */
export function useDryRunAvailability(): [ServerAvailability, () => void] {
  const [availability, setAvailability] = useState<ServerAvailability>({ kind: 'checking' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const endpoints = dryRunEndpoints();
    if (!endpoints) return;
    let cancelled = false;
    fetch(endpoints.health)
      .then((response) => (response.ok ? (response.json() as Promise<HealthResponse>) : Promise.reject()))
      .then((health) => !cancelled && setAvailability({ kind: 'available', health }))
      .catch(() => !cancelled && setAvailability({ kind: 'unreachable' }));
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const recheck = useCallback(() => {
    setAvailability({ kind: 'checking' });
    setAttempt((value) => value + 1);
  }, []);
  return [availability, recheck];
}

export type ConnectionStatus = 'idle' | 'connecting' | 'open' | 'closed';

export interface DryRunSession {
  connection: ConnectionStatus;
  state: DryRunState | null;
  /** Latest progress line while the server works. */
  progress: string | null;
  /** Latest error the server reported (a failed command, a refused start). */
  error: string | null;
  start: (callHex: string, origin: ProposalOrigin) => void;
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

  const start = useCallback((callHex: string, origin: ProposalOrigin) => {
    const endpoints = dryRunEndpoints();
    if (!endpoints) return;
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
