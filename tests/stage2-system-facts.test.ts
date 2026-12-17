import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {
  conversationHoldFingerprint,
  eventFactFingerprint,
  installSystemFactsSchema,
  isApplicationOrEffectUnknownHold,
  isGenericRestartChatError,
  messageFactFingerprint,
  readSystemFact,
  recordSystemFact,
  resolveDisplayMessageOriginCode,
  resolveEventKindCode,
  resolveMessageOriginCode,
  resolveWorkReasonCode,
  SYSTEM_SENDER_ACCEPTANCE,
  SYSTEM_SENDER_CONTINUATION,
  SYSTEM_SENDER_TASK,
  workReasonFingerprint,
} from '../src/system-facts.ts';
import {chatProgressVersion, historyRevision, systemFactsRevision} from '../src/history-revision.ts';
import {progressEvents} from '../src/progress-events.ts';
import {chatProgress} from '../src/chat-progress.ts';
import {isColleagueWake, isOwnerContinuation} from '../src/manager-reconcile.ts';
import {safeAutoReconcileSettledChats} from '../src/safe-reconcile.ts';
import {evaluateOwnerReconcileConfirm} from '../src/owner-reconcile-confirm.ts';
import {verifyLegacyWakeFreshness} from '../src/sidecar-audit-stop-guard.ts';
import {entities} from '../src/catalog.ts';
import {exportBackup} from '../src/backup.ts';
import {createSessionProjector} from '../src/manager-session-projection.ts';
import {semanticCapabilities} from '../src/current-session.ts';
import {handleConversationReadRoute} from '../src/manager-conversation-read-routes.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import {messagePresentation} from '../ui/message-author.ts';
import {enCore} from '../ui/i18n/locales/en/core.ts';

function makeTempDir(prefix: string): string {
  const base = process.env.AW_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(base, {recursive: true});
  return fs.mkdtempSync(path.join(base, prefix));
}

