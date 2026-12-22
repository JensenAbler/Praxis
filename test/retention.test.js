import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodeStore } from '../src/code/store.js';
import { WorkspaceManager } from '../src/code/workspaces.js';
import { CodeGit } from '../src/code/git.js';
import { manifest, sha256 } from '../src/code/paths.js';
import { Retention, RETENTION, SNAPSHOT_LIMIT_BYTES } from '../src/code/retention.js';

const HOUR = 60 * 60 * 1000, owner = 'owner', projectId = 'demo';

/** The real workspace manager and Git client, with a broker that always agrees. */
async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'praxis-retention-'));
  const dataDirectory = join(root, 'private'), workspaceDirectory = join(root, 'workspaces');
  const exportDirectory = join(root, 'exchange', 'exports'), outboxDirectory = join(root, 'exchange', 'outbox'), seed = join(root, 'seed');
  for (const path of [exportDirectory, seed]) mkdirSync(path, { recursive: true });
  writeFileSync(join(seed, 'main.js'), 'seed\n');
  const store = new CodeStore(dataDirectory);
  store.db.exec('CREATE TABLE code_jobs (id TEXT, owner TEXT, workspace_id TEXT, status TEXT, updated_at TEXT)');
  const workspaces = new WorkspaceManager({ store, dataDirectory, workspaceDirectory,
    projects: [{ id: projectId, name: 'Demo', repository: 'fixture:demo', revision: '1'.repeat(40), snapshotPath: seed }] });
  let synced = 0;
  const receipt = (args, kind, result) => ({ operationId: args.operationId, kind, status: 'completed', projectId, ...(result.workspaceId ? { workspaceId: result.workspaceId } : {}), result });
  const commits = new Map();
  const broker = {
    async sync(args) {
      const directory = join(exportDirectory, args.operationId), files = join(directory, 'files'), commit = String(++synced + 1).repeat(40).slice(0, 40);
      mkdirSync(files, { recursive: true });
      writeFileSync(join(files, 'main.js'), `version ${synced}\n`);
      const state = manifest(files);
      writeFileSync(join(directory, 'manifest.json'), JSON.stringify({ version: 1, projectId, commit, revision: state.revision, entries: state.entries }));
      return receipt(args, 'sync', { exportId: args.operationId, commit, revision: state.revision, branch: 'main' });
    },
    async commit(args) {
      commits.set(args.operationId, args);
      return { ...receipt(args, 'commit', { commit: sha256(args.operationId).slice(0, 40), parentCommit: args.parentCommit, revision: args.revision, branch: 'main' }), workspaceId: args.workspaceId };
    },
    async push(args) {
      return { ...receipt(args, 'push', { commit: sha256(args.commitOperationId).slice(0, 40), branch: 'main' }), workspaceId: commits.get(args.commitOperationId).workspaceId };
    },
  };
  const git = new CodeGit({ store, workspaces, broker, outboxDirectory, exportDirectory });
  let key = 0;
  const next = () => `retention-key-${++key}`;
  const sync = () => git.sync({ owner, projectId, idempotencyKey: next() });
  const open = async (snapshot, label) => {
    const { workspaceId } = workspaces.create({ owner, projectId, baseRevision: snapshot.result.commit, idempotencyKey: next(), label });
    const path = join(workspaceDirectory, workspaceId);
    const edit = text => writeFileSync(join(path, 'main.js'), text);
    const commit = () => git.commit({ owner, workspaceId, expectedRevision: workspaces.inspect({ owner, workspaceId }).revision, idempotencyKey: next(), message: 'Change' });
    const push = async () => { const made = await commit(); await git.push({ owner, commitOperationId: made.operationId, idempotencyKey: next() }); return made.result.commit; };
    return { workspaceId, path, edit, commit, push };
  };
  const retention = (hoursLater, options = {}) => new Retention({ store, workspaces, exportDirectory, archiveDirectory: join(root, 'archive'),
    clock: () => Date.now() + hoursLater * HOUR, ...options });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, store, workspaces, git, sync, open, retention, exportDirectory, broker,
    ready: () => workspaces.list({ owner }).workspaces.map(row => row.label).sort() };
}

