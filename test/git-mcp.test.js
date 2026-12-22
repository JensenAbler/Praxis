import { codeTools } from '../src/code/schema.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../src/server.js';
import { createCodingService } from '../src/code/server.js';
import { createGitService } from '../src/git/server.js';
import { TrustedGit } from '../src/git/git.js';

// Actual local Git and authenticated HTTP/MCP transport; deployment activation is an explicit fixture.
async function fixture(t, { native = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'praxis-git-mcp-'));
  const origin = join(root, 'origin.git'), mirror = join(root, 'mirror.git'), home = join(root, 'home'), snapshot = join(root, 'snapshot');
  for (const path of [home, snapshot]) mkdirSync(path);
  for (const path of [origin, mirror]) execFileSync('git', ['init', '--bare', '--initial-branch=main', path], { windowsHide: true, stdio: 'ignore' });
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com' };
  const rawGit = (directory, args, input) => execFileSync('git', ['--git-dir', directory, ...args], { env, input, encoding: 'utf8', windowsHide: true }).trim();
  const before = 'export const answer = 41;\n';
  const blob = rawGit(origin, ['hash-object', '-w', '--stdin'], before);
  const tree = rawGit(origin, ['mktree'], `100644 blob ${blob}\tanswer.js\n`);
  const base = rawGit(origin, ['commit-tree', tree, '-m', 'Fixture baseline']);
  rawGit(origin, ['update-ref', 'refs/heads/main', base]);
  writeFileSync(join(snapshot, 'answer.js'), before);
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  const privateJwk = { ...await exportJWK(privateKey), kid: 'git-mcp-fixture', use: 'sig', alg: 'RS256' };
  const publicJwk = { ...await exportJWK(publicKey), kid: 'git-mcp-fixture', use: 'sig', alg: 'RS256' };
  const salt = randomBytes(16), passwordHash = `scrypt$${salt.toString('base64url')}$${scryptSync('fixture-password', salt, 64).toString('base64url')}`;
  let gateway, backend, publishing;
  const gatewayHttp = createServer((req, res) => gateway.app(req, res));
  const backendHttp = createServer((req, res) => backend.app(req, res));
  const publishingHttp = createServer((req, res) => publishing.app(req, res));
  for (const server of [gatewayHttp, backendHttp, publishingHttp]) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${gatewayHttp.address().port}/praxis`, resourceUrl = `${baseUrl}/mcp`, issuer = `${baseUrl}/oauth`;
  const backendUrl = `http://127.0.0.1:${backendHttp.address().port}`, publishingUrl = `http://127.0.0.1:${publishingHttp.address().port}`;
  const repositories = [{ projectId: 'fixture', directory: mirror, remoteUrl: origin, defaultBranch: 'main', deployment: true,
    author: { name: 'Praxis Fixture', email: 'praxis-fixture@example.com' } }];
  const transport = new TrustedGit({ repositories, homeDirectory: home, allowLocalRemotes: true });
  const outboxDirectory = join(root, 'outbox'), exportDirectory = join(root, 'exports');
  mkdirSync(outboxDirectory); mkdirSync(exportDirectory);
  const activations = [], applied = new Map(); let deployedHead = base;
  const deployment = async input => {
    if (input.action === 'status') return input.operationId ? { operation: applied.get(input.operationId) } : { head: deployedHead, managedService: 'fixture', active: true };
    if (applied.has(input.operationId)) return applied.get(input.operationId);
    assert.equal(input.expectedHead, deployedHead);
    assert.equal(rawGit(origin, ['rev-parse', 'refs/heads/main']), input.targetCommit);
    activations.push(input); deployedHead = input.targetCommit;
    const result = { operationId: input.operationId, phase: 'completed', previousHead: input.expectedHead, head: input.targetCommit, processActive: true, fixture: true };
    applied.set(input.operationId, result); return result;
  };
  const publishingConfig = { issuer, resourceUrl, publicJwks: { keys: [publicJwk] }, dataDirectory: join(root, 'publishing-private'),
    release: 'git-fixture', pollIntervalMs: 20, outboxDirectory, exportDirectory, git: transport, repositories, deployment };
  publishing = createGitService(publishingConfig);
  const backendConfig = { issuer, resourceUrl, publicJwks: { keys: [publicJwk] }, dataDirectory: join(root, 'coding-private'),
    workspaceDirectory: join(root, 'workspaces'), release: 'git-fixture', pollIntervalMs: 20,
    runner: { async inspect() { return { exists: false }; }, ...(native ? { kind: 'native-root', homeDirectory: home, jobsDirectory: join(root, 'jobs') } : {}) },
    ...(native ? { handover: { publicUrl: `${backendUrl}/handover` } } : {}),
    git: { url: `${publishingUrl}/call`, outboxDirectory, exportDirectory, projectIds: ['fixture'] },
    projects: [{ id: 'fixture', name: 'Real Git fixture', repository: 'fixture:local-git', revision: base, snapshotPath: snapshot }] };
  backend = await createCodingService(backendConfig);
  const gatewayConfig = { baseUrl, allowLoopback: true, dataDirectory: join(root, 'gateway-private'), release: 'git-fixture', coding: { url: backendUrl },
    auth: { passwordHash, jwks: { keys: [privateJwk] }, cookieKeys: ['git-fixture-cookie-signing-key-at-least-32-characters'] } };
  gateway = await createApp({ ...gatewayConfig, applicationTools: codeTools });
  const clients = [];
  const token = (scope = 'praxis:code') => new SignJWT({ scope, client_id: 'git-fixture-client' })
    .setProtectedHeader({ alg: 'RS256', kid: privateJwk.kid, typ: 'at+jwt' }).setIssuer(issuer).setAudience(resourceUrl)
    .setSubject('jensen').setIssuedAt().setExpirationTime('5m').sign(privateKey);
  async function connect(scope = 'praxis:code') {
    const client = new Client({ name: 'git-workflow-fixture', version: '1.0.0' }); clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(resourceUrl), { requestInit: { headers: { authorization: `Bearer ${await token(scope)}` } } }));
    return client;
  }
  t.after(async () => {
    for (const client of clients) await client.close();
    for (const server of [gatewayHttp, backendHttp, publishingHttp]) await new Promise(resolve => server.close(resolve));
    await gateway.close(); await backend.close(); await publishing.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, base, origin, mirror, rawGit, exportDirectory, connect, token, backendUrl, publishingUrl, activations,
    backend: () => backend, publishing: () => publishing,
    async restart() {
      await backend.close(); await publishing.close(); await gateway.close();
      publishing = createGitService(publishingConfig); backend = await createCodingService(backendConfig); gateway = await createApp({ ...gatewayConfig, applicationTools: codeTools });
    } };
}
async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  assert.notEqual(result.isError, true, JSON.stringify(result)); assert.equal(result.structuredContent.ok, true);
  return result.structuredContent;
}
async function terminal(client, operationId) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const receipt = await call(client, 'git_operation_status', { operationId });
    if (['completed', 'failed', 'uncertain'].includes(receipt.status)) {
      assert.equal(receipt.status, 'completed', JSON.stringify(receipt)); return receipt;
    }
    await delay(20);
  }
  assert.fail('Git operation did not reach its terminal receipt');
}

