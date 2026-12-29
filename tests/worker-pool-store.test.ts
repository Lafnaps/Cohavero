import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {CheckReportV1, ValidatedChecksBundleV1} from '../src/checks-v1.ts';
import {
  buildWorkerBatchCardSummary, normalizeStartWorkersRequest, type WorkerVerifyResult,
} from '../src/worker-pool-schema.ts';
import {
  buildWakeText, buildWorkerPrompt, cardFallbackText, checksSummaryLine, deterministicUuid,
  readOnlyCheckoutCwd, redactCheckDiagnostics, rowToBatch, rowToWorker, serializePublicWorker, workerOutputRedactor,
} from '../src/worker-pool-store.ts';

const createdAt = '2026-01-02T03:04:05.000Z';
const sha = 'a'.repeat(40);
const batchRow = {
  id: 'b1', conversation_id: 'chat', project_id: 'project', intent_key: 'intent', request_hash: 'hash',
  status: 'partial', wake_on: 'all', created_at: createdAt,
};
const workerRow = {
  id: 'w1', batch_id: 'b1', conversation_id: 'chat', project_id: 'project', label: 'Build',
  workspace_mode: 'worktree', base_workdir: 'repo', status: 'completed', created_at: createdAt,
  request_json: JSON.stringify({goal: 'Build the project'}),
};
const verification: WorkerVerifyResult = {
  command: 'node --test', exitCode: 0, exitSignal: null, timedOut: false, aborted: false,
  durationMs: 42, stdout: 'done', stderr: '',
};

function report(fields: Partial<CheckReportV1> = {}): ValidatedChecksBundleV1 {
  return {
    version: 1, revisionVerified: true, revisionMismatches: [], schemaError: null, hasFailure: false,
    checks: [{
      schemaVersion: 1, checkId: 'lint', baseSha: null, headSha: sha, status: 'pass', durationMs: 10,
      metrics: [{name: 'duration', value: 10, unit: 'ms'}], summary: 'Clean', ...fields,
    }],
  };
}