test('work that is on GitHub leaves, and everything else stays with the reason', async t => {
  const f = await fixture(t), first = await f.sync();
  const pushed = await f.open(first, 'pushed'); pushed.edit('pushed\n');
  const commit = await pushed.push();
  await f.open(first, 'unchanged');
  const scratch = await f.open(first, 'with scratch'); scratch.edit('scratch\n'); await scratch.push();
  mkdirSync(join(scratch.path, 'node_modules', '.eval'), { recursive: true }); mkdirSync(join(scratch.path, 'node_modules', '.bin'));
  writeFileSync(join(scratch.path, 'node_modules', '.eval', 'notes.txt'), 'forty minutes of measurements\n');
  const uncommitted = await f.open(first, 'never committed'); uncommitted.edit('draft\n');
  const local = await f.open(first, 'never pushed'); local.edit('local\n'); await local.commit();
  const later = await f.open(first, 'edited after'); later.edit('one\n'); await later.push(); later.edit('two\n');
  const secret = await f.open(first, 'private file'); secret.edit('secret\n'); await secret.push(); writeFileSync(join(secret.path, '.env'), 'KEY=1\n');

  await f.retention(1).sweep();
  assert.equal(f.ready().length, 7, 'nothing goes while it is fresh');

  const result = await f.retention(72).sweep();
  assert.deepEqual(result.archived.map(row => row.label).sort(), ['pushed', 'unchanged', 'with scratch']);
  assert.deepEqual(f.ready(), ['edited after', 'never committed', 'never pushed', 'private file']);
  const reasons = Object.fromEntries(result.kept.map(row => [row.label, row.reason]));
  assert.match(reasons['never committed'], /never committed/);
  assert.match(reasons['never pushed'], /never pushed/);
  assert.match(reasons['edited after'], /after its last commit/);
  assert.match(reasons['private file'], /private files/);

  assert.throws(() => f.workspaces.inspect({ owner, workspaceId: pushed.workspaceId }), error => error.code === 'NOT_FOUND' && error.message.includes(commit));
  const kept = readdirSync(join(f.root, 'archive'));
  assert.deepEqual(kept, [`${scratch.workspaceId}-scratch.tar.gz`]);
  assert.match(execFileSync('tar', ['-xzOf', join(f.root, 'archive', kept[0]), '.eval/notes.txt'], { encoding: 'utf8' }), /forty minutes/);
});

test('a snapshot goes once nothing points at it, and never the project\'s current one', async t => {
  const f = await fixture(t), first = await f.sync();
  const held = await f.open(first, 'draft'); held.edit('draft\n');
  const second = await f.sync();
  await f.retention(72).sweep();
  assert.deepEqual(readdirSync(f.exportDirectory).sort(), [first.operationId, second.operationId].sort(), 'an open workspace still diffs against its base');
  const at = f.workspaces.inspect({ owner, workspaceId: held.workspaceId });
  f.workspaces.remove({ owner, workspaceId: held.workspaceId, expectedRevision: at.revision, preview: false, discard: true, idempotencyKey: 'remove-the-draft' });
  const retention = f.retention(72), result = await retention.sweep();
  assert.equal(result.snapshotsRemoved, 1); assert.ok(result.freedBytes > 0);
  assert.deepEqual(readdirSync(f.exportDirectory), [second.operationId]);
  const status = retention.status();
  assert.equal(status.snapshots, 1); assert.match(status.rule, /48 idle hours/);
});

test('snapshots stay put while a sync is under way', async t => {
  const f = await fixture(t), first = await f.sync(); await f.sync();
  await f.retention(0).sweep();
  assert.ok(existsSync(join(f.exportDirectory, first.operationId)), 'a release may still be copying one this fresh');
  f.store.db.exec("UPDATE code_git_requests SET updated_at = '2026-01-01T00:00:00.000Z'");
  const agree = f.broker.sync;
  f.broker.sync = async args => ({ operationId: args.operationId, kind: 'sync', status: 'running', projectId, result: null });
  await f.sync();
  await f.retention(0).sweep();
  assert.ok(existsSync(join(f.exportDirectory, first.operationId)));
  f.broker.sync = agree;
  await f.retention(1).sweep();
  assert.ok(!existsSync(join(f.exportDirectory, first.operationId)), 'a sync that never settled does not block it for ever');
});

test('when snapshots are crowded, saved work goes after six hours instead of forty-eight', async t => {
  const f = await fixture(t), first = await f.sync();
  const pushed = await f.open(first, 'pushed'); pushed.edit('pushed\n'); await pushed.push();
  const draft = await f.open(first, 'draft'); draft.edit('draft\n');
  await f.retention(7).sweep();
  assert.deepEqual(f.ready(), ['draft', 'pushed']);
  await f.retention(5, { limitBytes: 100 }).sweep();
  assert.deepEqual(f.ready(), ['draft', 'pushed']);
  await f.retention(7, { limitBytes: 100 }).sweep();
  assert.deepEqual(f.ready(), ['draft'], 'crowding never makes unsaved work leave');
});

test('a running command, or a release being swapped in, holds everything still', async t => {
  const f = await fixture(t), first = await f.sync();
  const pushed = await f.open(first, 'pushed'); pushed.edit('pushed\n'); await pushed.push();
  await f.retention(72, { mayWrite: () => false }).sweep();
  assert.deepEqual(f.ready(), ['pushed']);
  f.store.db.prepare("INSERT INTO code_jobs VALUES ('job',?,?,'running','2026-01-01T00:00:00.000Z')").run(owner, pushed.workspaceId);
  const result = await f.retention(72).sweep();
  assert.match(result.kept[0].reason, /WORKSPACE_BUSY/);
  assert.deepEqual(f.ready(), ['pushed']);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS count FROM workspace_archives').get().count, 0);
});

test('the limit here is the one the broker enforces', () => {
  const broker = readFileSync(new URL('../src/git/broker.js', import.meta.url), 'utf8');
  const [, limit] = /<= ([\d* ]+), 'LIMIT_EXCEEDED', 'Immutable export storage is full/.exec(broker);
  assert.equal(limit.split('*').reduce((product, part) => product * Number(part), 1), SNAPSHOT_LIMIT_BYTES);
  assert.ok(RETENTION.low < RETENTION.high && RETENTION.high < 1);
});
