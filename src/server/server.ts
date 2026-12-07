/**
 * `omni serve`: the one process that owns the database.
 *
 * It serves the web app, the JSON API, the command line (which sends its arguments
 * here), and a stream of changes so every open browser updates the moment an agent
 * does something. It also runs the tickler on a timer, so deferred tasks surface on
 * their date even when nobody is running anything.
 */
import type {Database} from 'bun:sqlite';
import type {Server} from 'bun';
import {nowIso} from '../core/time.ts';
import {failure} from '../core/serialize.ts';
import {EXIT_NOT_FOUND, EXIT_USAGE} from '../commands/context.ts';
import {callerForSession, callerForToken, createSession, endSession, InvalidActorToken, type Caller} from '../db/auth.ts';
import {checkPin, findAccount, listAccounts} from '../db/database.ts';
import {EventHub, eventToJson, eventsSince, latestEventSeq} from '../db/events.ts';
import {backupStatus, dailyBackup} from '../db/backup.ts';
import {Store} from '../db/store.ts';
import {isBusy} from '../db/busy.ts';
import {removeSweepFile, sweepRecurring, sweepStatus, sweepTickler, writeSweepFile, type SweepError} from '../db/tickler.ts';
import {errorResponse, handleApi, json} from './api.ts';
import {checkRequest} from './hostCheck.ts';
import {PinLimiter} from './pinLimit.ts';
import homepage from '../web/index.html';

export const SESSION_COOKIE = 'omni_session';
const TICKLER_INTERVAL_MS = 60_000;
const BACKUP_CHECK_MS = 60 * 60_000;
const KEEPALIVE_MS = 20_000;

export interface ServeOptions {
  db: Database;
  port?: number;
  hostname?: string;
  now?: () => string;
  /** Serve the web app with hot reloading and unminified source. */
  development?: boolean;
  /** Off in tests, which drive the sweep themselves. */
  tickler?: boolean;
  /** Where a sweep's errors are written (serve.log under the service). Defaults to `backups.log`. */
  log?: (line: string) => void;
  /** Take a daily backup into `<dataDir>/backups`. Off unless given. */
  backups?: {dataDir: string; log?: (line: string) => void};
  /** The data folder, for reporting on its backups without taking any (tests). Defaults to `backups.dataDir`. */
  dataDir?: string;
  /** Extra `Host` names to answer to besides localhost, 127.0.0.1 and [::1] (hostCheck.ts). */
  allowedHosts?: readonly string[];
  /** Wrong-PIN limiter; one per server unless a test gives its own. */
  pinLimiter?: PinLimiter;
}

export interface RunningServer {
  server: Server<undefined>;
  hub: EventHub;
  url: string;
  /** Sweep the tickler now rather than waiting for the minute (tests). Does nothing with the tickler off. */
  sweep(): void;
  stop(): Promise<void>;
}

function cookie(request: Request, name: string): string | undefined {
  const header = request.headers.get('cookie');
  if (header === null) return undefined;
  for (const part of header.split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return decodeURIComponent(value.join('='));
  }
  return undefined;
}

/** The caller, undefined when nobody is signed in, or a refusal for a token with a bad actor. */
function callerOf(db: Database, request: Request): Caller | Response | undefined {
  const auth = request.headers.get('authorization');
  if (auth !== null) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match === null) return undefined;
    try {
      return callerForToken(db, match[1]!.trim());
    } catch (error) {
      if (error instanceof InvalidActorToken) return errorResponse(error.message, EXIT_USAGE, 403, {refused: true});
      throw error;
    }
  }
  const session = cookie(request, SESSION_COOKIE);
  return session === undefined ? undefined : callerForSession(db, session);
}

function unauthorized(): Response {
  return errorResponse('not signed in: send "Authorization: Bearer <token>", or log in from a browser', EXIT_USAGE, 401);
}

function sessionCookie(value: string, maxAge: number): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

