import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {
  ensureAllReceiptTables,
  ensureSwitchEngineReceiptsTable,
} from '../src/storage/receipt-schema.ts';
import {
  matchesStrictExecutionBinding,
} from '../src/workflow/execution-identity.ts';
import {
  formatWorkLabel,
  listWorks,
  readActiveWorks,
  readCurrentWork,
  readWork,
  readWorkChildren,
  readWorkDirectory,
  readWorkEntity,
  readWorkExecution,
  readWorkLimits,
  readWorkReceipt,
  readWorkUsage,
  readWorkUsageBatch,
  resolveWorkAddress,
} from '../src/workflow/workspace-mail-reads.ts';
import type {Conversation, ExecutionBinding} from '../src/types.ts';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sqlChanges(db: DatabaseSync): number {
  const row = db.prepare('SELECT total_changes() AS n').get() as {n: number};
  return Number(row.n);
}

// Pinned G115-r2 baseline sqlite_master.sql literals and SHA-256 digests, independent of runtime DDL constants.
const G115_R2_RECEIPT_SCHEMAS: ReadonlyArray<{table: string; sql: string; sha256: string; columns: readonly string[]}> = [
  {
    table: 'switch_engine_receipts',
    sql: 'CREATE TABLE switch_engine_receipts(conversation_id TEXT NOT NULL, operation_id TEXT NOT NULL, request_hash TEXT NOT NULL, result_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (conversation_id, operation_id))',
    sha256: '932a1412486c5d323d375fc346d5f0ea0ea1a4e44df34c1ba0096c06ebc6b482',
    columns: ['conversation_id', 'operation_id', 'request_hash', 'result_json', 'created_at'],
  },
];

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function assertReceiptSchemasMatchG115r2(db: DatabaseSync): void {
  for (const spec of G115_R2_RECEIPT_SCHEMAS) {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?")
      .get(spec.table) as {sql: string} | undefined;
    assert.ok(row, `table ${spec.table} must exist`);
    assert.equal(row.sql, spec.sql, `table ${spec.table} sqlite_master.sql drifted from G115-r2 baseline`);
    assert.equal(sha256Text(row.sql), spec.sha256, `table ${spec.table} schema SHA-256 drifted from G115-r2 baseline`);
    const cols = (db.prepare(`PRAGMA table_info(${spec.table})`).all() as Array<{name: string}>).map((r) => r.name);
    assert.deepEqual(cols, [...spec.columns], `table ${spec.table} column order drifted from G115-r2 baseline`);
  }
}

