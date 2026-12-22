// Finished files made outside Praxis, delivered as one Git patch.
//
// An agent often builds and tests in its own sandbox first. Retyping the result
// through workspace_apply costs tokens for every character and risks a slip.
// Here it declares the patch's SHA-256 through its authenticated connection,
// gets a short-lived ticket, and sends the bytes over plain HTTPS.
//
// A TICKET CAN DELIVER ONE THING. It is bound to a workspace, that workspace's
// revision and the declared SHA-256, so whoever stole one could only send the
// file that was already going to arrive.
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { IGNORED, WorkspaceError, manifest, normalizePath, readSafe, requireValue, safePath, sha256 } from './paths.js';

export const HANDOVER = Object.freeze({ patchBytes: 64 * 1024 * 1024, ticketMs: 15 * 60 * 1000, tickets: 32 });
const MAKE = 'git diff --binary --full-index --no-renames BASE > handover.patch';
const gitBlob = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const firstLine = output => output.toString('utf8').trim().split('\n')[0].slice(0, 300);

function git(args, tree) {
  const run = spawnSync('git', args, { cwd: tree, timeout: 30000, maxBuffer: 64 * 1024 * 1024,
    // No repository, no user or system configuration: only this patch and these files.
    env: { PATH: process.env.PATH, HOME: tree, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CEILING_DIRECTORIES: dirname(tree) } });
  if (run.error) throw new WorkspaceError('PATCH_TOOL_FAILED', 'Git could not process this patch on the server.');
  return run;
}

/**
 * Work out what a patch does to a workspace, without touching the workspace.
 *
 * Git applies it to a private copy of just the files it names. Git alone would
 * accept a hunk that lands a few lines off, so every file is also checked by
 * content hash, before and after: what comes out is what the sender tested, or
 * nothing is changed.
 */
export function planPatch({ root, state, patchPath, directory }) {
  const tree = mkdtempSync(join(directory, 'tree-'));
  try {
    const text = readFileSync(patchPath, 'latin1');
    // Lines of file content start with a space, plus or minus, so these match headers only.
    requireValue(!/^(?:rename|copy) (?:from|to) /m.test(text), `Make the patch without rename detection: ${MAKE}`, 'PATCH_INVALID');
    const listed = git(['apply', '--numstat', '-z', patchPath], tree);
    requireValue(listed.status === 0, `Git cannot read this patch: ${firstLine(listed.stderr)}`, 'PATCH_INVALID');
    const paths = new Set();
    for (const field of listed.stdout.toString('utf8').split('\0')) {
      if (!field) continue;
      const match = /^(?:\d+|-)\t(?:\d+|-)\t([^]+)$/.exec(field);
      requireValue(match, 'Git listed this patch in an unexpected form.', 'PATCH_INVALID');
      paths.add(match[1]);
    }
    requireValue(paths.size > 0, 'The patch changes no files.', 'NO_CHANGES');
    const before = new Map();
    for (const path of paths) {
      normalizePath(path);
      requireValue(!path.split('/').some(part => IGNORED.has(part)), 'A patch cannot write to excluded dependency/cache paths.', 'PATH_REJECTED');
      const target = safePath(root, path);
      requireValue(!existsSync(target) || lstatSync(target).isFile(), 'A patch target must be a file, not a directory.', 'PATH_REJECTED');
      const entry = state.entries[path];
      if (!entry) continue;
      requireValue(entry.kind === 'file', 'Unsafe entries must be removed by a command first.', 'UNSAFE_PATH');
      const bytes = readSafe(root, path), copy = join(tree, path);
      mkdirSync(dirname(copy), { recursive: true });
      writeFileSync(copy, bytes); chmodSync(copy, entry.mode === '100755' ? 0o755 : 0o644);
      before.set(path, { ...entry, blob: gitBlob(bytes) });
    }
    const applied = git(['apply', '--whitespace=nowarn', patchPath], tree);
    requireValue(applied.status === 0, `The patch does not fit this workspace: ${firstLine(applied.stderr)}`, 'PATCH_CONFLICT');

    const old = new Set(), fresh = new Set();
    for (const [, from, to] of text.matchAll(/^index ([0-9a-f]{40})\.\.([0-9a-f]{40})(?: [0-7]{6})?$/gm)) { old.add(from); fresh.add(to); }
    const after = manifest(tree).entries, files = [];
    requireValue(Object.keys(after).every(path => paths.has(path)), 'The patch wrote a file it did not list.', 'PATCH_INVALID');
    for (const path of [...paths].sort()) {
      const was = before.get(path), now = after[path];
      requireValue(!now || now.kind === 'file', 'A patch can only create ordinary files, not links.', 'UNSAFE_PATH');
      requireValue(was || now, 'The patch names a file it neither changes nor creates.', 'PATCH_INVALID');
      const bytes = now ? readSafe(tree, path) : null, blob = bytes && gitBlob(bytes);
      if (was && now && was.blob === blob) {
        if (was.mode === now.mode) continue;
      } else {
        requireValue(old.size > 0, `The patch lacks full file hashes. Make it with: ${MAKE}`, 'PATCH_INVALID');
        requireValue(!was || old.has(was.blob), `The patch was made from a different version of ${path}.`, 'PATCH_CONFLICT');
        requireValue(!now || fresh.has(blob), `Applying the patch did not reproduce the sender's ${path}.`, 'PATCH_CONFLICT');
      }
      files.push({ path, before: was?.sha256 ?? null, content: bytes ? bytes.toString('base64') : null, mode: now?.mode ?? was.mode });
    }
    requireValue(files.length > 0, 'The workspace already matches this patch.', 'NO_CHANGES');
    return files;
  } finally { rmSync(tree, { recursive: true, force: true }); }
}

