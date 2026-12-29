import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

// SVGO is an Astro transitive dependency. Exercise the exact copy used by
// Astro and the patched selector/DOM packages forced until upstream updates.
const require = createRequire(import.meta.url);
const astroRequire = createRequire(require.resolve('astro/package.json'));
const { optimize } = await import(astroRequire.resolve('svgo'));
test('SVGO retains selector-driven styles after patched transitive overrides', () => {
  const input = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>g > .accent { fill: #e06218; } .outside {fill: #fff}</style><g><path class="accent" d="M0 0L10 0L10 10Z"/></g><path class="outside" d="M0 0L0 10L10 10Z"/></svg>';
  const output = optimize(input).data;
  assert.match(output, /fill:#e06218/);
  assert.match(output, /fill:#fff/);
  assert.equal((output.match(/<path/g) || []).length, 2);
  assert.match(output, /viewBox="0 0 10 10"/);
});
