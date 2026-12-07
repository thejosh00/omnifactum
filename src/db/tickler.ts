/**
 * The tickler: things that surface in `next` when their day comes.
 *
 * Two kinds. A deferred task waits in `someday` and is promoted when its defer date
 * arrives. A tickler item is a schedule — every Monday, the 15th, once on a date — that
 * creates a fresh next action tagged `#tickler` each time it fires.
 *
 * There used to be no daemon, so this ran at the start of every command. Now the server
 * runs it on a timer as well, which means both turn up on time even when nobody runs
 * anything.
 */
import {ACTOR_APP, planNewTask, planPromote} from '../core/mutation.ts';
import {describeSchedule, firstOn, nextAfter, TICKLER_TAG, type Schedule, type TicklerFile} from '../core/recurrence.ts';
import {readyToPromote} from '../core/tickler.ts';
import {todayIso} from '../core/time.ts';
import {existsSync, readFileSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {PRIVATE_FILE} from './fileModes.ts';
import type {Store} from './store.ts';

/** The server sweeps once a minute; ten minutes without one that worked means it has stopped (I27). */
export const SWEEP_STALE_MS = 10 * 60_000;
/** Where the running server keeps its sweep's last success, for `omni service status`. Removed when it stops. */
export const SWEEP_FILE = 'sweep.json';

export interface SweepStatus {
  /** When the last sweep without a non-busy error finished, or null when none has since the server started. */
  last: string | null;
  stale: boolean;
}

/**
 * Whether the server's sweep has stopped working: stale when the last good sweep, or with none
 * at all `since` (when the server started), is `SWEEP_STALE_MS` or more before `now`.
 */
export function sweepStatus(last: string | null, now: Date, since: Date): SweepStatus {
  const from = last === null ? since.getTime() : Date.parse(last);
  return {last, stale: now.getTime() - from >= SWEEP_STALE_MS};
}

/** Record the sweep's last success (null for none yet) and when the server started. */
export function writeSweepFile(dataDir: string, record: {last: string | null; since: string}): void {
  const path = join(dataDir, SWEEP_FILE);
  writeFileSync(`${path}.partial`, JSON.stringify(record), {mode: PRIVATE_FILE});
  renameSync(`${path}.partial`, path);
}

export function removeSweepFile(dataDir: string): void {
  const path = join(dataDir, SWEEP_FILE);
  if (existsSync(path)) unlinkSync(path);
}

/** The sweep's state as the running server last wrote it, or undefined when no server is sweeping (or it stopped cleanly). */
export function readSweepStatus(dataDir: string, now: Date): SweepStatus | undefined {
  const path = join(dataDir, SWEEP_FILE);
  if (!existsSync(path)) return undefined;
  try {
    const record = JSON.parse(readFileSync(path, 'utf8')) as {last?: unknown; since?: unknown};
    const last = typeof record.last === 'string' ? record.last : null;
    const since = typeof record.since === 'string' ? new Date(record.since) : now;
    return sweepStatus(last, now, since);
  } catch {
    return undefined;
  }
}

/**
 * What the server's sweep does with an item that throws: told the item's id, it carries on
 * with the next one (R39). Without one, the first error ends the sweep, as a command wants.
 */
export type SweepError = (itemId: string, error: unknown) => void;

/**
 * Run `fire` on each item. Without `onError`, all of them in one transaction that the first
 * error rolls back. With it, each in its own transaction, so one bad item cannot stop the
 * others; `onError` hears about the bad one. Only call with `onError` outside a batch: a
 * nested batch joins the outer one, which an error would leave half-written.
 */
function eachItem<T>(app: Store, items: readonly T[], idOf: (item: T) => string, fire: (item: T) => boolean, onError?: SweepError): number {
  const run = () => {
    let count = 0;
    for (const item of items) {
      if (onError === undefined) {
        if (fire(item)) count += 1;
        continue;
      }
      try {
        if (app.batch(() => fire(item))) count += 1;
      } catch (error) {
        onError(idOf(item), error);
      }
    }
    return count;
  };
  return onError === undefined ? app.batch(run) : run();
}

/** Promote whatever is due. Returns how many moved. See `eachItem` for `onError`. */
export function sweepTickler(store: Store, nowIso: string, onError?: SweepError): number {
  const app = store.as(ACTOR_APP);
  return eachItem(
    app,
    readyToPromote(app.load().tasks, nowIso).map(file => file.task.id),
    id => id,
    id => {
      // Read again inside this item's transaction: it may have moved since the list.
      const current = app.getTask(id);
      if (current === undefined || readyToPromote([current], nowIso).length === 0) return false;
      return app.updateTask(id, task => planPromote(task, {nowIso})).kind === 'ok';
    },
    onError,
  );
}

/** Start a tickler item. One that is already due fires straight away rather than at the next sweep. */
export function createTickler(store: Store, title: string, schedule: Schedule, nowIso: string): TicklerFile {
  const trimmed = title.trim();
  if (trimmed.length === 0) throw new Error('a tickler item needs a title');
  return store.batch(() => {
    const created = store.createTickler({
      id: store.mintId(),
      title: trimmed,
      schedule,
      nextOn: firstOn(schedule, todayIso(nowIso)),
      created: nowIso,
    });
    sweepRecurring(store, nowIso);
    return store.getTickler(created.tickler.id) ?? created;
  });
}

/**
 * Fire every tickler item whose day has come. Returns how many tasks were created. See
 * `eachItem` for `onError`.
 *
 * Two rules keep `next` from filling up. Missed firings collapse: after a week with the
 * server off, a weekly item makes one task, not one per missed Monday, and then waits for
 * the next Monday after today. And firings do not stack: while the task from the last
 * firing is still open, a firing makes nothing, and the schedule simply moves on.
 */
export function sweepRecurring(store: Store, nowIso: string, onError?: SweepError): number {
  const app = store.as(ACTOR_APP);
  const today = todayIso(nowIso);
  return eachItem(
    app,
    app.listTicklers().map(file => file.tickler.id),
    id => id,
    id => {
      // Read again inside this item's transaction: it may have changed since the list.
      const tickler = app.getTickler(id)?.tickler;
      if (tickler === undefined || tickler.nextOn > today) return false;

      let created = false;
      const previous = tickler.lastTaskId === undefined ? undefined : app.getTask(tickler.lastTaskId);
      let lastTaskId = tickler.lastTaskId;
      if (previous === undefined || previous.task.state === 'done') {
        const task = planNewTask({
          id: app.mintId(),
          title: tickler.title,
          state: 'next',
          tags: [TICKLER_TAG],
          nowIso,
          actor: ACTOR_APP,
          note: `From the tickler: ${describeSchedule(tickler.schedule)}.`,
        });
        if (app.createTask(task).kind === 'ok') {
          created = true;
          lastTaskId = task.id;
        }
      }

      const following = nextAfter(tickler.schedule, today);
      if (following === undefined) {
        app.removeTickler(tickler.id);
      } else {
        app.updateTickler(tickler.id, current => ({
          ...current,
          nextOn: following,
          ...(lastTaskId === undefined ? {} : {lastTaskId}),
        }));
      }
      return created;
    },
    onError,
  );
}

/** Find a tickler item by id or unique id prefix. */
export function findTickler(store: Store, ref: string): TicklerFile | {ambiguous: TicklerFile[]} | undefined {
  const needle = ref.trim().toLowerCase();
  if (needle.length === 0) return undefined;
  const all = store.listTicklers();
  const exact = all.find(file => file.tickler.id === needle);
  if (exact !== undefined) return exact;
  const matches = all.filter(file => file.tickler.id.startsWith(needle));
  if (matches.length === 1) return matches[0];
  return matches.length > 1 ? {ambiguous: matches} : undefined;
}

/**
 * Change a tickler item's title or schedule. A new schedule starts from today, so moving
 * "every Monday" to "every Friday" means this Friday, not whenever Monday's would have been.
 */
export function editTickler(
  store: Store,
  id: string,
  edit: {title?: string; schedule?: Schedule},
  nowIso: string,
  expectVersion?: number,
) {
  const title = edit.title?.trim();
  if (title !== undefined && title.length === 0) throw new Error('a tickler item needs a title');
  return store.batch(() => {
    const result = store.updateTickler(
      id,
      current => ({
        ...current,
        ...(title === undefined ? {} : {title}),
        ...(edit.schedule === undefined ? {} : {schedule: edit.schedule, nextOn: firstOn(edit.schedule, todayIso(nowIso))}),
      }),
      expectVersion === undefined ? {} : {expectVersion},
    );
    if (result.kind === 'ok' && edit.schedule !== undefined) {
      sweepRecurring(store, nowIso);
      const fresh = store.getTickler(id);
      // A one-off moved to today fires and is gone; report what it was.
      return fresh === undefined ? result : {kind: 'ok' as const, file: fresh};
    }
    return result;
  });
}
