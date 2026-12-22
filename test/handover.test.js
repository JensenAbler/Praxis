import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { CodeStore } from '../src/code/store.js';
import { WorkspaceManager } from '../src/code/workspaces.js';
import { Handovers, HANDOVER } from '../src/code/handover.js';
import { sha256 } from '../src/code/paths.js';

const owner = 'jensen', BASE = 'fixture-base';
const SOURCE = { 'README.md': 'Welcome\n', 'src/a.js': 'one\ntwo\nthree\n', 'src/gone.js': 'old\n', 'run.sh': '#!/bin/sh\n' };
const put = (root, files) => { for (const [path, content] of Object.entries(files)) { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), content); } };

/** A Praxis workspace on one side, and on the other a sandbox: a Git clone of the same source. */
async function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'praxis-handover-')), snapshotPath = join(root, 'snapshot'), sandbox = join(root, 'sandbox');
  for (const place of [snapshotPath, sandbox]) { mkdirSync(place); put(place, SOURCE); }
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: sandbox, maxBuffer: 1 << 28 });
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'base');
  const store = new CodeStore(join(root, 'private'));
  store.db.exec('CREATE TABLE code_jobs (id TEXT, owner TEXT, workspace_id TEXT, status TEXT)');
  const workspaces = new WorkspaceManager({ store, dataDirectory: join(root, 'private'), workspaceDirectory: join(root, 'workspaces'),
    projects: [{ id: 'demo', name: 'Demo', revision: BASE, snapshotPath, repository: 'fixture:demo' }] });
  const { workspaceId, result } = workspaces.create({ owner, projectId: 'demo', baseRevision: BASE, idempotencyKey: 'create-demo-1' });
  const app = express(), http = createServer(app);
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  const directory = join(root, 'private', 'handover');
  const handovers = new Handovers({ workspaces, directory, publicUrl: `http://127.0.0.1:${http.address().port}/handover`, ...options });
  app.put('/handover', handovers.handler());
  t.after(async () => { await new Promise(resolve => http.close(resolve)); store.close(); rmSync(root, { recursive: true, force: true }); });
  let key = 0;
  const ask = (bytes, more = {}) => ({ owner, workspaceId, expectedRevision: workspaces.inspect({ owner, workspaceId }).revision, sha256: sha256(bytes), bytes: bytes.length, idempotencyKey: `handover-key-${++key}`, ...more });
  const diff = (...flags) => { git('add', '-A', '-f'); return git('diff', '--cached', ...(flags.length ? flags : ['--binary', '--full-index', '--no-renames']), 'HEAD'); };
  const send = async (ticket, body) => {
    const response = await fetch(ticket.uploadUrl, { method: 'PUT', body, headers: { authorization: /Bearer [\w-]+/.exec(ticket.command)[0] } });
    return { status: response.status, ...await response.json() };
  };
  const deliver = body => send(handovers.open(ask(body)), body);
  return { root, sandbox, git, workspaces, workspaceId, created: result, workspacePath: join(root, 'workspaces', workspaceId), handovers, directory, ask, diff, send, deliver };
}

test('a patch arrives whole: text, binary, new, deleted and executable files come out identical', async t => {
  const f = await fixture(t), image = randomBytes(40000);
  put(f.sandbox, { 'src/a.js': 'one\n2\nthree\nfour', 'deep/new/file.txt': 'näive\r\n', 'image.bin': image, 'empty.txt': '' });
  rmSync(join(f.sandbox, 'src/gone.js')); chmodSync(join(f.sandbox, 'run.sh'), 0o755);
  const patch = f.diff(), wanted = f.ask(patch), ticket = f.handovers.open(wanted);
  assert.equal(ticket.state, 'waiting'); assert.match(ticket.command, /^curl .*handover\.patch/);
  const { status, data } = await f.send(ticket, patch);
  assert.equal(status, 200); assert.equal(data.kind, 'handover');
  assert.deepEqual(data.result.changedPaths, ['deep/new/file.txt', 'empty.txt', 'image.bin', 'run.sh', 'src/a.js', 'src/gone.js']);
  for (const path of ['README.md', 'src/a.js', 'deep/new/file.txt', 'image.bin', 'empty.txt', 'run.sh']) {
    assert.deepEqual(readFileSync(join(f.workspacePath, path)), readFileSync(join(f.sandbox, path)), path);
  }
  assert.ok(statSync(join(f.workspacePath, 'run.sh')).mode & 0o100);
  assert.throws(() => readFileSync(join(f.workspacePath, 'src/gone.js')), { code: 'ENOENT' });
  assert.equal(f.workspaces.inspect({ owner, workspaceId: f.workspaceId }).revision, data.result.revision);
  // A dropped answer is recovered by sending or asking again; neither applies it twice.
  assert.deepEqual((await f.send(ticket, patch)).data, data);
  assert.deepEqual(f.handovers.open(wanted), { state: 'delivered', receipt: data });
  assert.deepEqual(readdirSync(f.directory), [], 'no copy of the patch is left behind');
});

