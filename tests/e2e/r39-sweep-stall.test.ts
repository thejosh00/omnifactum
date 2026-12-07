/** R39: one bad tickler item doesn't stop the others, and a sweep that stops working is said (I27). */
import {afterEach, beforeEach, expect, test} from 'bun:test';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Database} from 'bun:sqlite';
import {createToken} from '../../src/db/auth.ts';
import {DB_FILE, findAccount, openDatabase} from '../../src/db/database.ts';
import {EventHub} from '../../src/db/events.ts';
import {Store} from '../../src/db/store.ts';
import * as tickler from '../../src/db/tickler.ts';
import {startServer, type RunningServer} from '../../src/server/server.ts';

const MINUTE = 60_000;
// Wednesday 2026-09-23 in Chicago; both items are made for Thursday, and the server's clock starts on it.
const WED = '2026-09-23T15:00:00.000Z';
const T0 = '2026-09-24T15:00:00.000Z';
const THURSDAY = {kind: 'weekly', weekday: 4} as const;

let dir: string;
let db: Database;
let running: RunningServer | undefined;
let token: string;
let lines: string[];
const clock = {now: T0};
const at = (minutes: number) => new Date(Date.parse(T0) + minutes * MINUTE).toISOString();

beforeEach(() => {
  clock.now = T0;
  lines = [];
  dir = mkdtempSync(join(tmpdir(), 'omni-r39-'));
  db = openDatabase(join(dir, DB_FILE), {busyTimeoutMs: 0});
  token = createToken(db, findAccount(db, 'work')!.id, 'you', WED);
});
afterEach(async () => {
  await running?.stop();
  running = undefined;
  db.close();
  rmSync(dir, {recursive: true, force: true});
});

function store() {
  return new Store(db, findAccount(db, 'work')!, {actor: 'you', hub: new EventHub(), now: () => WED});
}

/** Two Thursday items, the first of which can't be written: a hand-added trigger refuses it, as a hand edit might. */
function goodAndBad() {
  const s = store();
  const bad = tickler.createTickler(s, 'Broken by hand', THURSDAY, WED).tickler.id;
  const good = tickler.createTickler(s, 'Water the plants', THURSDAY, WED).tickler.id;
  db.exec(`CREATE TRIGGER r39_bad BEFORE UPDATE ON ticklers WHEN OLD.id = '${bad}' BEGIN SELECT RAISE(ABORT, 'refused by a hand-made rule'); END`);
  return {bad, good};
}

const fired = (title: string) => store().load().tasks.filter(file => file.task.title === title && file.task.tags.includes('tickler'));

function serve() {
  running = startServer({db, port: 0, hostname: '127.0.0.1', now: () => clock.now, dataDir: dir, log: (line: string) => lines.push(line)});
  return running;
}

const session = async () => ((await (await fetch(`${running!.url}/api/session`, {headers: {authorization: `Bearer ${token}`}})).json()) as any).sweep;

test('a recurring item that throws does not stop a good one beside it, and is logged with its account and id', () => {
  const {bad, good} = goodAndBad();
  serve();
  // The good one fired on the server's first sweep; the bad one made nothing (its task rolled back with it).
  expect(fired('Water the plants')).toHaveLength(1);
  expect(store().getTickler(good)!.tickler.nextOn).toBe('2026-10-01');
  expect(fired('Broken by hand')).toHaveLength(0);
  expect(store().getTickler(bad)!.tickler.nextOn).toBe('2026-09-24');
  expect(lines).toEqual([`${T0} sweep failed in account work, item ${bad}: refused by a hand-made rule`]);
});

test('the session reply says the sweep has stalled at 10 minutes and not at 9', async () => {
  goodAndBad();
  serve();
  expect(await session()).toEqual({last: null, stale: false});
  clock.now = at(9);
  running!.sweep();
  expect(await session()).toEqual({last: null, stale: false});
  clock.now = at(10);
  running!.sweep();
  expect(await session()).toEqual({last: null, stale: true});
  // service status reads the same from the folder while the server runs.
  expect(JSON.parse(readFileSync(join(dir, tickler.SWEEP_FILE), 'utf8'))).toEqual({last: null, since: T0});

  // The bad item mended: the next sweep works, and the clock runs from it.
  db.exec('DROP TRIGGER r39_bad');
  running!.sweep();
  expect(await session()).toEqual({last: at(10), stale: false});
  expect(fired('Broken by hand')).toHaveLength(1);
  // Broken again: 9 minutes after the last good sweep is fine, 10 is stalled.
  tickler.createTickler(store(), 'Second Thursday item', THURSDAY, WED);
  db.exec(`CREATE TRIGGER r39_all BEFORE UPDATE ON ticklers BEGIN SELECT RAISE(ABORT, 'refused'); END`);
  clock.now = at(19);
  running!.sweep();
  expect(await session()).toEqual({last: at(10), stale: false});
  clock.now = at(20);
  running!.sweep();
  expect(await session()).toEqual({last: at(10), stale: true});
  // A server stopped on purpose leaves no record behind for service status to call stalled.
  await running!.stop();
  running = undefined;
  expect(existsSync(join(dir, tickler.SWEEP_FILE))).toBe(false);
});

test('a busy database alone is not a failure: the sweep still counts as working, and the item fires once it is free', async () => {
  tickler.createTickler(store(), 'Water the plants', THURSDAY, WED);
  // Another writer holds the database, and the server's connection does not wait for it.
  const other = new Database(join(dir, DB_FILE));
  other.exec('BEGIN IMMEDIATE');
  serve();
  expect(fired('Water the plants')).toHaveLength(0);
  clock.now = at(10);
  running!.sweep();
  expect(await session()).toEqual({last: at(10), stale: false});
  expect(lines).toEqual([]);
  other.exec('COMMIT');
  other.close();
  clock.now = at(11);
  running!.sweep();
  expect(fired('Water the plants')).toHaveLength(1);
  expect(await session()).toEqual({last: at(11), stale: false});
});

test('sweepStatus is exact at the edge: 10 minutes is stalled, a millisecond less is not', () => {
  expect(tickler.SWEEP_STALE_MS).toBe(10 * MINUTE);
  const since = new Date(T0);
  expect(tickler.sweepStatus(null, new Date(Date.parse(T0) + 10 * MINUTE - 1), since).stale).toBe(false);
  expect(tickler.sweepStatus(null, new Date(Date.parse(T0) + 10 * MINUTE), since).stale).toBe(true);
  expect(tickler.sweepStatus(at(5), new Date(Date.parse(at(5)) + 10 * MINUTE - 1), since)).toEqual({last: at(5), stale: false});
  expect(tickler.sweepStatus(at(5), new Date(Date.parse(at(5)) + 10 * MINUTE), since)).toEqual({last: at(5), stale: true});
});

test('a server that does not sweep says nothing about the sweep', async () => {
  running = startServer({db, port: 0, hostname: '127.0.0.1', tickler: false, now: () => clock.now, dataDir: dir});
  const reply = (await (await fetch(`${running.url}/api/session`, {headers: {authorization: `Bearer ${token}`}})).json()) as any;
  expect(reply.ok).toBe(true);
  expect('sweep' in reply).toBe(false);
  expect(existsSync(join(dir, tickler.SWEEP_FILE))).toBe(false);
});
