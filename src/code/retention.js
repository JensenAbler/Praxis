// Finished workspaces leave by themselves.
//
// THE RULE is the owner's: once work is on GitHub it need not take up space
// here. So this never judges whether a workspace looks finished. It removes one
// only when Praxis's own receipts prove every source file in it is in a commit
// that was pushed to main, or that nothing in it was changed at all.
//
// Snapshots follow. Each is a copy of a commit on GitHub main, kept because a
// workspace was made from it. When no workspace and no project points at one, it
// goes too, which is what keeps project_sync from running out of room.
//
// WHAT GIT DOES NOT SEE is looked for first. A workspace holding a private file
// (.env, keys) stays. Scratch folders that agents hide inside node_modules are
// packed into the archive directory before the workspace goes.
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { IGNORED, manifest, normalizePath } from './paths.js';

const HOUR = 60 * 60 * 1000;
/** broker.js refuses to export past this. It ships separately, so a test compares the two. */
export const SNAPSHOT_LIMIT_BYTES = 512 * 1024 * 1024;
export const RETENTION = Object.freeze({
  // Long enough that a workspace someone returns to daily is never pulled away.
  idleMs: 48 * HOUR,
  // When snapshots pass `high`, the oldest go sooner, until they are under `low`.
  crowdedIdleMs: 6 * HOUR, high: 0.8, low: 0.6,
  // A release or deployment being prepared reads the snapshot of a sync just made.
  freshMs: HOUR,
  firstMs: 2 * 60 * 1000, everyMs: HOUR, spareBytes: 1024 * 1024 * 1024,
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Dot entries package managers and build tools make in node_modules. Any other is an agent's own. */
const TOOL_ENTRIES = new Set(['.bin', '.cache', '.package-lock.json', '.vite', '.vite-temp', '.yarn-integrity', '.modules.yaml', '.pnpm', '.praxis-preparation']);
const pause = () => new Promise(resolve => setImmediate(resolve));
const megabytes = bytes => Math.round(bytes / 1024 / 1024);

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(output) : reject(new Error(`${command} exited ${code}`)));
  });
}

export class Retention {
  constructor({ store, workspaces, exportDirectory, archiveDirectory, mayWrite = () => true, clock = Date.now,
    policy = RETENTION, limitBytes = SNAPSHOT_LIMIT_BYTES, log = () => {} }) {
    Object.assign(this, { store, db: store.db, workspaces, exportDirectory, archiveDirectory, mayWrite, clock, policy, limitBytes, log });
    // Beside the exports, so a rename takes a snapshot out of the broker's sight in one step.
    this.retired = join(dirname(exportDirectory), 'retired');
    this.sizes = new Map(); this.timers = []; this.running = null; this.last = null;
    rmSync(this.retired, { recursive: true, force: true });
  }

  start() {
    this.timers = [setTimeout(() => this.sweep(), this.policy.firstMs), setInterval(() => this.sweep(), this.policy.everyMs)];
    for (const timer of this.timers) timer.unref();
  }
  /** A sync just used more room, or failed for want of it. */
  nudge() {
    clearTimeout(this.soon);
    this.soon = setTimeout(() => this.sweep(), 2000); this.soon.unref();
  }
  async close() {
    this.closing = true;
    for (const timer of [...this.timers, this.soon]) clearTimeout(timer);
    await this.running;
  }

  sweep() {
    this.running ??= this._sweep()
      .catch(error => { this.log({ event: 'retention_failed', type: error?.name, code: error?.code }); })
      .finally(() => { this.running = null; });
    return this.running;
  }
  async _sweep() {
    const { idleMs, crowdedIdleMs, high, low } = this.policy;
    const outcome = { archived: [], kept: [], snapshotsRemoved: 0, freedBytes: 0 };
    for (const row of this._idle(idleMs)) if (!await this._visit(row, outcome)) break;
    await this._prune(outcome);
    if (await this.usage() > this.limitBytes * high) {
      for (const row of this._idle(crowdedIdleMs)) {
        if (outcome.kept.some(kept => kept.workspaceId === row.id)) continue;
        if (!await this._visit(row, outcome)) break;
        await this._prune(outcome);
        if (await this.usage() <= this.limitBytes * low) break;
      }
    }
    const bytes = await this.usage();
    this.last = { at: new Date(this.clock()).toISOString(), bytes, snapshots: this.sizes.size, ...outcome };
    if (outcome.archived.length || outcome.snapshotsRemoved) {
      this.log({ event: 'retention_swept', archived: outcome.archived.length, snapshotsRemoved: outcome.snapshotsRemoved,
        freedMegabytes: megabytes(outcome.freedBytes), snapshotMegabytes: megabytes(bytes) });
    }
    return this.last;
  }