async function login(
  db: Database,
  request: Request,
  now: () => string,
  limiter: PinLimiter,
  address: string,
): Promise<Response> {
  const wait = limiter.blocked(address);
  if (wait !== undefined) {
    return json(failure(`too many wrong PINs from ${address}: try again in ${wait}s`, EXIT_USAGE), 429, {
      'retry-after': String(wait),
    });
  }
  let input: {account?: unknown; pin?: unknown};
  try {
    input = (await request.json()) as typeof input;
  } catch {
    return errorResponse('the request body must be a JSON object', EXIT_USAGE, 400);
  }
  const account = typeof input.account === 'string' ? findAccount(db, input.account) : undefined;
  if (account === undefined) return errorResponse('no such account', EXIT_NOT_FOUND, 404);
  const pin = typeof input.pin === 'string' ? input.pin : undefined;
  if (!checkPin(db, account.id, pin)) {
    limiter.fail(address);
    return errorResponse('wrong PIN', EXIT_USAGE, 403);
  }

  const session = createSession(db, account.id, now());
  return json({ok: true, account: account.name}, 200, {'set-cookie': sessionCookie(session, 60 * 60 * 24 * 365)});
}

function accountsJson(db: Database) {
  return listAccounts(db).map(account => ({name: account.name, has_pin: account.hasPin}));
}

/**
 * Server-sent events for one account.
 *
 * A browser that reconnects sends `Last-Event-ID`, and gets everything it missed from
 * the events table before the live feed resumes, so a laptop waking from sleep does not
 * show a stale list.
 */
function eventStream(db: Database, hub: EventHub, caller: Caller, request: Request): Response {
  const encoder = new TextEncoder();
  const lastSeen = Number(request.headers.get('last-event-id') ?? new URL(request.url).searchParams.get('since') ?? NaN);
  let cleanup = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          cleanup();
        }
      };
      const deliver = (seq: number, data: unknown) => send(`id: ${seq}\nevent: change\ndata: ${JSON.stringify(data)}\n\n`);

      send(`retry: 2000\nevent: hello\ndata: ${JSON.stringify({seq: latestEventSeq(db, caller.account.id)})}\n\n`);
      if (Number.isInteger(lastSeen)) {
        for (const event of eventsSince(db, caller.account.id, lastSeen)) deliver(event.seq, eventToJson(event));
      }

      const unsubscribe = hub.subscribe(caller.account.id, event => deliver(event.seq, eventToJson(event)));
      const keepalive = setInterval(() => send(': keepalive\n\n'), KEEPALIVE_MS);
      cleanup = () => {
        unsubscribe();
        clearInterval(keepalive);
      };
      request.signal.addEventListener('abort', () => cleanup());
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    },
  });
}