test('files finished in a sandbox arrive by the printed command, are published, and the workspace later archives itself', { timeout: 60000 }, async t => {
  const f = await fixture(t, { native: true }), client = await f.connect();
  const first = await terminal(client, (await call(client, 'project_sync', { projectId: 'fixture', idempotencyKey: 'handover-sync-main' })).operationId);
  const { workspaceId } = await call(client, 'workspace_create', { projectId: 'fixture', baseRevision: f.base, idempotencyKey: 'handover-create-workspace', label: 'Built elsewhere' });
  const { revision } = await call(client, 'workspace_inspect', { workspaceId });

  // The sandbox: an ordinary clone, and nothing but the printed instructions.
  const sandbox = join(f.root, 'sandbox'), art = randomBytes(300000);
  execFileSync('git', ['clone', '-q', f.origin, sandbox]);
  writeFileSync(join(sandbox, 'answer.js'), 'export const answer = 42;\n'); writeFileSync(join(sandbox, 'art.bin'), art);
  const shell = command => promisify(execFile)('bash', ['-c', command], { cwd: sandbox });
  await shell('git add -A && git diff --binary --full-index --no-renames HEAD > handover.patch');
  const patch = readFileSync(join(sandbox, 'handover.patch'));
  const wanted = { workspaceId, expectedRevision: revision, sha256: createHash('sha256').update(patch).digest('hex'), bytes: patch.length, idempotencyKey: 'handover-first-patch' };
  const ticket = await call(client, 'workspace_handover', wanted);
  const stranger = await fetch(ticket.uploadUrl, { method: 'PUT', body: patch });
  assert.equal(stranger.status, 401); assert.equal((await stranger.json()).error.code, 'TICKET_INVALID');
  assert.equal((await fetch(ticket.uploadUrl)).status, 404);
  const receipt = JSON.parse((await shell(ticket.command)).stdout).data;
  assert.deepEqual(receipt.result.changedPaths, ['answer.js', 'art.bin']);
  assert.equal((await call(client, 'workspace_handover', wanted)).receipt.operationId, receipt.operationId);

  // The same through host_file_write, for a conversation whose app has not picked up the new tool.
  await shell('git -c user.name=t -c user.email=t@t commit -qm first');
  writeFileSync(join(sandbox, 'answer.js'), 'export const answer = 43;\n');
  await shell('git diff --binary --full-index --no-renames HEAD > handover.patch');
  const again = readFileSync(join(sandbox, 'handover.patch')), upload = { transferAction: 'begin', transferId: '0b5c1f7e-3c55-4d0e-9d1b-7a52b1c0a001', workspaceId,
    expectedRevision: receipt.result.revision, sha256: createHash('sha256').update(again).digest('hex'), totalBytes: again.length };
  const { expectedRevision: _revision, ...incomplete } = upload;
  assert.equal((await client.callTool({ name: 'host_file_write', arguments: incomplete })).structuredContent.error.code, 'INVALID_ARGUMENT');
  const later = JSON.parse((await shell((await call(client, 'host_file_write', upload)).command)).stdout).data;
  assert.deepEqual(later.result.changedPaths, ['answer.js']);
  assert.equal((await call(client, 'host_file_write', upload)).state, 'delivered');

  const commit = await terminal(client, (await call(client, 'git_commit', { workspaceId, expectedRevision: later.result.revision, message: 'Finished elsewhere', idempotencyKey: 'handover-commit' })).operationId);
  await terminal(client, (await call(client, 'git_push', { commitOperationId: commit.operationId, idempotencyKey: 'handover-push' })).operationId);
  assert.deepEqual(execFileSync('git', ['--git-dir', f.origin, 'show', 'main:art.bin'], { maxBuffer: 1 << 24 }), art);
  const second = await terminal(client, (await call(client, 'project_sync', { projectId: 'fixture', idempotencyKey: 'handover-sync-again' })).operationId);

  const { retention } = f.backend();
  await retention.sweep();
  assert.equal((await call(client, 'workspace_inspect', { workspaceId })).status, 'ready');
  retention.clock = () => Date.now() + 72 * 60 * 60 * 1000;
  await retention.sweep();
  const gone = await client.callTool({ name: 'workspace_inspect', arguments: { workspaceId } });
  assert.equal(gone.structuredContent.error.code, 'NOT_FOUND'); assert.ok(gone.structuredContent.error.message.includes(commit.result.commit));
  assert.ok(!existsSync(join(f.exportDirectory, first.operationId))); assert.ok(existsSync(join(f.exportDirectory, second.operationId)));
  const { storage } = (await call(client, 'operations_list')).recovery;
  assert.deepEqual([storage.snapshots, storage.lastCheck.archived, storage.idleButNotSaved.total], [1, 1, 0]);
});

