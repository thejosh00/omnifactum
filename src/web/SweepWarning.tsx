/** One line under the header while the tickler sweep has stopped working (I27); nothing otherwise. */
export function SweepWarning({sweep}: {sweep: {last: string | null; stale: boolean} | undefined}) {
  if (sweep?.stale !== true) return null;
  return (
    <p className="sweep-warning" role="alert">
      {sweep.last === null
        ? 'Recurring and deferred tasks have not been checked since the server started'
        : `Recurring and deferred tasks have not been checked since ${new Date(sweep.last).toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'})}`}{' '}
      — see serve.log
    </p>
  );
}