  /** Ready workspaces nobody has touched for this long, longest first. A job or a commit counts as a touch. */
  _idle(idleMs) {
    const touched = ['code_jobs', 'code_git_requests', 'operations'].map(table => this.db.prepare(`SELECT MAX(updated_at) AS at FROM ${table} WHERE workspace_id = ?`));
    const before = new Date(this.clock() - idleMs).toISOString();
    return this.db.prepare("SELECT * FROM workspaces WHERE status = 'ready'").all()
      .map(row => ({ ...row, touchedAt: [row.updated_at, ...touched.map(query => query.get(row.id).at ?? '')].sort().at(-1) }))
      .filter(row => row.touchedAt < before)
      .sort((a, b) => a.touchedAt.localeCompare(b.touchedAt));
  }

  /** False stops the sweep: the service is closing or handing over to a new release. */
  async _visit(row, outcome) {
    await pause();
    if (this.closing || !this.mayWrite()) return false;
    let scratch = null;
    try {
      const state = manifest(row.path), proof = this.proof(row, state);
      if (proof.keep) { outcome.kept.push({ workspaceId: row.id, projectId: row.project_id, label: row.label, reason: proof.keep }); return true; }
      scratch = await this._pack(row);
      if (scratch?.keep) { outcome.kept.push({ workspaceId: row.id, projectId: row.project_id, label: row.label, reason: scratch.keep }); return true; }
      if (this.closing || !this.mayWrite()) { this._discard(scratch); return false; }
      // Recorded first, and read only once the workspace is gone. Not one transaction with the
      // removal: that keeps its own journal, committed before it touches a file, to survive a crash.
      this.db.prepare(`INSERT OR REPLACE INTO workspace_archives (workspace_id,owner,project_id,label,base_revision,commit_hash,proof,scratch_path,scratch_bytes,archived_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(row.id, row.owner, row.project_id, row.label, row.base_revision, proof.commit, proof.how,
        scratch?.path ?? null, scratch?.bytes ?? 0, new Date(this.clock()).toISOString());
      try {
        // Checks again that it is idle and still at the revision the proof was about.
        this.workspaces.remove({ owner: row.owner, workspaceId: row.id, expectedRevision: state.revision, preview: false, discard: true,
          idempotencyKey: `auto-archive.${row.id}.${state.revision.slice(0, 12)}` });
      } catch (error) {
        // Refused before it began: nothing was archived. Interrupted: the journal finishes it later.
        if (this.db.prepare('SELECT status FROM workspaces WHERE id = ?').get(row.id).status !== 'ready') scratch = null;
        else this.db.prepare('DELETE FROM workspace_archives WHERE workspace_id = ?').run(row.id);
        throw error;
      }
      outcome.archived.push({ workspaceId: row.id, projectId: row.project_id, label: row.label, commit: proof.commit });
    } catch (error) {
      this._discard(scratch);
      outcome.kept.push({ workspaceId: row.id, projectId: row.project_id, label: row.label, reason: `It could not be checked or removed (${error?.code ?? error?.name}).` });
    }
    return true;
  }

  /** `{ commit, how }` when everything in the workspace is on GitHub, otherwise `{ keep }` saying what is not. */
  proof(row, state) {
    if (Object.values(state.entries).some(entry => entry.kind !== 'file')) return { keep: 'It holds a link or special file that Git does not have.' };
    if (this._private(row.path)) return { keep: 'It holds private files or a Git folder, which are never sent to GitHub.' };
    if (JSON.stringify(state.entries) === JSON.stringify(JSON.parse(row.baseline_json))) return { commit: row.base_revision, how: 'unchanged' };
    const head = this.db.prepare('SELECT * FROM code_git_workspace_heads WHERE workspace_id = ?').get(row.id);
    if (!head) return { keep: 'Its edits were never committed.' };
    if (head.revision !== state.revision) return { keep: 'It was edited after its last commit.' };
    const pushed = this.db.prepare(`SELECT 1 FROM code_git_requests WHERE owner = ? AND project_id = ? AND integrated = 1
      AND kind IN ('push','projectPublish') AND json_extract(request_json,'$.commitOperationId') = ?`).get(row.owner, row.project_id, head.operation_id);
    return pushed ? { commit: head.commit_hash, how: 'pushed' } : { keep: 'Its last commit was never pushed.' };
  }
  /** The source manifest skips protected names, so it cannot vouch for them. */
  _private(directory) {
    return readdirSync(directory, { withFileTypes: true }).some(entry => {
      if (IGNORED.has(entry.name)) return false;
      try { normalizePath(entry.name); } catch { return true; }
      return entry.isDirectory() && this._private(join(directory, entry.name));
    });
  }

  async _pack(row) {
    const modules = join(row.path, 'node_modules');
    if (!existsSync(modules) || !lstatSync(modules).isDirectory()) return null;
    const names = readdirSync(modules).filter(name => name.startsWith('.') && !TOOL_ENTRIES.has(name));
    if (!names.length) return null;
    mkdirSync(this.archiveDirectory, { recursive: true, mode: 0o700 });
    const size = Number((await run('du', ['-sck', '--', ...names.map(name => join(modules, name))])).trim().split('\n').at(-1).split('\t')[0]) * 1024;
    const disk = statfsSync(this.archiveDirectory);
    if (disk.bavail * disk.bsize < size + this.policy.spareBytes) return { keep: 'There is not enough disk space to keep its scratch files.' };
    const path = join(this.archiveDirectory, `${row.id}-scratch.tar.gz`), pending = `${path}.pending`;
    try {
      await run('tar', ['-czf', pending, '-C', modules, '--', ...names]);
      renameSync(pending, path);
    } finally { rmSync(pending, { force: true }); }
    return { path, bytes: lstatSync(path).size };
  }
  _discard(scratch) { if (scratch?.path) rmSync(scratch.path, { force: true }); }

  _snapshots() { return readdirSync(this.exportDirectory).filter(name => UUID.test(name)); }
  /** Snapshots never change, so each is measured once. */
  async usage() {
    const present = new Set(this._snapshots());
    for (const name of this.sizes.keys()) if (!present.has(name)) this.sizes.delete(name);
    for (const name of present) {
      if (this.sizes.has(name)) continue;
      await pause();
      let bytes = 0;
      const visit = directory => { for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) visit(path); else bytes += lstatSync(path).size;
      } };
      visit(join(this.exportDirectory, name));
      this.sizes.set(name, bytes);
    }
    return [...this.sizes.values()].reduce((sum, bytes) => sum + bytes, 0);
  }

  async _prune(outcome) {
    // The broker measures this directory while it syncs. Do not move things under it.
    const recently = new Date(this.clock() - this.policy.freshMs).toISOString();
    if (this.db.prepare(`SELECT 1 FROM code_git_requests WHERE kind IN ('sync','projectCreate','projectAdopt') AND integrated = 0
      AND json_extract(receipt_json,'$.status') IN ('queued','running','uncertain') AND updated_at > ?`).get(recently)) return;
    const used = [
      ...this.db.prepare('SELECT snapshot_path AS path FROM project_snapshot_overrides').all(),
      ...this.db.prepare("SELECT snapshot_path AS path FROM workspaces WHERE status != 'removed'").all(),
      ...[...this.workspaces.projects.values()].map(project => ({ path: project.snapshotPath })),
    ].map(row => row.path);
    for (const name of this._snapshots()) {
      const root = join(this.exportDirectory, name);
      if (used.some(path => path === root || path.startsWith(`${root}/`))) continue;
      // Only a finished sync: that is a commit on GitHub main, and can be fetched again.
      if (!this.db.prepare("SELECT 1 FROM code_git_requests WHERE id = ? AND kind = 'sync' AND integrated = 1 AND updated_at <= ?").get(name, recently)) continue;
      await pause();
      if (this.closing || !this.mayWrite()) return;
      await this.usage();
      mkdirSync(this.retired, { recursive: true, mode: 0o700 });
      renameSync(root, join(this.retired, name));
      rmSync(join(this.retired, name), { recursive: true });
      outcome.snapshotsRemoved++; outcome.freedBytes += this.sizes.get(name) ?? 0;
      this.sizes.delete(name);
    }
  }

  /** For operations_list, which every new conversation is told to read first. */
  status() {
    const rule = `A workspace whose work is all on GitHub is archived after ${this.policy.idleMs / HOUR} idle hours, or ${this.policy.crowdedIdleMs / HOUR} when snapshots are over ${this.policy.high * 100}% full.`;
    if (!this.last) return { rule, checkedAt: null };
    const { at, bytes, snapshots, archived, kept, snapshotsRemoved } = this.last;
    return { rule, checkedAt: at, snapshots, snapshotMegabytes: megabytes(bytes), limitMegabytes: megabytes(this.limitBytes),
      percentFull: Math.round((bytes / this.limitBytes) * 100), lastCheck: { archived: archived.length, snapshotsRemoved },
      idleButNotSaved: { items: kept.slice(0, 5), total: kept.length } };
  }
}