test('authenticated MCP independently syncs, commits, pushes main, and recovers deployment through all three services', { timeout: 60000 }, async t => {
  const f = await fixture(t), client = await f.connect();
  const tools = await client.listTools();
  for (const name of ['project_sync', 'git_history', 'git_commit', 'git_push', 'git_operation_status', 'git_operations_list', 'deployment_status', 'deployment_fast_forward']) assert.ok(tools.tools.some(tool => tool.name === name));
  const sync = await call(client, 'project_sync', { projectId: 'fixture', idempotencyKey: 'mcp-sync-main' });
  const synced = await call(client, 'git_operation_wait', { operationId: sync.operationId });
  assert.equal(synced.status, 'completed');
  assert.equal(synced.wait.settled, true);
  assert.equal(synced.result.commit, f.base);
  assert.equal(synced.result.baseRevision, f.base);
  assert.equal((await call(client, 'project_inspect', { projectId: 'fixture' })).revision, synced.result.baseRevision);
  const project = await call(client, 'project_inspect', { projectId: 'fixture' });
  const workspace = await call(client, 'workspace_create', { projectId: 'fixture', baseRevision: project.revision, idempotencyKey: 'mcp-create-real-workspace', label: 'Real workflow' });
  const workspaceId = workspace.workspaceId;
  const before = await call(client, 'file_read', { workspaceId, path: 'answer.js' });
  const edit = await call(client, 'workspace_apply', { workspaceId, expectedRevision: before.revision, idempotencyKey: 'mcp-edit-real-source', changes: [
    { action: 'patch', path: 'answer.js', expectedSha256: before.sha256, oldText: '41', newText: '42' },
  ] });
  const diff = await call(client, 'workspace_diff', { workspaceId, expectedRevision: edit.result.revision });
  assert.match(diff.diff, /answer = 42/);
  const args = { workspaceId, expectedRevision: edit.result.revision, idempotencyKey: 'mcp-commit-real-source', message: 'Correct the fixture answer' };
  const commit = await call(client, 'git_commit', args), committed = await terminal(client, commit.operationId);
  assert.equal(committed.result.parentCommit, f.base);
  assert.equal(f.rawGit(f.mirror, ['show', `${committed.result.commit}:answer.js`]), 'export const answer = 42;');
  assert.equal(f.rawGit(f.origin, ['rev-parse', 'refs/heads/main']), f.base, 'commit alone does not publish');
  assert.equal((await call(client, 'git_commit', args)).operationId, commit.operationId);
  const push = await call(client, 'git_push', { commitOperationId: commit.operationId, idempotencyKey: 'mcp-push-real-main' });
  await terminal(client, push.operationId);
  assert.equal(f.rawGit(f.origin, ['rev-parse', 'refs/heads/main']), committed.result.commit);
  assert.equal(f.rawGit(f.origin, ['show', 'main:answer.js']), 'export const answer = 42;');
  await f.restart();
  const recovery = await f.connect();
  const history = await call(recovery, 'git_history', { projectId: 'fixture', limit: 10 });
  assert.equal(history.branch, 'main');
  assert.equal(history.head, committed.result.commit);
  assert.deepEqual(history.commits[0].parents, [f.base]);
  assert.equal(history.commits[0].message, 'Correct the fixture answer');
  const page = await call(recovery, 'operations_list', { workspaceId, limit: 1 });
  assert.equal(page.recovery.recent.items.find(row => row.kind === 'push').operationId, push.operationId);
  assert.equal(page.recovery.stagedUploads, null);
  assert.deepEqual(page.recovery.pendingGit.items, []);
  assert.ok(page.nextCursor);
  const older = await call(recovery, 'operations_list', { workspaceId, cursor: page.nextCursor });
  assert.equal(older.recovery, undefined);
  assert.equal(older.operations.length, 1);
  const recovered = await call(recovery, 'git_operations_list', { workspaceId });
  assert.deepEqual(recovered.operations.map(operation => operation.kind), ['push', 'commit']);
  assert.equal((await terminal(recovery, commit.operationId)).result.commit, committed.result.commit);
  const deployed = await call(recovery, 'deployment_status', { projectId: 'fixture' });
  assert.equal(deployed.head, f.base);
  const deployArgs = { pushOperationId: push.operationId, expectedHead: deployed.head, idempotencyKey: 'mcp-deploy-real-commit' };
  const deploy = await call(recovery, 'deployment_fast_forward', deployArgs), completed = await terminal(recovery, deploy.operationId);
  assert.equal(completed.result.fixture, true);
  assert.equal(completed.result.head, committed.result.commit);
  assert.equal(f.activations.length, 1);
  assert.equal((await call(recovery, 'deployment_fast_forward', deployArgs)).operationId, deploy.operationId);
  assert.equal(f.activations.length, 1);
  const state = JSON.stringify(f.backend().store.db.prepare('SELECT * FROM code_git_requests').all());
  assert.doesNotMatch(state, /Bearer |eyJhbGci/);
  assert.equal(f.publishing().broker.db.prepare('SELECT COUNT(*) AS n FROM git_operations').get().n, 4);
});