test('Stage 2 A-prime: system_fact_classifications schema is read-first, advances revision triggers, and rejects fingerprint drift', () => {
  const root = makeTempDir('stage2-sf-');
  const dbPath = path.join(root, 'workspace.sqlite');
  const store = new Store(dbPath);
  try {
    const rev0 = systemFactsRevision(store.db, 'chat-1');
    assert.equal(rev0.global, 0);
    assert.equal(rev0.chat, 0);
    const prog0 = chatProgressVersion(store.db, 'chat-1');
    assert.equal(prog0.facts, 0);

    // Calling installSystemFactsSchema again performs zero revision/WAL drift
    installSystemFactsSchema(store.db);
    assert.equal(systemFactsRevision(store.db, 'chat-1').global, 0);

    const msg = {
      id: 'children-' + 'a'.repeat(40),
      conversationId: 'chat-1',
      role: 'system' as const,
      sender: 'LegacySyntheticLabel',
      purpose: undefined,
      taskId: 'task-1',
      workId: undefined,
    };
    const fp = messageFactFingerprint(msg);
    recordSystemFact(store.db, {
      scope: 'operational',
      objectType: 'message',
      objectId: msg.id,
      versionOrSeq: '0',
      conversationId: 'chat-1',
      factKind: 'message_origin',
      code: 'owner_continuation',
      verifiedRefs: {hasTaskId: true},
      ruleVersion: 1,
      basis: 'test_import_v1',
      sourceFingerprint: fp,
    });

    const rev1 = systemFactsRevision(store.db, 'chat-1');
    assert.equal(rev1.global, 1);
    assert.equal(rev1.chat, 1);
    assert.ok(chatProgressVersion(store.db, 'chat-1').facts > prog0.facts);
    assert.ok(historyRevision(store.db, 'chat-1').some((r: any) => r.scope === 'system_facts:chat-1' && r.revision === 1));

    // Idempotent repeat write does not bump revision
    recordSystemFact(store.db, {
      scope: 'operational',
      objectType: 'message',
      objectId: msg.id,
      versionOrSeq: '0',
      conversationId: 'chat-1',
      factKind: 'message_origin',
      code: 'owner_continuation',
      verifiedRefs: {hasTaskId: true},
      ruleVersion: 1,
      basis: 'test_import_v1',
      sourceFingerprint: fp,
    });
    assert.equal(systemFactsRevision(store.db, 'chat-1').global, 1);

    // Exact fingerprint match succeeds; mutated source fails closed
    assert.equal(resolveMessageOriginCode(msg, store.db), 'owner_continuation');
    assert.equal(isOwnerContinuation(msg as any, store.db), true);
    assert.equal(isColleagueWake(msg as any, store.db), true);

    assert.equal(resolveMessageOriginCode({...msg, sender: 'MutatedSender'}, store.db), null);
    assert.equal(isOwnerContinuation({...msg, sender: 'MutatedSender'} as any, store.db), false);

    // acceptance_continuation is explicitly excluded from isOwnerContinuation (P0-2)
    const accMsg = {
      id: 'msg-accept-1',
      conversationId: 'chat-1',
      role: 'system' as const,
      sender: SYSTEM_SENDER_ACCEPTANCE,
      taskId: 'task-1',
    };
    assert.equal(resolveMessageOriginCode(accMsg, store.db), 'acceptance_continuation');
    assert.equal(isOwnerContinuation(accMsg as any, store.db), false);

    // Native English system senders resolve without needing table rows
    assert.equal(
      resolveMessageOriginCode({id: 'm-en-1', role: 'system', sender: SYSTEM_SENDER_CONTINUATION, taskId: 't1'}),
      'owner_continuation',
    );
    assert.equal(
      resolveMessageOriginCode({id: 'm-en-2', role: 'system', sender: SYSTEM_SENDER_TASK, taskId: 't1'}),
      'task_continuation',
    );
  } finally {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('Stage 2 A-prime: operational holds, Stop guard, reconcile confirm, work reason, and progress RUN episodes work via classified facts with zero full scan', () => {
  const root = makeTempDir('stage2-ops-');
  const dbPath = path.join(root, 'workspace.sqlite');
  const store = new Store(dbPath);
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);
  try {
    const conv = store.create({
      project: 'Demo',
      entity: 'Worker',
      title: 'Worker',
      engine: 'codex',
      profile: '.codex',
      cwd: root,
    });

    // 1. Conversation hold (effect unknown) blocks safeAutoReconcileSettledChats even on synthetic legacy text
    const syntheticLegacyHold = 'Synthetic legacy unknown effect string';
    store.update(conv.id, {status: 'reconciling', error: syntheticLegacyHold});
    recordSystemFact(store.db, {
      scope: 'operational',
      objectType: 'conversation',
      objectId: conv.id,
      versionOrSeq: '0',
      conversationId: conv.id,
      factKind: 'conversation_hold',
      code: 'application_or_effect_state_unknown',
      ruleVersion: 1,
      basis: 'test_import_v1',
      sourceFingerprint: conversationHoldFingerprint({id: conv.id, error: syntheticLegacyHold}),
    });
    assert.equal(isApplicationOrEffectUnknownHold(store.get(conv.id), store.db), true);
    const settledBlocked = safeAutoReconcileSettledChats(store, mail, ownerTasks, () => false);
    assert.deepEqual(settledBlocked, [], 'Classified unknown effect hold must block auto-reconcile');

    // Changing c.error invalidates old fingerprint automatically (no stale hold)
    const syntheticRestart = 'Synthetic legacy restart string';
    store.update(conv.id, {error: syntheticRestart});
    assert.equal(isApplicationOrEffectUnknownHold(store.get(conv.id), store.db), false);
    recordSystemFact(store.db, {
      scope: 'operational',
      objectType: 'conversation',
      objectId: conv.id,
      versionOrSeq: '0',
      conversationId: conv.id,
      factKind: 'conversation_hold',
      code: 'generic_restart_error',
      ruleVersion: 1,
      basis: 'test_import_v1',
      sourceFingerprint: conversationHoldFingerprint({id: conv.id, error: syntheticRestart}),
    });
    assert.equal(isGenericRestartChatError(store.get(conv.id), store.db), true);

    // 2. Classified legacy recovery stop event enables evaluateOwnerReconcileConfirm
    const {message: stuckInput} = store.enqueue(conv.id, 'stuck-input-1', 'Run task', []);
    store.patchMessage(stuckInput.id, {status: 'sending'});
    store.update(conv.id, {status: 'reconciling', nativeId: 'nat-1'});
    const recSeq = store.event(conv.id, 'recovery', 'Synthetic legacy retry stopped title', {
      reason: 'turn interrupted',
      messageIds: [stuckInput.id],
    });
    const recRow = store.db.prepare('SELECT seq, conversation_id, type, title, body FROM events WHERE seq=?').get(recSeq) as any;
    recordSystemFact(store.db, {
      scope: 'operational',
      objectType: 'event',
      objectId: String(recRow.seq),
      versionOrSeq: String(recRow.seq),
      conversationId: conv.id,
      factKind: 'event_kind',
      code: 'recovery_auto_retry_stopped',
      ruleVersion: 1,
      basis: 'test_import_v1',
      sourceFingerprint: eventFactFingerprint(recRow),
    });
    assert.equal(resolveEventKindCode(recRow, store.db), 'recovery_auto_retry_stopped');
    const evalRes = evaluateOwnerReconcileConfirm({
      store,
      conversation: store.get(conv.id),
      externalActive: false,
      shuttingDown: false,
      busy: false,
      hasLiveRequest: false,
      stopped: false,
      blockingIncomingWorks: [],
    });
    assert.equal(evalRes.allowed, true);
    assert.equal(evalRes.reconcileAttempted, true);
    assert.equal(evalRes.detail, 'turn interrupted');

    // 3. Classified legacy owner_pause event blocks sidecar audit wake after audit started
    const pauseSeq = store.event(conv.id, 'status', 'Synthetic legacy pause title', {});
    const pauseRow = store.db.prepare('SELECT seq, conversation_id, type, title, body FROM events WHERE seq=?').get(pauseSeq) as any;
    recordSystemFact(store.db, {
      scope: 'operational',
      objectType: 'event',
      objectId: String(pauseRow.seq),
      versionOrSeq: String(pauseRow.seq),
      conversationId: conv.id,
      factKind: 'event_kind',
      code: 'owner_pause_legacy',
      ruleVersion: 1,
      basis: 'test_import_v1',
      sourceFingerprint: eventFactFingerprint(pauseRow),
    });
    const stopGuardRes = verifyLegacyWakeFreshness(
      store,
      store.get(conv.id),
      undefined,
      {startedAt: '2020-01-01T00:00:00.000Z', projectId: 'Demo'},
      'rev-1',
    );
    assert.equal(stopGuardRes.ok, false);
    if (!stopGuardRes.ok) assert.equal(stopGuardRes.reason, 'legacy_lane_stop_event_after_audit');

    // 4. Classified legacy RUN conflict events collapse into a single episode without Russian LIKE
    const groupKey = createHash('sha256').update('run-group-synth').digest('hex');
    for (let i = 0; i < 3; i++) {
      const evSeq = store.event(conv.id, 'error', 'Synthetic legacy RUN title', {message: 'Synthetic RUN active'});
      const evRow = store.db.prepare('SELECT seq, conversation_id, type, title, body FROM events WHERE seq=?').get(evSeq) as any;
      recordSystemFact(store.db, {
        scope: 'operational',
        objectType: 'event',
        objectId: String(evRow.seq),
        versionOrSeq: String(evRow.seq),
        conversationId: conv.id,
        factKind: 'event_kind',
        code: 'run_conflict_legacy',
        verifiedRefs: {groupKey},
        ruleVersion: 1,
        basis: 'test_import_v1',
        sourceFingerprint: eventFactFingerprint(evRow),
      });
    }
    const episodes = progressEvents(store.db, conv.id);
    const runEp = episodes.find((e) => e.title === 'Synthetic legacy RUN title');
    assert.ok(runEp);
    assert.equal(runEp.repeats, 3);
    assert.equal(runEp.runConflict, 1);

    // Verify EXPLAIN QUERY PLAN uses PRIMARY KEY on system_fact_classifications (no table scan)
    const planRows = store.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT events.seq, sfc.code FROM events
         LEFT JOIN system_fact_classifications sfc
           ON sfc.scope='operational' AND sfc.object_type='event'
          AND sfc.object_id=CAST(events.seq AS TEXT) AND sfc.version_or_seq=CAST(events.seq AS TEXT)
          AND sfc.fact_kind='event_kind' AND sfc.code='run_conflict_legacy'
         WHERE events.conversation_id=? ORDER BY events.seq DESC`,
      )
      .all(conv.id) as Array<{detail: string}>;
    assert.equal(
      planRows.some((r) => /SCAN\s+sfc\b/i.test(r.detail)),
      false,
      `Unexpected full table scan on sfc: ${JSON.stringify(planRows)}`,
    );

    // 5. Classified work_reason resolves cleanly and fails closed on reason mutation
    const sampleWork = {id: 'work-synth-1', origin: 'mail', kind: 'task', reason: 'Synthetic legacy resume reason'};
    recordSystemFact(store.db, {
      scope: 'operational',
      objectType: 'work',
      objectId: sampleWork.id,
      versionOrSeq: '0',
      conversationId: conv.id,
      factKind: 'work_reason',
      code: 'owner_resume_authorized',
      ruleVersion: 1,
      basis: 'test_import_v1',
      sourceFingerprint: workReasonFingerprint(sampleWork),
    });
    assert.equal(resolveWorkReasonCode(sampleWork, store.db), 'owner_resume_authorized');
    assert.equal(resolveWorkReasonCode({...sampleWork, reason: 'Changed'}, store.db), null);
    assert.ok(readSystemFact(store.db, {objectType: 'work', objectId: sampleWork.id, factKind: 'work_reason'}));
  } finally {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('Stage 2: catalog.ts reads structured frontmatter description, English headings, and generic bold headings without Cyrillic rules', () => {
  const root = makeTempDir('stage2-catalog-');
  const projects = path.join(root, 'vault');
  const projA = path.join(projects, 'Alpha');
  fs.mkdirSync(path.join(projA, '.cohavero'), {recursive: true});
  fs.mkdirSync(path.join(projA, 'Entities'), {recursive: true});
  fs.writeFileSync(
    path.join(projA, '.cohavero', 'project.json'),
    JSON.stringify({schemaVersion: 1, projectId: '11111111-1111-4111-8111-111111111111', name: 'Alpha', description: 'Alpha', revision: 1}),
    'utf8',
  );
  fs.writeFileSync(
    path.join(projA, 'Entities', 'One.md'),
    `---\nentity: One\ndescription: Frontmatter summary\nworkdir: ${root}\n---\n**Mandate.** Body line\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(projA, 'Entities', 'Two.md'),
    `---\nentity: Two\nworkdir: ${root}\n---\n**Mandate.** English mandate text\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(projA, 'Entities', 'Three.md'),
    `---\nentity: Three\nworkdir: ${root}\n---\n**Scope.** Custom bold heading text\n`,
    'utf8',
  );
  try {
    const list = entities({projects} as any);
    const byName = Object.fromEntries(list.map((e) => [e.entity, e.description]));
    assert.equal(byName.One, 'Frontmatter summary');
    assert.equal(byName.Two, 'English mandate text');
    assert.equal(byName.Three, 'Custom bold heading text');
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('Stage 2: backup export succeeds cleanly with populated system_fact_classifications table', async () => {
  const root = makeTempDir('stage2-backup-');
  for (const d of ['data', 'state', 'work', 'cache', 'logs', 'vault', 'home']) {
    fs.mkdirSync(path.join(root, d), {recursive: true});
  }
  const dbPath = path.join(root, 'data', 'workspace.sqlite');
  const store = new Store(dbPath);
  try {
    const conv = store.create({
      project: 'Demo',
      entity: 'Worker',
      title: 'Worker',
      engine: 'codex',
      profile: '.codex',
      cwd: root,
    });
    recordSystemFact(store.db, {
      scope: 'operational',
      objectType: 'conversation',
      objectId: conv.id,
      versionOrSeq: '0',
      conversationId: conv.id,
      factKind: 'conversation_hold',
      code: 'generic_restart_error',
      ruleVersion: 1,
      basis: 'test_import_v1',
      sourceFingerprint: conversationHoldFingerprint({id: conv.id, error: ''}),
    });
    const cfg: any = {
      runtime: path.join(root, 'state'),
      databasePath: dbPath,
      logsPath: path.join(root, 'logs'),
      work: path.join(root, 'work'),
      cache: path.join(root, 'cache'),
      projects: path.join(root, 'vault'),
      kit: path.resolve('scripts'),
      userRoot: path.join(root, 'home'),
      node: process.execPath,
      codex: 'codex',
      claude: 'claude',
      powershell: 'pwsh',
      python: process.platform === 'win32' ? 'python' : 'python3',
      managerPort: 47831,
      port: 47830,
      host: '127.0.0.1',
      assets: path.resolve('dist'),
      testMode: true,
    };
    const exported = await exportBackup(cfg, store);
    try {
      assert.ok(fs.existsSync(path.join(exported.root, 'manifest.json')));
    } finally {
      fs.rmSync(exported.root, {recursive: true, force: true});
    }
  } finally {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('Audit R1-05: progressEvents rejects stale run_conflict_legacy classification after title or body mutation', () => {
  const root = makeTempDir('audit-r1-05-');
  const dbPath = path.join(root, 'workspace.sqlite');
  const store = new Store(dbPath);
  try {
    const conv = store.create({
      project: 'Demo',
      entity: 'Worker',
      title: 'Worker',
      engine: 'codex',
      profile: '.codex',
      cwd: root,
    });
    const groupKey = createHash('sha256').update('run-group-r1-05').digest('hex');
    const seqs: number[] = [];
    for (let i = 0; i < 3; i++) {
      const seq = store.event(conv.id, 'error', 'Legacy RUN clash', {message: 'Legacy RUN active'});
      seqs.push(seq);
      const evRow = store.db.prepare('SELECT seq, conversation_id, type, title, body FROM events WHERE seq=?').get(seq) as any;
      recordSystemFact(store.db, {
        scope: 'operational',
        objectType: 'event',
        objectId: String(evRow.seq),
        versionOrSeq: String(evRow.seq),
        conversationId: conv.id,
        factKind: 'event_kind',
        code: 'run_conflict_legacy',
        verifiedRefs: {groupKey},
        ruleVersion: 1,
        basis: 'test_import_v1',
        sourceFingerprint: eventFactFingerprint(evRow),
      });
    }
    assert.equal(progressEvents(store.db, conv.id).length, 1);

    // Mutate middle event body after classification -> stale fingerprint must NOT collapse
    store.db
      .prepare('UPDATE events SET body=? WHERE seq=?')
      .run(JSON.stringify({message: 'Distinct unrelated failure'}), seqs[1]);
    const afterBodyMutation = progressEvents(store.db, conv.id);
    assert.equal(afterBodyMutation.length, 3, 'Mutated middle event must split the episode and remain visible');
    const middleEp = afterBodyMutation.find((e) => e.seq === seqs[1]);
    assert.ok(middleEp);
    assert.equal(middleEp.runConflict, 0);
    assert.equal(middleEp.repeats, 1);

    // Mutate title on seqs[2] -> becomes non-conflict too
    store.db.prepare('UPDATE events SET title=? WHERE seq=?').run('Independent error title', seqs[2]);
    const afterTitleMutation = progressEvents(store.db, conv.id);
    const thirdEp = afterTitleMutation.find((e) => e.seq === seqs[2]);
    assert.ok(thirdEp);
    assert.equal(thirdEp.runConflict, 0);
  } finally {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('Audit R1-06: chatProgress preserves verified historical children-* continuations without kind across pagination', async () => {
  const root = makeTempDir('audit-r1-06-');
  const dbPath = path.join(root, 'workspace.sqlite');
  const store = new Store(dbPath);
  try {
    const conv = store.create({
      project: 'Demo',
      entity: 'Worker',
      title: 'Worker',
      engine: 'codex',
      profile: '.codex',
      cwd: root,
    });
    const histId = 'children-' + 'a'.repeat(40);
    store.enqueue(conv.id, histId, 'Historical continuation step', [], {
      role: 'system',
      sender: 'LegacySystem · continuation-old',
      taskId: 'task-r106',
    });
    const histMsg = store.patchMessage(histId, {
      status: 'completed',
      nativeTurnId: 'turn-r106',
    });
    assert.equal((histMsg as any).kind, undefined);
    recordSystemFact(store.db, {
      scope: 'operational',
      objectType: 'message',
      objectId: histMsg.id,
      versionOrSeq: '0',
      conversationId: conv.id,
      factKind: 'message_origin',
      code: 'owner_continuation',
      ruleVersion: 1,
      basis: 'test_import_v1',
      sourceFingerprint: messageFactFingerprint(histMsg),
    });

    // Add 62 newer commentary progress entries so histId lands strictly on page 2 via cursor pagination
    for (let i = 0; i < 62; i++) {
      store.reply(conv.id, `notice-r106-${i}`, `Notice ${i}`, 'commentary');
    }

    const cfg: any = {
      databasePath: dbPath,
      runtime: path.join(root, 'state'),
      work: path.join(root, 'work'),
      cache: path.join(root, 'cache'),
      projects: path.join(root, 'vault'),
      userRoot: path.join(root, 'home'),
      testMode: true,
    };
    const page1 = await chatProgress(cfg, conv.id, '');
    assert.equal(page1.hasMore, true);
    assert.ok(page1.cursor);
    assert.equal(page1.entries.some((e: any) => e.id === histId), false);

    const page2 = await chatProgress(cfg, conv.id, page1.cursor!);
    const found = page2.entries.find((e: any) => e.id === histId);
    assert.ok(found, 'Historical children-* continuation without kind must survive chatProgress pagination');
    assert.equal(found.kind, 'notice');
    assert.equal('factCode' in found, false, 'Internal factCode must not leak into public entry');
  } finally {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('Audit R1-07: display-scoped acceptance_continuation enriches read-only UI originCode without granting operational admission', async () => {
  const root = makeTempDir('audit-r1-07-');
  const dbPath = path.join(root, 'workspace.sqlite');
  const store = new Store(dbPath);
  try {
    const conv = store.create({
      project: 'Demo',
      entity: 'Worker',
      title: 'Worker',
      engine: 'codex',
      profile: '.codex',
      cwd: root,
    });
    const accId = 'acc-msg-r107';
    store.enqueue(conv.id, accId, 'Acceptance report', [], {
      role: 'system',
      sender: 'AgentWorkspace · legacy-non-en-acceptance',
    });
    const accMsg = store.patchMessage(accId, {status: 'completed'});
    recordSystemFact(store.db, {
      scope: 'display',
      objectType: 'message',
      objectId: accMsg.id,
      versionOrSeq: '0',
      conversationId: conv.id,
      factKind: 'message_origin',
      code: 'acceptance_continuation',
      ruleVersion: 1,
      basis: 'test_import_v1',
      sourceFingerprint: messageFactFingerprint(accMsg),
    });

    // Operational readers MUST ignore display-scoped classifications
    assert.equal(resolveMessageOriginCode(accMsg, store.db), null);
    assert.equal(isOwnerContinuation(accMsg, store.db), false);
    // Display reader resolves it with verified fingerprint
    assert.equal(resolveDisplayMessageOriginCode(accMsg, store.db), 'acceptance_continuation');

    // Read-only conversation route exposes originCode -> localizes cleanly in English UI
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    const ctx = createTestManagerContext({
      cfg: {
        runtime: path.join(root, 'state'),
        databasePath: dbPath,
        logsPath: path.join(root, 'logs'),
        work: path.join(root, 'work'),
        cache: path.join(root, 'cache'),
        projects: path.join(root, 'vault'),
        userRoot: path.join(root, 'home'),
        testMode: true,
      } as any,
      store,
      workspaceMail: mail,
      ownerTasks,
      chatDelta: {
        page: (_cid: any, _key: any, msgs: any) => ({messages: msgs, cursor: '0', events: []}),
        latestCursor: () => '0',
      } as any,
    });
    let status = 0;
    let payload: any = null;
    const headers = new Map<string, string>();
    const res: any = {
      statusCode: 200,
      writeHead(code: number, hdrs?: Record<string, string>) {
        status = code;
        if (hdrs) for (const [k, v] of Object.entries(hdrs)) headers.set(k.toLowerCase(), String(v));
      },
      setHeader(k: string, v: string) {
        headers.set(k.toLowerCase(), String(v));
      },
      getHeader(k: string) {
        return headers.get(k.toLowerCase());
      },
      end(body?: string | Buffer) {
        if (!status) status = this.statusCode;
        if (body) payload = JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : body);
      },
    };
    const url = new URL(`http://127.0.0.1/api/conversations/${conv.id}?view=chat`);
    const handled = await handleConversationReadRoute(
      {method: 'GET', headers: {}} as any,
      res,
      url,
      ['api', 'conversations', conv.id],
      store.get(conv.id),
      ctx,
    );
    assert.equal(handled, true);
    assert.equal(status, 200);
    const returnedMsg = payload.messages.find((m: any) => m.id === accMsg.id);
    assert.ok(returnedMsg);
    assert.equal(returnedMsg.originCode, 'acceptance_continuation');
    const tEn = (key: string, params?: Record<string, string | number>) => {
      let s = (enCore as any)[key] || key;
      if (params) {
        for (const [k, v] of Object.entries(params)) s = s.replace(`{${k}}`, String(v));
      }
      return s;
    };
    const renderedAuthor = messagePresentation(returnedMsg, 'Worker', '', [], {t: tEn as any}).author;
    assert.equal(renderedAuthor, 'System · acceptance');
    assert.ok(!renderedAuthor.includes('legacy-non-en-acceptance'));
  } finally {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('Audit R1-08 & R1-14: resumeExecutionBlocker throw keeps V2 AVAILABILITY_UNKNOWN blocker in policy/laneView; freshness revision ignores capability reason text', () => {
  const root = makeTempDir('audit-r1-08-14-');
  const dbPath = path.join(root, 'workspace.sqlite');
  const store = new Store(dbPath);
  try {
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    const baseCfg: any = {
      runtime: path.join(root, 'state'),
      databasePath: dbPath,
      logsPath: path.join(root, 'logs'),
      work: path.join(root, 'work'),
      cache: path.join(root, 'cache'),
      projects: path.join(root, 'vault'),
      userRoot: path.join(root, 'home'),
      testMode: true,
    };

    const personalConv = store.create({
      project: 'Demo',
      entity: '',
      title: 'Personal',
      engine: 'codex',
      profile: '.codex',
      cwd: root,
    });
    const stoppedConv = store.create({
      project: 'Demo',
      entity: '',
      title: 'StoppedPersonal',
      engine: 'codex',
      profile: '.codex',
      cwd: root,
    });
    store.update(stoppedConv.id, {
      status: 'paused_by_owner',
      ownerStop: {
        version: 1,
        scope: 'lane',
        targetId: stoppedConv.id,
        revision: 1,
        previousRevision: 0,
        stopped: true,
        operationId: 'op-stop-1',
        action: 'stop',
        at: new Date().toISOString(),
        source: 'owner_http',
      },
    });

    const ctx = createTestManagerContext({
      cfg: baseCfg,
      store,
      workspaceMail: mail,
      ownerTasks,
      resumeExecutionBlocker: () => {
        throw new Error('simulated blocker read failure');
      },
    });
    const projection = createSessionProjector(ctx);

    for (const cid of [personalConv.id, stoppedConv.id]) {
      const proj = projection.chatSessionProjection(store.get(cid));
      const blockers = proj.currentSession.policy.blockers || [];
      assert.equal(
        blockers.some((b: any) => b.code === 'AVAILABILITY_UNKNOWN'),
        true,
        `Expected AVAILABILITY_UNKNOWN blocker for ${cid}`,
      );
      assert.equal(proj.currentSession.capabilities.send.allowed, false);
    }

    const stoppedProj = projection.chatSessionProjection(store.get(stoppedConv.id));
    const stoppedCodes = (stoppedProj.currentSession.policy.blockers || []).map((b: any) => b.code);
    assert.equal(stoppedCodes.includes('AVAILABILITY_UNKNOWN'), true);
    assert.equal(stoppedCodes.includes('OWNER_LANE_STOP'), true);
    assert.ok(stoppedProj.currentSession.laneView);
    assert.equal(stoppedProj.currentSession.laneView.labelCode, 'stopped_needs_check');
    assert.equal(stoppedProj.currentSession.laneView.runState, 'needs_check');

    // R1-14: semanticCapabilities strips reason text so freshness revision stays invariant to display copy
    const capsA = {
      history: {status: 'supported', allowed: true, reason: 'Reason A'},
      send: {status: 'unknown', allowed: null, reason: 'Refresh copy A'},
    };
    const capsB = {
      history: {status: 'supported', allowed: true, reason: 'Localized Reason B'},
      send: {status: 'unknown', allowed: null, reason: 'Localized Refresh copy B'},
    };
    assert.deepEqual(semanticCapabilities(capsA), semanticCapabilities(capsB));

    const spec = {
      id: personalConv.entityId,
      project: personalConv.project,
      entity: '',
      title: personalConv.title,
      cwd: root,
      charter: '',
      lastEngine: 'codex',
      defaultEngine: 'codex',
      engines: {codex: {profile: '.codex', sessionId: '', model: ''}},
    } as any;
    const obsA = projection.currentSessionForSpec(
      spec,
      {processes: [], checkedAt: '2026-12-17T00:00:00.000Z', freshness: 'stale'} as any,
      store.get(personalConv.id),
    );
    const obsB = projection.currentSessionForSpec(
      spec,
      {processes: [], checkedAt: '2026-12-17T00:00:05.000Z', freshness: 'stale'} as any,
      store.get(personalConv.id),
    );
    assert.equal(obsA.revision, obsB.revision);
  } finally {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
});