test('a ticket delivers only the declared file, once asked for, for fifteen minutes', async t => {
  let now = Date.now();
  const f = await fixture(t, { clock: () => now });
  put(f.sandbox, { 'src/a.js': 'changed\n' });
  const patch = f.diff(), before = f.workspaces.inspect({ owner, workspaceId: f.workspaceId }).revision;
  const other = Buffer.from(patch); other[other.length - 2] ^= 1;
  const ticket = f.handovers.open(f.ask(patch));
  const swapped = await f.send(ticket, other);
  assert.equal(swapped.status, 422); assert.equal(swapped.error.code, 'HASH_MISMATCH');
  assert.equal((await f.send(ticket, Buffer.concat([patch, patch]))).status, 422);
  const forged = { ...ticket, command: `Bearer ${'A'.repeat(43)}` };
  assert.equal((await f.send(forged, patch)).status, 401);
  now += HANDOVER.ticketMs;
  const late = await f.send(ticket, patch);
  assert.equal(late.status, 401); assert.equal(late.error.code, 'TICKET_INVALID');
  assert.equal(f.workspaces.inspect({ owner, workspaceId: f.workspaceId }).revision, before);
  assert.ok(!JSON.stringify([...f.handovers.tickets]).includes(/Bearer ([\w-]+)/.exec(ticket.command)[1]), 'the ticket itself is not kept');
});

test('a patch made from other source is refused, even where Git would have squeezed it in', async t => {
  const f = await fixture(t);
  // Git alone accepts this hunk a few lines lower down.
  put(f.sandbox, { 'src/a.js': 'zero\nzero\none\ntwo\nthree\n' }); f.git('add', '-A'); f.git('commit', '-qm', 'the sandbox moved on');
  put(f.sandbox, { 'src/a.js': 'zero\nzero\none\ntwo\nTHREE\n' });
  const refused = await f.deliver(f.diff());
  assert.equal(refused.status, 409); assert.equal(refused.error.code, 'PATCH_CONFLICT');
  assert.equal(f.workspaces.inspect({ owner, workspaceId: f.workspaceId }).dirty, false);
});

test('a workspace someone else edited meanwhile is not written over', async t => {
  const f = await fixture(t);
  put(f.sandbox, { 'src/a.js': 'mine\n' });
  const patch = f.diff(), ticket = f.handovers.open(f.ask(patch));
  writeFileSync(join(f.workspacePath, 'README.md'), 'theirs\n');
  const refused = await f.send(ticket, patch);
  assert.equal(refused.status, 409); assert.equal(refused.error.code, 'REVISION_CONFLICT');
  assert.equal(readFileSync(join(f.workspacePath, 'src/a.js'), 'utf8'), SOURCE['src/a.js']);
});

test('patches that could lie or reach outside the source are refused with what to do instead', async t => {
  const f = await fixture(t);
  put(f.sandbox, { 'src/a.js': 'changed\n' });
  assert.match((await f.deliver(f.diff('--binary'))).error.message, /--full-index/);
  f.git('reset', '-q', '--hard'); f.git('mv', 'src/a.js', 'src/b.js');
  assert.match((await f.deliver(f.diff('--binary', '--full-index', '-M'))).error.message, /--no-renames/);
  for (const path of ['.env', 'node_modules/x.js', 'server.key']) {
    f.git('reset', '-q', '--hard'); put(f.sandbox, { [path]: 'x\n' });
    assert.equal((await f.deliver(f.diff())).error.code, 'PATH_REJECTED', path);
    f.git('reset', '-q', '--hard');
  }
  symlinkSync('/etc/passwd', join(f.sandbox, 'link'));
  assert.equal((await f.deliver(f.diff())).error.code, 'UNSAFE_PATH');
  f.git('reset', '-q', '--hard'); put(f.sandbox, { 'ab/x.txt': 'x\n' });
  const escape = Buffer.from(f.diff().toString().replaceAll('ab/x.txt', '../x.txt'));
  assert.equal((await f.deliver(escape)).ok, false);
  assert.equal((await f.deliver(Buffer.from('not a patch\n'))).error.code, 'PATCH_INVALID');
  assert.equal(f.workspaces.inspect({ owner, workspaceId: f.workspaceId }).dirty, false);
});

test('no ticket is issued until the owner opens the address, or while a release is swapped in', async t => {
  const closed = await fixture(t, { publicUrl: undefined }), patch = Buffer.from('x');
  assert.throws(() => closed.handovers.open(closed.ask(patch)), { code: 'HANDOVER_DISABLED' });
  const f = await fixture(t, { assertWritable() { throw Object.assign(new (class extends Error {})('draining'), {}); } });
  put(f.sandbox, { 'src/a.js': 'changed\n' });
  assert.equal((await f.deliver(f.diff())).ok, false);
  assert.equal(f.workspaces.inspect({ owner, workspaceId: f.workspaceId }).dirty, false);
});