test('Wave 4 receipt DDL schema is unified, idempotent, and byte-for-byte identical to pinned G115-r2 baseline', () => {
  const dir = tempDir('cohavero-w4-ddl-');
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  try {
    assertReceiptSchemasMatchG115r2(store.db);

    // Seed row and verify ensure* helpers are idempotent and preserve existing receipts.
    store.db
      .prepare(
        'INSERT INTO switch_engine_receipts(conversation_id, operation_id, request_hash, result_json, created_at) VALUES(?,?,?,?,?)',
      )
      .run('c1', 'op2', 'h2', '{}', '2026-11-24T00:00:00.000Z');

    ensureSwitchEngineReceiptsTable(store.db);
    ensureAllReceiptTables(store.db);

    assert.equal(
      (store.db.prepare('SELECT COUNT(*) AS n FROM switch_engine_receipts').get() as {n: number}).n,
      1,
    );

    // Standalone fresh DB created solely via ensureAllReceiptTables matches pinned G115-r2 baseline identically.
    const standalone = new DatabaseSync(':memory:');
    try {
      ensureAllReceiptTables(standalone);
      assertReceiptSchemasMatchG115r2(standalone);
    } finally {
      standalone.close();
    }

    // Negative control: swapping columns must fail naming switch_engine_receipts.
    const mutated = new DatabaseSync(':memory:');
    try {
      mutated.exec(
        'CREATE TABLE switch_engine_receipts(conversation_id TEXT NOT NULL, operation_id TEXT NOT NULL, result_json TEXT NOT NULL, request_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (conversation_id, operation_id));',
      );
      assert.throws(() => assertReceiptSchemasMatchG115r2(mutated), /switch_engine_receipts/);
    } finally {
      mutated.close();
    }

    // Static check: Store and switch-engine do not re-declare inline CREATE TABLE DDL.
    for (const rel of ['src/store.ts', 'src/switch-engine.ts']) {
      const content = fs.readFileSync(path.resolve(rel), 'utf8');
      assert.doesNotMatch(
        content,
        /CREATE TABLE IF NOT EXISTS (?:clear_check_receipts|switch_engine_receipts|work_wake_receipts)/,
        `${rel} must use src/storage/receipt-schema.ts instead of duplicating receipt DDL`,
      );
    }
  } finally {
    store.db.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Wave 4 workspace-mail-reads executes with zero SQLite writes under PRAGMA query_only=ON and matches WorkspaceMail 1:1', () => {
  const dir = tempDir('cohavero-w4-mail-reads-');
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  try {
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    const emptyEngines = {
      claude: {sessionId: '', profile: '', model: '', filter: ''},
      codex: {sessionId: '', profile: '', model: '', filter: ''},
      gemini: {sessionId: '', profile: '', model: '', filter: ''},
    };
    mail.sync([
      {
        id: '11111111-1111-4111-8111-111111111111',
        project: 'Alpha',
        entity: 'Lead',
        title: 'Lead',
        charter: path.join(dir, 'lead.md'),
        memory: path.join(dir, 'lead-mem'),
        restore: '',
        cwd: dir,
        engines: emptyEngines,
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        project: 'Alpha',
        entity: 'Helper',
        title: 'Helper',
        charter: path.join(dir, 'helper.md'),
        memory: path.join(dir, 'helper-mem'),
        restore: '',
        cwd: dir,
        engines: emptyEngines,
      },
    ]);

    const leadChat = store.create({
      engine: 'codex',
      profile: 'main',
      cwd: dir,
      project: 'Alpha',
      entity: 'Lead',
      entityId: '11111111-1111-4111-8111-111111111111',
    });
    const helperChat = store.create({
      engine: 'gemini',
      profile: 'gem',
      cwd: dir,
      project: 'Alpha',
      entity: 'Helper',
      entityId: '22222222-2222-4222-8222-222222222222',
    });

    const ownerInput = store.enqueue(leadChat.id, 'owner-input-1', 'Run task', []).message;
    const rootWork = ownerTasks.create(leadChat.id, 'owner-task-key-1', 'Run task', 'Run task');
    const childSubmit = mail.submit('11111111-1111-4111-8111-111111111111', {
      to: 'Alpha/Helper',
      key: 'wave4-child-key-1',
      text: 'Do helper check',
      kind: 'task',
      parent: rootWork.id,
    });
    const childWork = childSubmit.work;
    const childSubmit2 = mail.submit('11111111-1111-4111-8111-111111111111', {
      to: 'Alpha/Helper',
      key: 'wave4-child-key-2',
      text: 'Do second helper check',
      kind: 'task',
      parent: rootWork.id,
    });
    const childWork2 = childSubmit2.work;
    assert.notEqual(childWork.id, childWork2.id);
    const childMsg = store.enqueue(helperChat.id, 'child-input-1', 'Do helper check', []).message;
    assert.ok(ownerInput.id);
    store.patchMessage(childMsg.id, {
      role: 'system',
      workId: childWork.id,
      status: 'accepted',
      nativeTurnId: 'turn-1',
    });
    store.update(helperChat.id, {
      nativeId: 'nat-helper',
      status: 'running',
      currentExecution: {
        version: 1,
        conversationId: helperChat.id,
        nativeSessionId: 'nat-helper',
        inputId: childMsg.id,
        turnId: 'turn-1',
        phase: 'running',
        startStatus: 'known',
        startSource: 'native_turn_started_at',
        precision: 'milliseconds',
        startedAt: new Date().toISOString(),
      },
    });
    childWork.conversationId = helperChat.id;
    childWork.messageId = childMsg.id;
    childWork.status = 'running';
    mail.save(childWork);

    // Switch SQLite to strict read-only mode before calling any read functions.
    store.db.exec('PRAGMA query_only = ON');
    const beforeChanges = sqlChanges(store.db);

    assert.deepEqual(readWorkDirectory(store), mail.directory());
    assert.deepEqual(
      readWorkEntity(store, '11111111-1111-4111-8111-111111111111'),
      mail.entity('11111111-1111-4111-8111-111111111111'),
    );
    assert.deepEqual(resolveWorkAddress(store, 'Alpha/Helper'), mail.resolve('Alpha/Helper'));
    assert.deepEqual(resolveWorkAddress(store, 'Helper', 'Alpha'), mail.resolve('Helper', 'Alpha'));
    assert.deepEqual(
      resolveWorkAddress(store, '22222222-2222-4222-8222-222222222222'),
      mail.resolve('22222222-2222-4222-8222-222222222222'),
    );
    assert.equal(formatWorkLabel(store, 'owner'), 'Owner');
    assert.equal(formatWorkLabel(store, 'chat:' + leadChat.id), 'Owner');
    assert.equal(formatWorkLabel(store, '11111111-1111-4111-8111-111111111111'), 'Alpha/Lead');
    assert.deepEqual(
      readWorkReceipt(store, '11111111-1111-4111-8111-111111111111', 'wave4-child-key-1'),
      mail.receipt('11111111-1111-4111-8111-111111111111', 'wave4-child-key-1'),
    );
    assert.deepEqual(readWork(store, rootWork.id), mail.get(rootWork.id));
    assert.deepEqual(readActiveWorks(store), mail.activeWorks());
    assert.deepEqual(listWorks(store), mail.list());
    assert.deepEqual(
      listWorks(store, '22222222-2222-4222-8222-222222222222'),
      mail.list('22222222-2222-4222-8222-222222222222'),
    );
    assert.deepEqual(readWorkLimits(store, childWork), mail.limits(childWork));
    assert.deepEqual(readWorkUsage(store, childWork), mail.usage(childWork));
    assert.deepEqual(readWorkUsageBatch(store, [rootWork, childWork]), mail.usageBatch([rootWork, childWork]));
    assert.deepEqual(readWorkChildren(store, rootWork.id), mail.children(rootWork.id));
    assert.deepEqual(
      mail.children(rootWork.id).map((w) => w.id),
      [childWork.id, childWork2.id],
      'public mail.children(parentId) must preserve exact creation rowid ascending order',
    );
    assert.deepEqual(
      readWorkChildren(store, rootWork.id).map((w) => w.id),
      [childWork.id, childWork2.id],
    );
    assert.deepEqual(
      mail.activeWorks().map((w) => w.id),
      [rootWork.id, childWork.id, childWork2.id],
      'activeWorks must preserve exact creation rowid ascending order',
    );
    assert.deepEqual(
      mail.list().map((w) => w.id),
      [rootWork.id, childWork.id, childWork2.id],
      'list must preserve exact creation rowid ascending order',
    );
    assert.deepEqual(readWorkExecution(store, childWork), {
      state: 'started',
      reason: 'Native turn started',
      inputId: childMsg.id,
      nativeTurnId: 'turn-1',
      recipientStatus: 'running',
      profile: 'gem',
      workStatus: 'running',
    });
    assert.deepEqual(readWorkExecution(store, childWork), mail.execution(childWork));
    assert.equal(readCurrentWork(store, helperChat.id)?.id, childWork.id);
    assert.equal(mail.current(helperChat.id)?.id, childWork.id);

    // Verify memoized readInputs path also executes cleanly under PRAGMA query_only=ON.
    store.readInputs.run(() => {
      assert.equal(readWorkDirectory(store).length, 2);
      assert.equal(readWork(store, childWork.id).id, childWork.id);
      assert.deepEqual(
        readActiveWorks(store).map((w) => w.id),
        [rootWork.id, childWork.id, childWork2.id],
      );
      assert.deepEqual(
        mail.children(rootWork.id).map((w) => w.id),
        [childWork.id, childWork2.id],
      );
    });

    // Negative controls: 404 errors preserved identically.
    assert.throws(() => readWorkEntity(store, '99999999-9999-4999-8999-999999999999'), {
      message: 'Recipient not found',
      status: 404,
    });
    assert.throws(() => resolveWorkAddress(store, 'Alpha/Missing'), {
      message: 'Specify an existing project/entity address',
      status: 404,
    });
    assert.throws(() => readWork(store, 'missing-work-id'), {
      message: 'Work not found',
      status: 404,
    });

    // Missing conversation in execution view returns 'unknown' for non-terminal work.
    assert.equal(
      readWorkExecution(store, {...childWork, conversationId: 'missing-chat-id'}).state,
      'unknown',
    );

    assert.equal(sqlChanges(store.db) - beforeChanges, 0, 'read module must perform 0 SQLite writes');
  } finally {
    store.db.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Wave 4 execution-identity helpers enforce exact engine/profile/host/nativeSessionId matching', () => {
  const binding: ExecutionBinding = {
    engine: 'codex',
    profile: 'main',
    nativeSessionId: 'nat-1',
    executionHostId: null,
    pendingInputId: null,
  };
  const chat = {
    id: 'c1',
    engine: 'codex',
    profile: 'main',
    nativeId: 'nat-1',
    executionHostId: undefined,
    executionBinding: binding,
  } as unknown as Conversation;

  assert.equal(matchesStrictExecutionBinding(chat, binding), true);

  // Negative controls: every mismatched field must fail closed.
  assert.equal(matchesStrictExecutionBinding(chat, null), false);
  assert.equal(matchesStrictExecutionBinding(chat, {...binding, engine: 'gemini'}), false);
  assert.equal(matchesStrictExecutionBinding(chat, {...binding, profile: 'other'}), false);
  assert.equal(matchesStrictExecutionBinding(chat, {...binding, nativeSessionId: 'nat-2'}), false);
});