export function startServer(options: ServeOptions): RunningServer {
  const {db} = options;
  const now = options.now ?? nowIso;
  const hub = new EventHub();
  const allowed = options.allowedHosts ?? [];
  const limiter = options.pinLimiter ?? new PinLimiter();

  // Every request is checked before it is routed (see hostCheck.ts). The static web app
  // bundle at "/" is served by Bun directly and carries no data, so it is not wrapped.
  const guard =
    (handler: (request: Request) => Response | Promise<Response>) =>
    (request: Request): Response | Promise<Response> => {
      const refused = checkRequest(request, server.port ?? 0, allowed);
      return refused === undefined ? handler(request) : errorResponse(refused, EXIT_USAGE, 403);
    };

  const dataDir = options.dataDir ?? options.backups?.dataDir;
  const startedAt = new Date(now());
  const log = options.log ?? options.backups?.log;
  const ticklerOn = options.tickler !== false;
  /** When the last sweep without a non-busy error finished (I27). */
  let lastSweep: string | null = null;

  const server: Server<undefined> = Bun.serve({
    port: options.port ?? 7777,
    hostname: options.hostname ?? '127.0.0.1',
    development: options.development ?? false,
    routes: {
      '/': homepage,
      '/api/accounts': {
        GET: guard(() => json({ok: true, accounts: accountsJson(db)})),
      },
      '/api/session': {
        GET: guard(request => {
          const caller = callerOf(db, request);
          if (caller === undefined) return unauthorized();
          if (caller instanceof Response) return caller;
          // Signed-in callers only: whether the daily backup has stopped (I26). Omitted when the server has no data folder.
          const backup = dataDir === undefined ? undefined : backupStatus(dataDir, new Date(now()), startedAt);
          // And whether the tickler sweep has stopped working (I27). Omitted when the server doesn't sweep.
          const sweep = ticklerOn ? sweepStatus(lastSweep, new Date(now()), startedAt) : undefined;
          return json({
            ok: true,
            account: caller.account.name,
            actor: caller.actor,
            accounts: accountsJson(db),
            ...(backup === undefined ? {} : {backup}),
            ...(sweep === undefined ? {} : {sweep}),
          });
        }),
        POST: guard(request => login(db, request, now, limiter, server.requestIP(request)?.address ?? 'unknown')),
        DELETE: guard(request => {
          const session = cookie(request, SESSION_COOKIE);
          if (session !== undefined) endSession(db, session);
          return json({ok: true}, 200, {'set-cookie': sessionCookie('', 0)});
        }),
      },
      '/api/events': guard(request => {
        const caller = callerOf(db, request);
        if (caller === undefined) return unauthorized();
        if (caller instanceof Response) return caller;
        // An event stream is idle between changes by design; do not time it out.
        server.timeout(request, 0);
        return eventStream(db, hub, caller, request);
      }),
      '/api/*': guard(async request => {
        const caller = callerOf(db, request);
        if (caller === undefined) return unauthorized();
        if (caller instanceof Response) return caller;
        const url = new URL(request.url);
        const response = await handleApi({db, hub, caller, now}, request, url);
        return response ?? errorResponse(`no such endpoint: ${request.method} ${url.pathname}`, EXIT_NOT_FOUND, 404);
      }),
    },
    fetch: guard(() => new Response('Not found', {status: 404})),
  });

  let timer: ReturnType<typeof setInterval> | undefined;
  const record = () => {
    if (dataDir === undefined) return;
    try {
      writeSweepFile(dataDir, {last: lastSweep, since: startedAt.toISOString()});
    } catch (error) {
      log?.(`${now()} could not record the sweep: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  /**
   * Each item on its own (I27): one that throws is logged with its account and id, and the
   * others still fire. A busy database is not a failure: the next sweep will do it.
   */
  const sweep = () => {
    let failed = false;
    try {
      for (const account of listAccounts(db)) {
        const onError: SweepError = (itemId, error) => {
          if (isBusy(error)) return;
          failed = true;
          log?.(`${now()} sweep failed in account ${account.name}, item ${itemId}: ${error instanceof Error ? error.message : String(error)}`);
        };
        try {
          const store = new Store(db, account, {hub, now});
          sweepTickler(store, now(), onError);
          sweepRecurring(store, now(), onError);
        } catch (error) {
          onError('(listing the items)', error);
        }
      }
    } catch (error) {
      if (!isBusy(error)) {
        failed = true;
        log?.(`${now()} sweep failed listing the accounts: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!failed) {
      lastSweep = now();
      record();
    }
  };
  if (ticklerOn) {
    record();
    sweep();
    timer = setInterval(sweep, TICKLER_INTERVAL_MS);
  }

  let backupTimer: ReturnType<typeof setInterval> | undefined;
  if (options.backups !== undefined) {
    const {dataDir, log} = options.backups;
    const check = () => {
      try {
        const path = dailyBackup(db, dataDir, new Date(now()));
        if (path !== undefined) log?.(`${now()} backed up to ${path}`);
      } catch (error) {
        // Reported, never fatal: a full disk must not take the task list down with it.
        log?.(`${now()} backup failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    check();
    backupTimer = setInterval(check, BACKUP_CHECK_MS);
  }

  return {
    server,
    hub,
    url: server.url.toString().replace(/\/$/, ''),
    sweep() {
      if (ticklerOn) sweep();
    },
    async stop() {
      if (timer !== undefined) clearInterval(timer);
      // A server that stopped on purpose is not a stalled sweep; one that died leaves the file behind.
      if (ticklerOn && dataDir !== undefined) removeSweepFile(dataDir);
      if (backupTimer !== undefined) clearInterval(backupTimer);
      await server.stop(true);
    },
  };
}