test('gateway, coding adapter, and publishing broker each reject probe permission and owner injection', { timeout: 60000 }, async t => {
  const f = await fixture(t), probe = await f.connect('praxis:probe');
  const denied = await probe.callTool({ name: 'project_sync', arguments: { projectId: 'fixture', idempotencyKey: 'denied-sync-main' } });
  assert.equal(denied.isError, true); assert.equal(denied.structuredContent.error.code, 'AUTHORIZATION_REQUIRED');
  for (const [url, action, args] of [[f.backendUrl, 'project_sync', { projectId: 'fixture', idempotencyKey: 'denied-backend-sync' }],
    [f.publishingUrl, 'list', {}]]) {
    const response = await fetch(`${url}/call`, { method: 'POST', headers: { authorization: `Bearer ${await f.token('praxis:probe')}`, 'content-type': 'application/json' }, body: JSON.stringify({ action, args }) });
    assert.equal(response.status, 401);
  }
  for (const [url, action] of [[f.backendUrl, 'git_operations_list'], [f.publishingUrl, 'list']]) {
    const response = await fetch(`${url}/call`, { method: 'POST', headers: { authorization: `Bearer ${await f.token()}`, 'content-type': 'application/json' }, body: JSON.stringify({ action, args: { owner: 'another-owner' } }) });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'INVALID_ARGUMENT');
  }
  assert.equal(f.publishing().broker.db.prepare('SELECT COUNT(*) AS n FROM git_operations').get().n, 0);
  assert.equal(f.backend().store.db.prepare('SELECT COUNT(*) AS n FROM code_git_requests').get().n, 0);
});