test('deterministicUuid preserves wake identity and the UUID v4 version and variant bits', () => {
  const id = deterministicUuid('batch-1:worker-1');
  assert.equal(id, 'f3bedeef-e4ad-4339-87dc-82a57a8b4876');
  assert.equal(deterministicUuid('batch-1:worker-1'), id);
  assert.notEqual(deterministicUuid('batch-1:worker-2'), id);
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('rowToBatch restores identifiers, counts, wake state and notified worker IDs', () => {
  assert.deepEqual(rowToBatch({
    ...batchRow, task_id: 'task', owner_input_id: 'input', stop_revision: 'rev', card_message_id: 'card',
    wake_on: 'each', wake_state: 'pending', notified_worker_ids_json: '["w1",2]',
    total_count: '3', completed_count: 1, failed_count: '1', finished_at: createdAt,
  }), {
    id: 'b1', conversationId: 'chat', projectId: 'project', taskId: 'task', ownerInputId: 'input',
    intentKey: 'intent', requestHash: 'hash', wakeOn: 'each', status: 'partial', stopRevision: 'rev',
    cardMessageId: 'card', wakeState: 'pending', notifiedWorkerIds: ['w1', '2'],
    totalCount: 3, completedCount: 1, failedCount: 1, createdAt, finishedAt: createdAt,
  });
});

test('rowToBatch defaults unknown wake modes and ignores malformed or non-array notifications', () => {
  for (const raw of ['{', '{}', null]) {
    const batch = rowToBatch({...batchRow, notified_worker_ids_json: raw, wake_on: 'other'});
    assert.deepEqual(batch.notifiedWorkerIds, []);
    assert.equal(batch.wakeOn, 'all');
    assert.equal(batch.wakeState, 'none');
    assert.equal(batch.totalCount, 0);
    assert.equal(batch.stopRevision, null);
    assert.equal(batch.finishedAt, null);
  }
});

test('rowToWorker restores JSON columns and takes the role from resolved configuration', () => {
  const config = {
    role: 'audit', engine: 'codex', profile: 'primary', model: 'base', effort: 'low', wslDistro: null,
    linkIgnoredDirs: [], checkWhitespace: true, timeoutSeconds: 900, idleTimeoutSeconds: 600,
    toolIdleTimeoutSeconds: 600, envKeys: [], sources: {role: 'batch'},
  };
  const request = {goal: 'Inspect the project', role: 'code'};
  const revision = {requestedRef: 'main', resolvedSha: sha, actualSha: sha, verified: true};
  const whitespace = {ok: true, durationMs: 14, output: ''};
  const worker = rowToWorker({
    ...workerRow, workspace_mode: 'read_only', task_id: 'task', engine: 'codex', profile: 'primary',
    model: 'base', effort: 'low', worktree_path: 'checkout', branch_name: 'topic', base_ref: 'main',
    commit_sha: sha, allowed_paths_json: '["src/*"]', changed_files_json: '["src/a.ts",2]',
    scope_violations_json: '["other"]', diff_stat: '1 file', verify_command: verification.command,
    verify_result_json: JSON.stringify(verification), checks_report_json: JSON.stringify(report()),
    resolved_config_json: JSON.stringify(config), revision_json: JSON.stringify(revision),
    whitespace_check_json: JSON.stringify(whitespace), request_json: JSON.stringify(request),
    summary: 'Done', learned_pitfalls_json: '["Use LF"]', transcript_attachment_id: 'attachment',
    started_at: createdAt, finished_at: createdAt,
  });
  assert.deepEqual(worker, {
    id: 'w1', batchId: 'b1', conversationId: 'chat', projectId: 'project', taskId: 'task', label: 'Build',
    workspaceMode: 'read_only', baseWorkdir: 'repo', worktreePath: 'checkout', branchName: 'topic',
    baseRef: 'main', commitSha: sha, engine: 'codex', profile: 'primary', model: 'base', effort: 'low',
    status: 'completed', allowedPaths: ['src/*'], changedFiles: ['src/a.ts', '2'], scopeViolations: ['other'],
    diffStat: '1 file', verifyCommand: verification.command, verifyResult: verification, checksReport: report(),
    role: 'audit', resolvedConfig: config, revision, whitespaceCheck: whitespace, summary: 'Done',
    learnedPitfalls: ['Use LF'], errorMessage: null, transcriptAttachmentId: 'attachment', request,
    createdAt, startedAt: createdAt, finishedAt: createdAt,
  });
});

test('rowToWorker keeps the per-column fallbacks for missing or damaged JSON', () => {
  const worker = rowToWorker({
    ...workerRow, workspace_mode: 'unknown', allowed_paths_json: '[', changed_files_json: '{}',
    scope_violations_json: 'null', verify_result_json: '{', checks_report_json: '{',
    resolved_config_json: '{', revision_json: '{', whitespace_check_json: '{', request_json: '{',
  });
  assert.equal(worker.workspaceMode, 'worktree');
  assert.deepEqual(worker.allowedPaths, []);
  assert.deepEqual(worker.changedFiles, []);
  assert.deepEqual(worker.scopeViolations, []);
  assert.deepEqual(worker.learnedPitfalls, []);
  assert.deepEqual(worker.request, {goal: ''});
  assert.equal(worker.role, null);
  assert.equal(worker.resolvedConfig, null);
  assert.equal(worker.verifyResult, null);
  assert.equal(worker.checksReport, null);
  assert.equal(worker.revision, null);
  assert.equal(worker.whitespaceCheck, null);
  assert.equal(rowToWorker({...workerRow, request_json: '{"goal":"Review","role":"audit"}'}).role, null);
  // This column has always been parsed strictly, unlike the optional reports.
  assert.throws(() => rowToWorker({...workerRow, learned_pitfalls_json: '['}), SyntaxError);
});

test('readOnlyCheckoutCwd accepts real directories and reports only the revision on failure', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'worker-cwd-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 3}));
  const app = path.join(root, 'packages', 'app');
  fs.mkdirSync(app, {recursive: true});
  fs.writeFileSync(path.join(root, 'file'), '');
  assert.equal(readOnlyCheckoutCwd(root, '', sha), root);
  assert.equal(readOnlyCheckoutCwd(root, 'packages/app', sha), app);

  const error = {message: 'Requested read-only working directory does not exist at revision ' + sha + '.'};
  assert.throws(() => readOnlyCheckoutCwd(null, '', sha), error);
  for (const subdir of ['..', 'missing', 'file']) {
    assert.throws(() => readOnlyCheckoutCwd(root, subdir, sha), error);
  }
  // Even an in-tree target must be rejected when an ancestor redirects to it.
  fs.symlinkSync(path.join(root, 'packages'), path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => readOnlyCheckoutCwd(root, 'link/app', sha), error);
});

test('workerOutputRedactor matches literal values longest first, globally, ignoring empty values', () => {
  const literal = 'a.b+[](){}^$|*?\\';
  const redact = workerOutputRedactor({SHORT: 'blue', LONG: 'bluebird', DUP: 'blue', META: literal, EMPTY: ''});
  assert.equal(redact('bluebird blue ' + literal + ' bluebird'), '[REDACTED] [REDACTED] [REDACTED] [REDACTED]');
  assert.equal(redact('axb'), 'axb');
  assert.equal(workerOutputRedactor({})('untouched'), 'untouched');
  assert.equal(workerOutputRedactor({EMPTY: ''})('untouched'), 'untouched');
});

test('redactCheckDiagnostics scrubs prose in place without rewriting revisions or verdicts', () => {
  const bundle = report({summary: 'Output from blue'});
  const redact = workerOutputRedactor({COLOR: 'blue', PREFIX: 'aaaa', VERDICT: 'pass'});
  assert.equal(redactCheckDiagnostics(bundle, redact), bundle);
  assert.deepEqual(bundle, report({summary: 'Output from [REDACTED]'}));
  const invalid = {...report(), checks: [], schemaError: 'Invalid blue report', hasFailure: true, revisionVerified: false};
  assert.equal(redactCheckDiagnostics(invalid, redact).schemaError, 'Invalid [REDACTED] report');
  invalid.schemaError = 'Cannot open /tmp/report.json';
  assert.equal(redactCheckDiagnostics(invalid, redact).schemaError, 'Cannot read report file');
});

const exposedFields: Record<string, Partial<CheckReportV1>> = {
  checkId: {checkId: 'lint-blue'},
  'metric name': {metrics: [{name: 'blue-count', value: 1}]},
  'metric unit': {metrics: [{name: 'count', value: 1, unit: 'blue'}]},
  'artifact label': {artifactRefs: [{label: 'blue output', path: 'out/log.txt'}]},
  'artifact path': {artifactRefs: [{label: 'output', path: 'out/blue.txt'}]},
};
for (const [field, exposed] of Object.entries(exposedFields)) {
  test('redactCheckDiagnostics rejects the entire bundle for an exposed ' + field, () => {
    const bundle = report();
    bundle.checks.push(...report({checkId: 'second', ...exposed}).checks);
    bundle.revisionMismatches = ['second'];
    assert.deepEqual(redactCheckDiagnostics(bundle, workerOutputRedactor({COLOR: 'blue'})), {
      version: 1, checks: [], revisionVerified: false, revisionMismatches: [],
      schemaError: 'Report exposed protected environment value', hasFailure: true,
    });
  });
}

test('buildWorkerPrompt lists read-only dependencies, instructions, scope and verification for worktrees', () => {
  const [item] = normalizeStartWorkersRequest({key: 'build', workers: [{
    label: 'Build', goal: 'Build the project', prompt: 'Keep it small.',
    linkIgnoredDirs: ['node_modules', 'vendor'], allowedPaths: ['src/a.ts', 'tests/a.test.ts'],
    verifyCommand: 'node --test',
  }]}).workers;
  const text = buildWorkerPrompt(item, 'worktree');
  assert.deepEqual(text.split('\nRules:\n')[0].split('\n'), [
    'You are an ephemeral Cohavero development worker (label: Build).',
    'Mode: isolated git worktree (workspace-write).',
    '',
    'Goal:',
    'Build the project',
    'Linked dependencies are read-only: node_modules, vendor. Do not install packages, change their contents or replace these links.',
    '',
    'Additional instructions:',
    'Keep it small.',
    '',
    'Strict allowedPaths policy (server-enforced fail-closed after completion):',
    'You may ONLY create, edit, or delete files matching these repository-relative patterns:',
    '- src/a.ts',
    '- tests/a.test.ts',
    'Any change outside allowedPaths will reject the entire worker result.',
    '',
    'Post-run verification command (will be executed automatically by the server): node --test',
    '',
  ]);
  assert.match(text, /Rules:\n- Work strictly inside/);
});

test('buildWorkerPrompt adds WSL guidance to a read-only request and omits unset sections', () => {
  const [item] = normalizeStartWorkersRequest({key: 'inspect', workers: [{
    goal: 'Inspect the project', workspace: 'read_only', wslDistro: 'Ubuntu',
  }]}).workers;
  const text = buildWorkerPrompt(item, 'read_only');
  assert.match(text, /Mode: read-only analysis\.\n\nGoal:\nInspect the project\n/);
  assert.match(text, /Run Linux commands in WSL\. Put temporary build products in \$TMPDIR\.\n\nRules:/);
  assert.doesNotMatch(text, /Linked dependencies|Additional instructions|allowedPaths|Post-run verification/);
});

test('serializePublicWorker limits each output stream to its first 4000 characters and excludes private fields', () => {
  const stdout = 'out:' + 'a'.repeat(3996);
  const stderr = 'err:' + 'b'.repeat(3996);
  const worker = rowToWorker(workerRow);
  worker.verifyResult = {...verification, stdout: stdout + 'tail', stderr: stderr + 'tail'};
  const result = serializePublicWorker(worker);
  assert.deepEqual(result.verifyResult, {
    command: 'node --test', exitCode: 0, timedOut: false, aborted: false, durationMs: 42, stdout, stderr,
  });
  assert.equal(worker.verifyResult.stdout, stdout + 'tail');
  for (const field of ['request', 'baseWorkdir', 'worktreePath', 'learnedPitfalls']) {
    assert.equal(Object.hasOwn(result, field), false, field);
  }
  const withPitfalls = serializePublicWorker({...worker, verifyResult: null, learnedPitfalls: ['Keep LF']});
  assert.deepEqual(withPitfalls.learnedPitfalls, ['Keep LF']);
  assert.equal(withPitfalls.verifyResult, null);
});

test('checksSummaryLine counts errors as failures, inconclusive as skipped, and prioritizes schema errors', () => {
  const bundle = report();
  for (const status of ['warn', 'fail', 'error', 'skipped', 'inconclusive'] as const) {
    bundle.checks.push({...bundle.checks[0], checkId: status, status});
  }
  bundle.hasFailure = true;
  assert.equal(checksSummaryLine(bundle), 'checks: 1 passed, 1 warned, 2 failed, 2 skipped (revisionVerified=true)');
  bundle.schemaError = 'Malformed report';
  assert.equal(checksSummaryLine(bundle), 'checks: schema error: Malformed report');
});

function splitWake(text: string) {
  const [prose, json] = text.split('\n\nStructured JSON:\n```json\n');
  assert.ok(json?.endsWith('\n```'));
  return {prose, data: JSON.parse(json.slice(0, -4)) as unknown};
}

test('cardFallbackText and batch wakes use live counts and include all public workers in order', () => {
  const batch = rowToBatch(batchRow);
  const workers = [
    rowToWorker(workerRow),
    rowToWorker({...workerRow, id: 'w2', label: 'Test', status: 'verify_failed', error_message: 'Failed'}),
    rowToWorker({...workerRow, id: 'w3', label: 'Review', status: 'cancelled'}),
  ];
  assert.equal(cardFallbackText(buildWorkerBatchCardSummary(batch, workers)),
    'Worker batch (1/3 completed, status=partial)');
  const {prose, data} = splitWake(buildWakeText(batch, workers));
  assert.equal(prose, [
    'Worker batch b1 finished (1/3 completed, 1 failed, 1 cancelled, status=partial).',
    '',
    '- [completed] Build (workerId=w1)',
    '- [verify_failed] Test (workerId=w2)',
    '  error: Failed',
    '- [cancelled] Review (workerId=w3)',
  ].join('\n'));
  assert.deepEqual(data, {
    batchId: 'b1', status: 'partial', wakeOn: 'all',
    counts: {total: 3, completed: 1, running: 0, queued: 0, failed: 1, cancelled: 1},
    workers: workers.map(serializePublicWorker),
  });
});

test('wake prose bounds long diagnostics while the structured result retains the public details', () => {
  const worker = rowToWorker({...workerRow, status: 'verify_failed', branch_name: 'topic', commit_sha: sha});
  worker.role = 'code';
  worker.revision = {requestedRef: 'main', resolvedSha: sha, actualSha: sha, verified: true};
  worker.whitespaceCheck = {ok: false, durationMs: 16, output: 'Trailing space'};
  worker.verifyResult = {...verification, timedOut: true, exitCode: null};
  worker.changedFiles = Array.from({length: 21}, (_, i) => 'file-' + i);
  worker.scopeViolations = ['outside.ts'];
  worker.diffStat = 'one\n  two';
  worker.learnedPitfalls = ['first', 'second', 'third', 'fourth'];
  worker.summary = 's'.repeat(600) + ' more';
  worker.transcriptAttachmentId = 'attachment';
  const {prose, data} = splitWake(buildWakeText(rowToBatch({...batchRow, status: 'failed'}), [worker]));
  assert.ok(prose.includes('  role: code\n  revision: main -> ' + sha + ' (verified=true)'));
  assert.ok(prose.includes('  host whitespace: failed (16ms)\n  branch: topic (' + sha.slice(0, 12) + ')'));
  assert.ok(prose.includes('  changedFiles (21): ' + worker.changedFiles.slice(0, 20).join(', ') + '\n'));
  assert.ok(prose.includes('  scopeViolations: outside.ts\n  verify: exitCode=null (timeout) (42ms)'));
  assert.ok(prose.includes('  diffStat: one two\n  pitfall: first\n  pitfall: second\n  pitfall: third\n'));
  assert.ok(prose.endsWith('  summary: ' + 's'.repeat(600) + '\n  transcriptAttachmentId: attachment'));
  assert.doesNotMatch(prose, /fourth|file-20/);
  assert.deepEqual(data, {
    batchId: 'b1', status: 'failed', wakeOn: 'all',
    counts: {total: 1, completed: 0, running: 0, queued: 0, failed: 1, cancelled: 0},
    workers: [serializePublicWorker(worker)],
  });
});

test('single-worker wakes keep batch counts but redact prose and JSON for the selected worker only', () => {
  const batch = rowToBatch({...batchRow, wake_on: 'each', status: 'running'});
  const marker = 'x'.repeat(20);
  const sensitive = 'Bearer ' + marker;
  const safe = 'Bearer [REDACTED]';
  const worker = rowToWorker({
    ...workerRow, engine: 'codex', profile: 'primary', model: 'base',
    summary: sensitive, learned_pitfalls_json: JSON.stringify([sensitive]),
    verify_result_json: JSON.stringify({...verification, stdout: sensitive}),
    checks_report_json: JSON.stringify(report()),
  });
  const other = rowToWorker({...workerRow, id: 'w2', label: 'Other', status: 'running'});
  const text = buildWakeText(batch, [worker, other], worker);
  assert.ok(!text.includes(marker));
  assert.doesNotMatch(text, /Other|w2/);
  const {prose, data} = splitWake(text);
  assert.equal(prose, [
    'Worker "Build" finished in batch b1 (1/2 completed, batch status=running).',
    '',
    '- [completed] Build (workerId=w1, codex/primary/base)',
    '  verify: exitCode=0 (42ms)',
    '  checks: 1 passed, 0 warned, 0 failed, 0 skipped (revisionVerified=true)',
    '  pitfall: ' + safe,
    '  summary: ' + safe,
  ].join('\n'));
  assert.deepEqual(data, {
    batchId: 'b1', status: 'running', wakeOn: 'each',
    counts: {total: 2, completed: 1, running: 1, queued: 0, failed: 0, cancelled: 0},
    workers: [serializePublicWorker({
      ...worker, summary: safe, learnedPitfalls: [safe], verifyResult: {...verification, stdout: safe},
    })],
  });
});
