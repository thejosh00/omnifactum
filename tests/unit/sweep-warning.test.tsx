/** R39: the banner renders its line when the tickler sweep has stalled and nothing otherwise (I27). */
import {expect, test} from 'bun:test';
import {renderToStaticMarkup} from 'react-dom/server';
import {SweepWarning} from '../../src/web/SweepWarning.tsx';

test('the sweep banner renders its line when stalled and nothing otherwise', () => {
  const stalled = renderToStaticMarkup(<SweepWarning sweep={{last: '2026-09-24T15:00:00.000Z', stale: true}} />);
  console.log(`stalled: ${stalled}`);
  expect(stalled).toStartWith('<p class="sweep-warning" role="alert">Recurring and deferred tasks have not been checked since ');
  expect(stalled).toContain('2026');
  expect(stalled).toEndWith(' — see serve.log</p>');
  const never = renderToStaticMarkup(<SweepWarning sweep={{last: null, stale: true}} />);
  console.log(`never:   ${never}`);
  expect(never).toBe('<p class="sweep-warning" role="alert">Recurring and deferred tasks have not been checked since the server started — see serve.log</p>');
  expect(renderToStaticMarkup(<SweepWarning sweep={{last: '2026-09-24T15:00:00.000Z', stale: false}} />)).toBe('');
  expect(renderToStaticMarkup(<SweepWarning sweep={undefined} />)).toBe('');
});

test('the sweep banner is its own full-width row, alone or under the backup banner', async () => {
  const css = await Bun.file(new URL('../../src/web/styles.css', import.meta.url)).text();
  const rule = (selector: string) => css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.()>]/g, '\\$&')} \\{([^}]*)\\}`))?.[1] ?? '';
  expect(rule('.app:has(> .sweep-warning)')).toContain('grid-template-rows: auto auto auto 1fr;');
  expect(rule('.app:has(> .backup-warning):has(> .sweep-warning)')).toContain('grid-template-rows: auto auto auto auto 1fr;');
  expect(rule('.sweep-warning')).toContain('grid-column: 1 / -1;');
  expect(rule('.detail')).toContain('grid-row: -2;');
});
