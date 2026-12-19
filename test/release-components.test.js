import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('component evidence distinguishes running services, helper drift and app-only updates', () => {
  const result = spawnSync('python3', ['-I', '-B', fileURLToPath(new URL('./release_components_test.py', import.meta.url))],
    { encoding: 'utf8', timeout: 30000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Ran 6 tests/);
  assert.match(result.stderr, /\bOK\b/);
});
