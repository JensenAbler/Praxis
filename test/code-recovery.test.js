import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { recoveryView } from '../src/code/recovery.js';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE code_jobs(row_id INTEGER PRIMARY KEY,id,owner,workspace_id,status,updated_at,exit_code,termination_reason,cancel_requested,request_json);
    CREATE TABLE operations(row_id INTEGER PRIMARY KEY,id,owner,workspace_id,status,updated_at,kind,last_error);
    CREATE TABLE code_git_requests(row_id INTEGER PRIMARY KEY,id,owner,workspace_id,updated_at,kind,project_id,integrated,receipt_json);
    CREATE TABLE host_uploads(id,owner,record);
    INSERT INTO code_jobs VALUES
      (1,'lost','a','ws','interrupted','2026-09-01',NULL,'exit_unconfirmed',0,'PRIVATE'),
      (2,'active','a','host:alpha','running','2026-09-02',NULL,NULL,0,'PRIVATE'),
      (3,'PRIVATE','b','ws','queued','2026-09-03',NULL,NULL,0,'PRIVATE');
    INSERT INTO operations VALUES (1,'partial','a','ws','prepared','2026-09-03','apply','PRIVATE'),
      (2,'PRIVATE','b','ws','prepared','2026-09-04','apply',NULL);
    INSERT INTO code_git_requests VALUES
      (1,'maybe','a','ws','2026-09-04','push','fixture',0,'{"status":"uncertain","message":"PRIVATE"}'),
      (2,'PRIVATE','b','ws','2026-09-04','push','fixture',0,'{"status":"running"}'),
      (3,'failed','a','ws','2026-09-05','push','fixture',0,'{"status":"failed"}');
    INSERT INTO host_uploads VALUES
      ('leftover','a','{"state":"finalizing","path":"PRIVATE","offset":17}'),
      ('done','a','{"state":"completed"}'), ('gone','a','{"state":"aborted"}'),
      ('PRIVATE','b','{"state":"uploading"}');
  `);
  return { db, owner: 'a', gitEnabled: true, uploadsDb: db };
}

test('recovery separates uncertain and partial effects without leaking payloads or writing', t => {
  const input = fixture(t);
  input.db.exec('PRAGMA query_only=ON');
  const view = recoveryView(input);
  assert.equal(view.activeJobs.items[0].hostScope, 'alpha');
  assert.equal(view.jobsToReview.items[0].reason, 'exit_unconfirmed');
  assert.equal(view.preparedMutations.items[0].hasError, 1);
  assert.equal(view.pendingGit.items[0].status, 'uncertain');
  assert.equal(view.pendingGit.items.length, 1);
  assert.equal(view.recent.items[0].operationId, 'failed');
  assert.equal(view.stagedUploads.items.length, 1);
  assert.equal(view.stagedUploads.items[0].nextOffset, 17);
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE/);
  const local = recoveryView({ ...input, workspaceId: 'ws' });
  assert.deepEqual(local.activeJobs.items, []);
  assert.equal(local.stagedUploads, null);
  assert.equal(local.pendingGit.items.length, 1);
  assert.equal(recoveryView({ ...input, gitEnabled: false }).pendingGit, null);
});

test('busy history cannot hide an active job or an older interrupted job', t => {
  const input = fixture(t);
  for (let i = 0; i < 12; i++) {
    input.db.prepare("INSERT INTO code_jobs(id,owner,workspace_id,status,updated_at) VALUES (?,'a','ws','completed','2026-10-01')").run(String(i));
  }
  const view = recoveryView(input);
  assert.equal(view.recent.items.length, 5);
  assert.equal(view.recent.hasMore, true);
  assert.equal(view.activeJobs.items[0].jobId, 'active');
  assert.equal(view.jobsToReview.items[0].jobId, 'lost');
});
