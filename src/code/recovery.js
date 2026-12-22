// Read-only projections. Never fetch a remote receipt, resume a transfer or
// deserialize job commands just because someone opened the recovery view.
const LIMIT = 5;
const live = "('queued','starting','running','canceling')";

function bounded(rows) {
  return { items: rows.slice(0, LIMIT), hasMore: rows.length > LIMIT };
}

export function recoveryView({ db, owner, workspaceId, gitEnabled, uploadsDb, storage }) {
  const scope = workspaceId ? ' AND r.workspace_id=?' : '';
  const args = workspaceId ? [owner, workspaceId] : [owner];
  const select = (fields, table, where) => db.prepare(
    'SELECT ' + fields + ' FROM ' + table + ' r WHERE r.owner=?' + scope +
    ' AND (' + where + ') ORDER BY r.updated_at DESC,r.row_id DESC LIMIT ?'
  ).all(...args, LIMIT + 1);
  const jobFields = `r.id AS jobId,r.status,r.updated_at AS updatedAt,r.exit_code AS exitCode,
    r.termination_reason AS reason,r.cancel_requested AS cancelRequested,
    CASE WHEN r.workspace_id LIKE 'host:%' THEN NULL ELSE r.workspace_id END AS workspaceId,
    CASE WHEN r.workspace_id LIKE 'host:%' THEN substr(r.workspace_id,6) END AS hostScope`;
  const workFields = `r.id AS operationId,r.workspace_id AS workspaceId,r.updated_at AS updatedAt,
    r.status,r.kind,r.last_error IS NOT NULL AS hasError`;
  const gitFields = `r.id AS operationId,r.project_id AS projectId,r.workspace_id AS workspaceId,
    r.updated_at AS updatedAt,r.kind,json_extract(r.receipt_json,'$.status') AS status`;
  const activeJobs = select(jobFields, 'code_jobs', 'r.status IN ' + live);
  const unfinished = select(workFields, 'operations', "r.status='prepared'");
  const pendingGit = gitEnabled ? select(gitFields, 'code_git_requests',
    "r.integrated=0 AND json_extract(r.receipt_json,'$.status') IN ('queued','running','uncertain')") : [];
  const recent = [
    ...select(jobFields, 'code_jobs', 'r.status NOT IN ' + live).map(row => ({ source: 'job', ...row })),
    ...select(workFields, 'operations', "r.status='completed'").map(row => ({ source: 'workspace', ...row })),
    ...(gitEnabled ? select(gitFields, 'code_git_requests',
      "r.integrated=1 OR json_extract(r.receipt_json,'$.status')='failed'").map(row => ({ source: 'git', ...row })) : []),
  ].sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
  // A later successful check can mask an interrupted command in the timeline.
  // Show a separate bounded review list. These are history, not active locks.
  const review = select(jobFields, 'code_jobs',
    "r.status IN ('interrupted','timed_out','failed','cancelled')");
  const transfers = !workspaceId && uploadsDb ? bounded(uploadsDb.prepare(`
    SELECT id AS transferId,json_extract(record,'$.state') AS state,
      json_extract(record,'$.updatedAt') AS updatedAt,json_extract(record,'$.offset') AS nextOffset
    FROM host_uploads WHERE owner=? AND json_extract(record,'$.state') NOT IN ('completed','aborted')
    ORDER BY updatedAt DESC,id LIMIT ?`).all(owner, LIMIT + 1)) : null;
  return {
    scope: workspaceId ? { workspaceId } : 'owner',
    coverage: 'Local receipts only. Refresh status before retrying. Independent releases, external effects and user approvals are outside this view.',
    activeJobs: bounded(activeJobs), preparedMutations: bounded(unfinished),
    pendingGit: gitEnabled ? bounded(pendingGit) : null,
    stagedUploads: transfers, recent: bounded(recent), jobsToReview: bounded(review),
    ...(storage && !workspaceId ? { storage } : {}),
    next: {
      jobs: 'job_status by jobId. Failed or interrupted commands may have partial effects. Check before repeating.',
      workspace: 'operation_read by operationId. Prepared edits may be partially applied.',
      ...(gitEnabled ? { git: 'git_operation_status by operationId. Local status can lag the broker.' } : {}),
      ...(transfers?.items.length ? { uploads: 'Inspect transferAction=status with the original transferId before resuming or cleaning up. Reconcile finalization first.' } : {}),
    },
  };
}