const STATUS = { TICKET_INVALID: 401, HASH_MISMATCH: 422, LIMIT_EXCEEDED: 413, UPDATE_IN_PROGRESS: 503, INTERNAL_ERROR: 500,
  REVISION_CONFLICT: 409, PATCH_CONFLICT: 409, WORKSPACE_BUSY: 409, WORKSPACE_RECOVERING: 409 };

export class Handovers {
  /** Without a `publicUrl` the owner has not opened the upload address, and no ticket is ever issued. */
  constructor({ workspaces, directory, publicUrl, assertWritable = () => {}, clock = Date.now, onError = () => {} }) {
    Object.assign(this, { workspaces, directory, publicUrl, assertWritable, clock, onError });
    this.tickets = new Map();
    // A patch is only ever here while it is being applied; anything left is from a crash.
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }

  open({ owner, workspaceId, expectedRevision, sha256: patchSha256, bytes, idempotencyKey }) {
    requireValue(this.publicUrl, 'Handing over files is not switched on: the owner has not opened the upload address. Use workspace_apply for now.', 'HANDOVER_DISABLED');
    const wanted = { owner, workspaceId, expectedRevision, patchSha256, patchBytes: bytes, idempotencyKey };
    const receipt = this.workspaces.handoverCheck(wanted);
    if (receipt) return { state: 'delivered', receipt };
    const now = this.clock();
    for (const [key, ticket] of this.tickets) if (ticket.expiresAt <= now) this.tickets.delete(key);
    requireValue(this.tickets.size < HANDOVER.tickets, 'Too many uploads are waiting. Use one, or let them expire.', 'LIMIT_EXCEEDED');
    const ticket = randomBytes(32).toString('base64url'), expiresAt = now + HANDOVER.ticketMs;
    // Only a hash of the ticket is kept, and only in memory: a restart voids it.
    this.tickets.set(sha256(ticket), { ...wanted, expiresAt });
    return { state: 'waiting', uploadUrl: this.publicUrl, expiresAt: new Date(expiresAt).toISOString(), makePatch: MAKE,
      command: `curl -sS --fail-with-body -T handover.patch -H 'Authorization: Bearer ${ticket}' ${this.publicUrl}`,
      next: 'Run the command where the patch is. It answers with the edit receipt and new workspace revision. Sending the same file again is safe. Call this tool again with the same arguments to recover the receipt.' };
  }

  /**
   * The same request, made through host_file_write. Apps keep the tool list their
   * connection started with, so a conversation may not see workspace_handover.
   * Every one of them has this older tool, and nobody has to reconnect.
   */
  openAsUpload({ owner, transferAction, transferId, workspaceId, expectedRevision, sha256: patchSha256, totalBytes }) {
    requireValue(transferAction === 'begin' && transferId && workspaceId && expectedRevision && patchSha256 && totalBytes > 0 && totalBytes <= HANDOVER.patchBytes,
      'To hand over a patch, send transferAction=begin with transferId, workspaceId, expectedRevision, and the patch\'s sha256 and totalBytes (at most 64 MiB).', 'INVALID_ARGUMENT');
    return this.open({ owner, workspaceId, expectedRevision, sha256: patchSha256, bytes: totalBytes, idempotencyKey: transferId });
  }

  async receive(authorization, length, stream) {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization || '')?.[1];
    const ticket = token && this.tickets.get(sha256(token));
    requireValue(ticket && ticket.expiresAt > this.clock(), 'This upload ticket is unknown or has expired. Ask workspace_handover for a new one.', 'TICKET_INVALID');
    const wrong = 'What arrived is not the file that was declared. Nothing was changed.';
    requireValue(Number(length) === ticket.patchBytes, wrong, 'HASH_MISMATCH');
    const directory = mkdtempSync(join(this.directory, 'in-')), patchPath = join(directory, 'handover.patch');
    try {
      const hash = createHash('sha256');
      await pipeline(stream, new Transform({ transform(chunk, _encoding, done) { hash.update(chunk); done(null, chunk); } }),
        createWriteStream(patchPath, { mode: 0o600 }));
      requireValue(hash.digest('hex') === ticket.patchSha256, wrong, 'HASH_MISMATCH');
      this.assertWritable();
      const { expiresAt: _expiresAt, ...wanted } = ticket;
      return this.workspaces.applyPatch({ ...wanted, patchPath, directory });
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }

  /** Express handler for `PUT /handover`. The ticket is checked before any of the body is read. */
  handler() {
    return async (req, res) => {
      try { res.json({ ok: true, data: await this.receive(req.get('authorization'), req.get('content-length'), req) }); }
      catch (error) {
        const code = error instanceof WorkspaceError ? error.code : 'INTERNAL_ERROR';
        if (code === 'INTERNAL_ERROR') this.onError(error);
        if (res.headersSent || res.destroyed) return;
        res.set('Connection', 'close').status(STATUS[code] ?? 400).json({ ok: false, error: { code,
          message: code === 'INTERNAL_ERROR' ? 'The upload could not be finished. Ask workspace_handover whether it arrived.' : error.message } });
      }
    };
  }
}
