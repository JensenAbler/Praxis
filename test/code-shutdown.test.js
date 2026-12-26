import test from 'node:test';
import assert from 'node:assert/strict';
import { gracefulShutdown } from '../src/code/server.js';

const quiet = { error() {} };
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
// Timers only ever fire late, never early. On a loaded two-core host a 30ms
// timer has fired ~90ms late, and a starved process can wake with a 200ms
// deadline already due before its setImmediate close runs. So wait for the
// outcome instead of a fixed delay, and give deadlines that are not under
// test a wide margin. The exit code (0 = clean or cut, 1 = deadline) is the proof.
const exited = async (exits, limitMs = 3000) => {
  for (let waited = 0; exits.length === 0 && waited < limitMs; waited += 5) await tick(5);
};

function fakeHttp({ inFlight = false } = {}) {
  const calls = [];
  let onClosed, fired = false;
  // Like a real http.Server, the close callback runs once even if the grace
  // cut also lands before the scheduled close completes.
  const finish = () => { if (fired || !onClosed) return; fired = true; onClosed(); };
  return {
    calls,
    close(callback) { calls.push('close'); onClosed = callback; if (!inFlight) setImmediate(finish); },
    closeIdleConnections() { calls.push('idle'); },
    closeAllConnections() { calls.push('all'); setImmediate(finish); }
  };
}

test('a requested stop exits 0 once the server and service close', async () => {
  const exits = [], http = fakeHttp();
  let closed = 0;
  const stop = gracefulShutdown({ http, service: { async close() { closed++; } }, exit: code => exits.push(code), log: quiet, graceMs: 1000, deadlineMs: 1500 });
  stop(); stop();
  await exited(exits);
  assert.deepEqual(exits, [0]); assert.equal(closed, 1); assert.deepEqual(http.calls, ['close', 'idle']);
  await tick(1600);
  assert.deepEqual(exits, [0], 'the deadline is cancelled after a clean close');
});

test('an open long poll is cut after the grace period instead of hitting the deadline', async () => {
  const exits = [], http = fakeHttp({ inFlight: true });
  gracefulShutdown({ http, service: { async close() {} }, exit: code => exits.push(code), log: quiet, graceMs: 30, deadlineMs: 2000 })();
  await tick(10);
  assert.deepEqual(exits, []);
  await exited(exits);
  assert.deepEqual(exits, [0]); assert.ok(http.calls.includes('all'));
});

test('a failing service close is logged and still exits 0', async () => {
  const exits = [], logged = [];
  gracefulShutdown({ http: fakeHttp(), service: { async close() { throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' }); } },
    exit: code => exits.push(code), log: { error: line => logged.push(JSON.parse(line)) }, graceMs: 50, deadlineMs: 2000 })();
  await exited(exits);
  assert.deepEqual(exits, [0]); assert.equal(logged[0].event, 'coding_close_failed');
});

test('only a genuine hang past the deadline exits 1', async () => {
  const exits = [];
  const http = { close() {}, closeIdleConnections() {}, closeAllConnections() {} };
  gracefulShutdown({ http, service: { async close() {} }, exit: code => exits.push(code), log: quiet, graceMs: 10, deadlineMs: 40 })();
  await exited(exits);
  assert.deepEqual(exits, [1]);
});
