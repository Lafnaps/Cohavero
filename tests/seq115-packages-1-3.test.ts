import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import {zstdCompressSync} from 'node:zlib';
import {backupLocalNative, nativeBackupRequirements} from '../src/backup-local-native.ts';
import {resolveBackupConfigPath} from '../src/backup-scheduler.ts';
import {ClaudeAgent} from '../src/claude-sdk.ts';
import {createShutdownController} from '../src/manager-shutdown.ts';
import {createSessionProjector} from '../src/manager-session-projection.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {eligibilityDecision} from '../src/lane-availability.ts';
import {historyRevision} from '../src/history-revision.ts';
import {NativeBootstrap,registeredNativeSource} from '../src/harness-workflow/native-bootstrap.ts';
import {NativeIncremental} from '../src/harness-workflow/native-incremental.ts';
import {refreshBoundNative} from '../src/harness-workflow/native-read-adapter.ts';
import {nativeArchiveForSource} from '../src/harness-history/native-archive-registry.ts';
import {withNativeArchiveLock} from '../src/native-archive-storage.ts';
import {createTestManagerContext} from './manager-test-context.ts';

const execFileAsync = promisify(execFile);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

test('Package 1B + 115-V2-P1-01: nativeBackupRequirements skips ONLY fully archived status=unknown rows, refuses partial unknown gaps, and supports 64-bit win32 dev + error diagnostics', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq115-backup-native-'));
  try {
    const source = path.join(dir, 'source');
    const base = path.join(source, 'sessions');
    const target = path.join(dir, 'target');
    fs.mkdirSync(base, {recursive: true});

    const idReady = '11111111-1111-4111-8111-111111111111';
    const idUnknownCovered = '22222222-2222-4222-8222-222222222222';
    const idUnknownPartial = '33333333-3333-4333-8333-333333333333';
    const fileReady = path.join(base, `rollout-${idReady}.jsonl`);
    const fileUnknownCovered = path.join(base, `rollout-${idUnknownCovered}.jsonl`);
    const fileUnknownPartial = path.join(base, `rollout-${idUnknownPartial}.jsonl`);
    const readyBytes = Buffer.from(JSON.stringify({type: 'session_meta', payload: {id: idReady}}) + '\n{"ok":true}\n');
    const unknownCoveredBytes = Buffer.from(JSON.stringify({type: 'session_meta', payload: {id: idUnknownCovered}}) + '\n{"replaced":true}\n');
    const unknownPartialReplaced = Buffer.from(JSON.stringify({type: 'session_meta', payload: {id: idUnknownPartial}}) + '\n{"short_replaced":true}\n');
    fs.writeFileSync(fileReady, readyBytes);
    fs.writeFileSync(fileUnknownCovered, unknownCoveredBytes);
    fs.writeFileSync(fileUnknownPartial, unknownPartialReplaced);

    const stReady = fs.statSync(fileReady, {bigint: true});
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(
        'CREATE TABLE harness_native_sources(data TEXT); CREATE TABLE harness_store_meta(key TEXT,value TEXT); CREATE TABLE history_native_archives(source_id TEXT,generation TEXT,confirmed_bytes INTEGER);',
      );
      db.prepare('INSERT INTO harness_store_meta VALUES(?,?)').run(
        'native_source_roots',
        JSON.stringify({version: 1, approvedRoots: {root: source}}),
      );
      const headerLen = readyBytes.indexOf(10) + 1;
      const anchor = {offset: 0, bytes: headerLen, sha256: sha(readyBytes.subarray(0, headerLen))};
      // 1) Ready row (must be included)
      db.prepare('INSERT INTO harness_native_sources VALUES(?)').run(
        JSON.stringify({
          id: 'src-ready',
          seedHash: 'gen-ready',
          rootId: 'root',
          relativePath: path.relative(source, fileReady),
          status: 'ready',
          identity: {engine: 'codex', profile: '.codex', sessionId: idReady},
          fileIdentity: {
            dev: String(stReady.dev),
            ino: String(stReady.ino),
            birthtimeNs: String(stReady.birthtimeNs),
          },
          cursor: {offset: readyBytes.length, header: anchor, boundary: anchor},
        }),
      );
      // 2) Unknown (source_replaced) row whose full observed bound (596) IS confirmed in history_native_archives -> skipped!
      db.prepare('INSERT INTO harness_native_sources VALUES(?)').run(
        JSON.stringify({
          id: 'src-unknown-covered',
          seedHash: 'gen-covered',
          rootId: 'root',
          relativePath: path.relative(source, fileUnknownCovered),
          status: 'unknown',
          unknown: {code: 'source_replaced', at: '2026-11-25T10:17:23.822Z'},
          identity: {engine: 'codex', profile: '.codex', sessionId: idUnknownCovered},
          fileIdentity: {dev: '999', ino: '999999999', birthtimeNs: '1'},
          cursor: {offset: 596, header: anchor, boundary: anchor},
          observation: {bytes: 596},
          bootstrap: {cutoff: 596},
        }),
      );
      db.prepare('INSERT INTO history_native_archives VALUES(?,?,?)').run('src-unknown-covered', 'gen-covered', 596);

      // 3) 115-V2-P1-01: Unknown (source_replaced) row with PARTIAL import (cursor/archive=211 < observed/cutoff=596) -> MUST stay required and refuse backup!
      db.prepare('INSERT INTO harness_native_sources VALUES(?)').run(
        JSON.stringify({
          id: 'src-unknown-partial',
          seedHash: 'gen-partial',
          rootId: 'root',
          relativePath: path.relative(source, fileUnknownPartial),
          status: 'unknown',
          unknown: {code: 'source_replaced', at: '2026-12-02T00:00:00.000Z'},
          identity: {engine: 'codex', profile: '.codex', sessionId: idUnknownPartial},
          fileIdentity: {dev: '999', ino: '888888888', birthtimeNs: '2'},
          cursor: {offset: 211, header: anchor, boundary: anchor},
          observation: {bytes: 596},
          bootstrap: {cutoff: 596},
        }),
      );
      db.prepare('INSERT INTO history_native_archives VALUES(?,?,?)').run('src-unknown-partial', 'gen-partial', 211);

      const requirements = nativeBackupRequirements(db);
      assert.equal(requirements.length, 2);
      assert.deepEqual(requirements.map((r) => r.nativeId).sort(), [idReady, idUnknownPartial].sort());

      // Fully covered unknown chat backs up cleanly using current live file on disk
      const unknownReceipt = await backupLocalNative(
        {id: 'chat-unknown', nativeId: idUnknownCovered, engine: 'codex'} as any,
        {id: '.codex', path: source, engine: 'codex'} as any,
        {id: '.codex', path: target, engine: 'codex'} as any,
        path.join(dir, 'ev-unknown'),
        {deadline: Date.now() + 10000, requirements},
      );
      assert.equal(unknownReceipt.sha256, sha(unknownCoveredBytes));

      // Partial-import replaced unknown chat MUST fail closed before acceptance!
      await assert.rejects(
        backupLocalNative(
          {id: 'chat-partial', nativeId: idUnknownPartial, engine: 'codex'} as any,
          {id: '.codex', path: source, engine: 'codex'} as any,
          {id: '.codex', path: path.join(dir, 'target-partial'), engine: 'codex'} as any,
          path.join(dir, 'ev-partial'),
          {deadline: Date.now() + 10000, requirements},
        ),
        new RegExp(`source identity/bytes differ \\(codex/\\.codex/${idUnknownPartial}:`),
      );

      // On win32, 64-bit extended volume serial matching low 32 bits must pass sameFileDev
      const readyReq = requirements.find((r) => r.nativeId === idReady)!;
      if (process.platform === 'win32') {
        const extendedDev = String((0xdeadbeefn << 32n) | (stReady.dev & 0xffffffffn));
        const extReq = [{...readyReq, fileIdentity: {...readyReq.fileIdentity, dev: extendedDev}}];
        const okReceipt = await backupLocalNative(
          {id: 'chat-ready', nativeId: idReady, engine: 'codex'} as any,
          {id: '.codex', path: source, engine: 'codex'} as any,
          {id: '.codex', path: path.join(dir, 'target-ext'), engine: 'codex'} as any,
          path.join(dir, 'ev-ext'),
          {deadline: Date.now() + 10000, requirements: extReq},
        );
        assert.equal(okReceipt.sha256, sha(readyBytes));
      }

      // Mismatch error must contain exact engine/profile/nativeId diagnostics
      await assert.rejects(
        backupLocalNative(
          {id: 'chat-bad', nativeId: idReady, engine: 'codex'} as any,
          {id: '.codex', path: source, engine: 'codex'} as any,
          {id: '.codex', path: path.join(dir, 'target-bad'), engine: 'codex'} as any,
          path.join(dir, 'ev-bad'),
          {
            deadline: Date.now() + 10000,
            requirements: [{...readyReq, bytes: readyBytes.length + 50}],
          },
        ),
        new RegExp(`source identity/bytes differ \\(codex/\\.codex/${idReady}: size`),
      );
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Package 1B: resolveBackupConfigPath falls back to sibling config/config.json when AW_CONFIG is unset', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq115-backup-cfg-'));
  const prev = process.env.AW_CONFIG;
  delete process.env.AW_CONFIG;
  try {
    const runtimeDir = path.join(dir, 'state');
    const configDir = path.join(dir, 'config');
    fs.mkdirSync(runtimeDir, {recursive: true});
    fs.mkdirSync(configDir, {recursive: true});
    const siblingCfg = path.join(configDir, 'config.json');
    fs.writeFileSync(siblingCfg, '{}', 'utf8');
    assert.equal(resolveBackupConfigPath({runtime: runtimeDir} as any), siblingCfg);

    const runtimeCfg = path.join(runtimeDir, 'config.json');
    fs.writeFileSync(runtimeCfg, '{}', 'utf8');
    assert.equal(resolveBackupConfigPath({runtime: runtimeDir} as any), runtimeCfg);

    const explicitCfg = path.join(dir, 'explicit', 'config.json');
    process.env.AW_CONFIG = explicitCfg;
    assert.equal(resolveBackupConfigPath({runtime: runtimeDir} as any), explicitCfg);
  } finally {
    if (prev === undefined) delete process.env.AW_CONFIG;
    else process.env.AW_CONFIG = prev;
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Package 1B: scripts/backup.py _HashingSequentialWriter matches file digest bit-for-bit and extracts cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq115-py-hashzip-'));
  try {
    const pyScript = `
import sys, zipfile
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(path.resolve('scripts'))})
import backup
from backup_storage import extract_checked

root = Path(${JSON.stringify(dir)})
src = root / 'src'
src.mkdir()
(src / 'a.txt').write_text('hello cohavero\\n' * 1000, encoding='utf-8')
(src / 'sub').mkdir()
(src / 'sub' / 'bin.dat').write_bytes(bytes(range(256)) * 200)
archive = root / 'out.zip'
with archive.open('xb') as stream:
    w = backup._HashingSequentialWriter(stream)
    with zipfile.ZipFile(w, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=3) as z:
        for f in sorted(src.rglob('*')):
            if f.is_file():
                z.write(f, f.relative_to(src))
    stream.flush()
    stream_hash = w.hexdigest()
disk_hash = backup.digest(archive)
assert stream_hash == disk_hash, f'hash mismatch: {stream_hash} != {disk_hash}'
out = root / 'extracted'
out.mkdir()
with zipfile.ZipFile(archive) as z:
    extract_checked(z, out)
assert (out / 'a.txt').read_bytes() == (src / 'a.txt').read_bytes()
assert (out / 'sub' / 'bin.dat').read_bytes() == (src / 'sub' / 'bin.dat').read_bytes()
print('OK', stream_hash)
`;
    const {stdout} = await execFileAsync('python', ['-B', '-c', pyScript], {windowsHide: true});
    assert.match(stdout, /^OK [a-f0-9]{64}/);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Backup retention: scripts/backup.py prune_old_backups keeps 7 daily + 4 weekly, pairs receipts, ignores foreign files, and supports --prune-only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-retention-'));
  try {
    const pyScript = `
import json, sys, subprocess
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(path.resolve('scripts'))})
import backup

root = Path(${JSON.stringify(dir)})
bdir = root / 'backups'
rdir = root / 'runtime'
bdir.mkdir(); rdir.mkdir()

# 7 distinct recent days (2026-12-05..11, with an extra earlier duplicate on Dec 11 and Dec 10),
# plus 6 older ISO weeks (one per week back into Oct/Nov, plus a duplicate in W48).
names = [
    '2026-12-11T00-35-02-380Z-00000001.zip',  # daily #1 (W50)
    '2026-12-11T00-10-00-000Z-00000002.zip',  # dup same day -> prune
    '2026-12-10T00-35-02-395Z-00000003.zip',  # daily #2 (W50)
    '2026-12-09T00-35-02-319Z-00000004.zip',  # daily #3 (W50)
    '2026-12-08T00-35-09-392Z-00000005.zip',  # daily #4 (W50)
    '2026-12-07T00-35-02-000Z-00000006.zip',  # daily #5 (W50)
    '2026-12-06T00-35-02-000Z-00000007.zip',  # daily #6 (W49)
    '2026-12-05T00-35-02-714Z-00000008.zip',  # daily #7 (W49)
    '2026-12-04T00-35-02-709Z-00000009.zip',  # same ISO week W49 as Dec 5 -> prune
    '2026-11-29T00-35-02-000Z-00000010.zip',  # weekly #1 (W48)
    '2026-11-26T00-35-02-000Z-00000011.zip',  # dup W48 -> prune
    '2026-11-22T00-35-02-000Z-00000012.zip',  # weekly #2 (W47)
    '2026-11-15T00-35-02-000Z-00000013.zip',  # weekly #3 (W46)
    '2026-11-08T00-35-02-000Z-00000014.zip',  # weekly #4 (W45)
    '2026-11-01T00-35-02-000Z-00000015.zip',  # older than 4 weekly (W44) -> prune
    '2026-10-25T00-35-02-000Z-00000016.zip',  # older (W43) -> prune
]
for n in names:
    (bdir / n).write_bytes(b'PK\\x05\\x06' + b'\\x00' * 18)
    (bdir / (n[:-4] + '.receipt.json')).write_text('{"accepted":true}', encoding='utf-8')
# Foreign file and in-flight upload must never be touched
(bdir / 'manual-note.txt').write_text('keep me', encoding='utf-8')
(bdir / '2026-10-01T00-00-00-000Z-inflight.upload').write_bytes(b'tmp')

# 1) Dry run leaves everything intact
dry = backup.prune_old_backups(bdir, keep_daily=7, keep_weekly=4, dry_run=True)
assert len(dry['kept']) == 11, dry
assert len(dry['removed']) == 5, dry
assert all((bdir / n).exists() for n in names)

# 2) CLI --prune-only applies retention and protects last-backup.json
cfg_path = root / 'config.json'
cfg_path.write_text(json.dumps({
    'runtime': str(rdir),
    'backupRoot': str(bdir),
    'backupRetentionDaily': 7,
    'backupRetentionWeekly': 4,
}), encoding='utf-8')
(rdir / 'last-backup.json').write_text(json.dumps({'archive': str(bdir / names[0])}), encoding='utf-8')
out = subprocess.check_output(
    [sys.executable, '-B', str(Path(${JSON.stringify(path.resolve('scripts'))}) / 'backup.py'), '--config', str(cfg_path), '--prune-only'],
    text=True,
)
res = json.loads(out)
assert res['errors'] == [], res
assert len(res['kept']) == 11, res
assert set(res['removed']) == {
    '2026-12-11T00-10-00-000Z-00000002.zip',
    '2026-12-04T00-35-02-709Z-00000009.zip',
    '2026-11-26T00-35-02-000Z-00000011.zip',
    '2026-11-01T00-35-02-000Z-00000015.zip',
    '2026-10-25T00-35-02-000Z-00000016.zip',
}, res
for r in res['removed']:
    assert not (bdir / r).exists()
    assert not (bdir / (r[:-4] + '.receipt.json')).exists()
for k in res['kept']:
    assert (bdir / k).exists()
    assert (bdir / (k[:-4] + '.receipt.json')).exists()
assert (bdir / 'manual-note.txt').exists()
assert (bdir / '2026-10-01T00-00-00-000Z-inflight.upload').exists()

# 3) Never deletes the last archive even if keep_daily=0 and keep_weekly=0
keep_min = backup.select_retained_backups([(backup.parse_backup_archive_time(names[0]), names[0])], keep_daily=0, keep_weekly=0)
assert keep_min == {names[0]}
print('RETENTION_OK')
`;
    const {stdout} = await execFileAsync('python', ['-B', '-c', pyScript], {windowsHide: true});
    assert.match(stdout, /RETENTION_OK/);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Package 1B: registeredDrainMembers allows idle ClaudeAgent and refuses active ClaudeAgent', () => {
  const ctx = createTestManagerContext();
  const server = http.createServer();
  const controller = createShutdownController(ctx, server, () => {});
  const agent = new ClaudeAgent(ctx.cfg);
  ctx.lanes.setAgent('chat-claude', agent);

  // Idle ClaudeAgent has no persistent child process and must not fail drain registration
  assert.deepEqual(controller.registeredDrainMembers(), []);

  // Active ClaudeAgent turn must fail closed
  agent.active = {} as any;
  assert.throws(() => controller.registeredDrainMembers(), /Active Claude turn has not finished for drain/);

  agent.active = undefined;
  agent.running = Promise.resolve();
  assert.throws(() => controller.registeredDrainMembers(), /Active Claude turn has not finished for drain/);
  server.close();
});

test('Package 1B: createSessionProjector uses ctx.managerEpoch instead of generating a second epoch', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq115-epoch-'));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  try {
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    const conv = store.create({
      title: 'Test',
      engine: 'codex',
      profile: '.codex',
      cwd: dir,
    });
    const expectedEpoch = 'epoch-single-source-of-truth-115';
    const ctx = createTestManagerContext({
      managerEpoch: expectedEpoch,
      store,
      workspaceMail: mail,
      ownerTasks,
    });
    const projector = createSessionProjector(ctx);
    const projected = projector.projectConversationSession(conv, projector.displayRunSnapshot());
    assert.equal(projected.observationOrder?.epoch, expectedEpoch);
  } finally {
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

import {readCurrentWork} from '../src/workflow/workspace-mail-reads.ts';
import {chatMessageState} from '../src/chat-context.ts';
import {WorkspaceInsights} from '../src/workspace-insights.ts';
import {createReconciler} from '../src/manager-reconcile.ts';
import {handleConversationReadRoute} from '../src/manager-conversation-read-routes.ts';
import {handleManagerReadRoute} from '../src/manager-read-routes.ts';

function fakeHttpPair(urlPath: string, ifNoneMatch?: string, managerEpoch = 'epoch-test-115') {
  const req: any = {
    method: 'GET',
    url: urlPath,
    headers: ifNoneMatch ? {'if-none-match': ifNoneMatch} : {},
  };
  let statusCode = 0;
  const headers: Record<string, string> = {};
  const chunks: Buffer[] = [];
  const res: any = {
    req,
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    getHeader: (k: string) => headers[k.toLowerCase()],
    setHeader: (k: string, v: any) => {
      headers[k.toLowerCase()] = String(v);
    },
    writeHead: (code: number, hdrs: Record<string, any> = {}) => {
      statusCode = code;
      res.headersSent = true;
      for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = String(v);
    },
    end: (chunk?: any) => {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      res.writableEnded = true;
    },
  };
  res.setHeader('X-Manager-Epoch', managerEpoch);
  return {
    req,
    res,
    url: new URL('http://127.0.0.1' + urlPath),
    status: () => statusCode,
    etag: () => headers['etag'] || '',
    body: () => Buffer.concat(chunks).toString('utf8'),
    json: () => JSON.parse(Buffer.concat(chunks).toString('utf8')),
  };
}

test('Package 3: readCurrentWork uses indexed active inputs and WorkspaceMail.sync skips write tx when unchanged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq115-p3-mail-'));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  try {
    const mail = new WorkspaceMail(store);
    const specs: any[] = [
      {id: '11111111-1111-4111-8111-111111111111', project: 'Proj', entity: 'Alpha', title: 'Alpha', charter: 'c', cwd: dir},
      {id: '22222222-2222-4222-8222-222222222222', project: 'Proj', entity: 'Beta', title: 'Beta', charter: 'c', cwd: dir},
    ];
    mail.sync(specs);

    // Unchanged sync must NOT open a write transaction (SQLite total_changes stays identical)
    const before = (store.db.prepare('SELECT total_changes() AS n').get() as any).n;
    mail.sync(specs);
    const after = (store.db.prepare('SELECT total_changes() AS n').get() as any).n;
    assert.equal(after, before, 'Unchanged WorkspaceMail.sync must perform 0 SQLite writes');

    // Removing a spec must mark it present=false
    mail.sync([specs[0]]);
    assert.equal(mail.entity('22222222-2222-4222-8222-222222222222').present, false);

    // readCurrentWork finds active sending/accepted colleague work and returns undefined once completed
    const conv = store.create({title: 'Alpha', project: 'Proj', entity: 'Alpha', entityId: specs[0].id, engine: 'codex', profile: '.codex', cwd: dir});
    assert.equal(readCurrentWork(store, conv.id), undefined);
    const {work: w} = mail.submit('owner', {to: 'Proj/Alpha', key: 'work-key-115-p3', text: 'Do work', kind: 'task'});
    store.enqueue(conv.id, 'msg-work-1', 'Do work', [], {role: 'system', sender: 'owner'});
    store.patchMessage('msg-work-1', {status: 'accepted', workId: w.id});
    mail.save({...w, status: 'running', conversationId: conv.id, messageId: 'msg-work-1'});
    assert.equal(readCurrentWork(store, conv.id)?.id, w.id);
    store.patchMessage('msg-work-1', {status: 'completed'});
    assert.equal(readCurrentWork(store, conv.id), undefined);
  } finally {
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Package 3: SearchIndex.syncFromStore skips streaming draft churn and detects in-place edits and deletions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq115-p3-search-'));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  const searchPath = path.join(dir, 'search-index.sqlite');
  let insights: WorkspaceInsights | undefined;
  try {
    const mail = new WorkspaceMail(store);
    insights = new WorkspaceInsights(store, mail, searchPath);
    const conv = store.create({title: 'SearchChat', engine: 'codex', profile: '.codex', cwd: dir});
    store.enqueue(conv.id, 'm-user-1', 'alpha initial query', [], {role: 'user'});
    store.patchMessage('m-user-1', {status: 'completed'});
    insights.syncSearch();
    assert.equal(insights.search('alpha').length, 1);

    // Streaming draft writes must NOT write to search-index.sqlite
    store.reply(conv.id, 'm-stream-1', 'streaming draft partial token', 'streaming', {nativeTurnId: 't1'}, {draft: true});
    const searchChangesBefore = (insights.searchDb.prepare('SELECT total_changes() AS n').get() as any).n;
    store.reply(conv.id, 'm-stream-1', 'streaming draft partial token more text', 'streaming', {nativeTurnId: 't1'}, {draft: true});
    insights.syncSearch();
    const searchChangesAfter = (insights.searchDb.prepare('SELECT total_changes() AS n').get() as any).n;
    assert.equal(searchChangesAfter, searchChangesBefore, 'Streaming draft churn must perform 0 writes on searchDb');
    assert.equal(insights.search('streaming').length, 0);

    // Completing the reply indexes it once
    store.reply(conv.id, 'm-stream-1', 'finalized zebra answer', 'completed', {nativeTurnId: 't1'});
    insights.syncSearch();
    assert.equal(insights.search('zebra').length, 1);

    // In-place update (same rowid, bumped history_version) is immediately detected and re-indexed
    store.patchMessage('m-stream-1', {text: 'updated quartz answer'});
    insights.syncSearch();
    assert.equal(insights.search('quartz').length, 1);
    assert.equal(insights.search('zebra').length, 0);

    // Blank streaming draft discard works via targeted message_journal query
    store.reply(conv.id, 'm-blank-1', '   \n ', 'streaming', {nativeTurnId: 't2'}, {draft: true});
    const discarded = store.discardBlankStreamingDrafts(conv.id, 't2');
    assert.deepEqual(discarded, ['m-blank-1']);
  } finally {
    insights?.close();
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Package 3: reconcileOnStartup and chatMessageState work via targeted message_journal queries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq115-p3-reconcile-'));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  try {
    const c1 = store.create({title: 'C1', engine: 'codex', profile: '.codex', cwd: dir});
    store.enqueue(c1.id, 'msg-steer-1', 'steer text', [], {role: 'user'});
    store.patchMessage('msg-steer-1', {status: 'steering'});
    store.update(c1.id, {status: 'running'});

    const c2 = store.create({title: 'C2', engine: 'codex', profile: '.codex', cwd: dir});
    store.enqueue(c2.id, 'msg-queued-1', 'queued text', [], {role: 'user'});
    store.update(c2.id, {status: 'queued'});

    const c3 = store.create({title: 'C3', engine: 'codex', profile: '.codex', cwd: dir});
    store.enqueue(c3.id, 'msg-done-1', 'done text', [], {role: 'user'});
    store.patchMessage('msg-done-1', {status: 'completed', completionPending: true, nativeTurnId: 'turn-3'});

    const ctx = createTestManagerContext({store});
    const reconciler = createReconciler(ctx);
    reconciler.reconcileOnStartup();

    assert.equal(store.message('msg-steer-1')?.status, 'steer_uncertain');
    assert.equal(store.get(c1.id).status, 'reconciling');
    assert.equal(store.get(c2.id).status, 'idle');
    assert.equal(store.get(c3.id).status, 'reconciling');

    const state = chatMessageState({runtime: dir, databasePath: path.join(dir, 'workspace.sqlite')} as any, c3.id, 'msg-done-1', store.db);
    assert.equal((state.message as any)?.id, 'msg-done-1');
    assert.equal((state.message as any)?.nativeTurnId, 'turn-3');
  } finally {
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Package 3: HTTP 304 Not Modified works on /tasks, ?view=chat, and /sessions and invalidates on semantic change', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq115-p3-304-'));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  let insights: WorkspaceInsights | undefined;
  try {
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    insights = new WorkspaceInsights(store, mail, path.join(dir, 'search.sqlite'));
    const conv = store.create({title: 'EtagChat', engine: 'codex', profile: '.codex', cwd: dir});
    const ctx = createTestManagerContext({
      managerEpoch: 'epoch-304-test',
      store,
      workspaceMail: mail,
      ownerTasks,
      insights,
      chatDelta: {page: (_id: string, _w: any, msgs: any[]) => ({messages: msgs, delta: false, version: 'v1'})} as any,
      cfg: {work: dir, runtime: dir, projects: dir, userRoot: dir, cache: dir, kit: dir, testMode: true} as any,
    });
    ctx.sessions = createSessionProjector(ctx);

    // 1) /api/conversations/:id/tasks -> 200 -> 304 -> change -> 200
    const t1 = fakeHttpPair(`/api/conversations/${conv.id}/tasks`);
    await handleConversationReadRoute(t1.req, t1.res, t1.url, ['api', 'conversations', conv.id, 'tasks'], store.get(conv.id), ctx);
    assert.equal(t1.status(), 200);
    assert.ok(t1.etag());

    const t2 = fakeHttpPair(`/api/conversations/${conv.id}/tasks`, t1.etag());
    await handleConversationReadRoute(t2.req, t2.res, t2.url, ['api', 'conversations', conv.id, 'tasks'], store.get(conv.id), ctx);
    assert.equal(t2.status(), 304);
    assert.equal(t2.body(), '');

    // 2) /api/conversations/:id?view=chat -> 200 -> 304 (stable despite monotonic sequence/revision) -> new message -> 200
    const c1 = fakeHttpPair(`/api/conversations/${conv.id}?view=chat`);
    await handleConversationReadRoute(c1.req, c1.res, c1.url, ['api', 'conversations', conv.id], store.get(conv.id), ctx);
    assert.equal(c1.status(), 200);
    assert.ok(c1.etag());

    const c2 = fakeHttpPair(`/api/conversations/${conv.id}?view=chat`, c1.etag());
    await handleConversationReadRoute(c2.req, c2.res, c2.url, ['api', 'conversations', conv.id], store.get(conv.id), ctx);
    assert.equal(c2.status(), 304);
    assert.equal(c2.body(), '');

    store.enqueue(conv.id, 'msg-invalidate-304', 'hello world', [], {role: 'user'});
    const c3 = fakeHttpPair(`/api/conversations/${conv.id}?view=chat`, c1.etag());
    await handleConversationReadRoute(c3.req, c3.res, c3.url, ['api', 'conversations', conv.id], store.get(conv.id), ctx);
    assert.equal(c3.status(), 200);
    assert.notEqual(c3.etag(), c1.etag());

    // 3) /api/sessions -> 200 -> 304 -> status change -> 200
    const s1 = fakeHttpPair('/api/sessions');
    await handleManagerReadRoute(s1.req, s1.res, s1.url, ['api', 'sessions'], ctx);
    assert.equal(s1.status(), 200);
    assert.ok(s1.etag());

    const s2 = fakeHttpPair('/api/sessions', s1.etag());
    await handleManagerReadRoute(s2.req, s2.res, s2.url, ['api', 'sessions'], ctx);
    assert.equal(s2.status(), 304);
    assert.equal(s2.body(), '');
  } finally {
    insights?.close();
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

import {latestCurrentObservation} from '../ui/current-session-state.ts';

test('115-V2-P2-02: backupLocalNative aborts promptly mid-zstd decode when AbortSignal fires', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq115-p2-02-zst-'));
  try {
    const source = path.join(dir, 'source');
    const base = path.join(source, 'sessions');
    fs.mkdirSync(base, {recursive: true});
    const id = '44444444-4444-4444-8444-444444444444';
    const header = JSON.stringify({type: 'session_meta', payload: {id}}) + '\n';
    const payload = Buffer.from(header + JSON.stringify({blob: 'A'.repeat(2 * 1024 * 1024)}) + '\n');
    const zstFile = path.join(base, `rollout-${id}.jsonl.zst`);
    fs.writeFileSync(zstFile, zstdCompressSync(payload));

    const ac = new AbortController();
    const origCreateReadStream = fs.createReadStream;
    let abortedInDecode = false;
    (fs as any).createReadStream = function (p: any, ...rest: any[]) {
      const stream = origCreateReadStream.call(fs, p, ...rest);
      if (String(p).endsWith('.jsonl.zst')) {
        stream.once('data', () => {
          abortedInDecode = true;
          ac.abort();
        });
      }
      return stream;
    };
    try {
      await assert.rejects(
        backupLocalNative(
          {id: 'chat-zst', nativeId: id, engine: 'codex'} as any,
          {id: '.codex', path: source, engine: 'codex'} as any,
          {id: '.codex', path: path.join(dir, 'target'), engine: 'codex'} as any,
          path.join(dir, 'ev'),
          {deadline: Date.now() + 10000, signal: ac.signal},
        ),
        /aborted|BACKUP_ABORTED/i,
      );
      assert.equal(abortedInDecode, true);
    } finally {
      (fs as any).createReadStream = origCreateReadStream;
    }
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('115-V2-P2-03 & P2-04: draft fragment #1 performs 0 searchDb writes and quiet syncs after blank discard read 0 journal rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq115-p2-0304-'));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  let insights: WorkspaceInsights | undefined;
  try {
    const mail = new WorkspaceMail(store);
    insights = new WorkspaceInsights(store, mail, path.join(dir, 'search.sqlite'));
    const conv = store.create({title: 'DraftZero', engine: 'codex', profile: '.codex', cwd: dir});
    store.enqueue(conv.id, 'msg-u1-stable', 'baseline stable token', [], {role: 'user'});
    store.patchMessage('msg-u1-stable', {status: 'completed'});
    insights.syncSearch();

    // Fragment #1 of {draft: true} MUST perform 0 searchDb writes and never expose draft token
    const before1 = (insights.searchDb.prepare('SELECT total_changes() AS n').get() as any).n;
    store.reply(conv.id, 'msg-s1-draft', 'ephemeral_first_chunk_tok', 'streaming', {nativeTurnId: 't1'}, {draft: true});
    insights.syncSearch();
    const after1 = (insights.searchDb.prepare('SELECT total_changes() AS n').get() as any).n;
    assert.equal(after1, before1, 'Fragment #1 draft must cause 0 searchDb writes');
    assert.equal(insights.search('ephemeral_first_chunk_tok').length, 0);

    // Fragment #2 also 0 writes
    store.reply(conv.id, 'msg-s1-draft', 'ephemeral_first_chunk_tok second_chunk_tok', 'streaming', {nativeTurnId: 't1'}, {draft: true});
    insights.syncSearch();
    assert.equal((insights.searchDb.prepare('SELECT total_changes() AS n').get() as any).n, before1);

    // Discard blank draft -> first sync verifies no durable changes, subsequent quiet syncs skip journal scan!
    store.reply(conv.id, 'msg-s-blank', '   ', 'streaming', {nativeTurnId: 't2'}, {draft: true});
    store.discardBlankStreamingDrafts(conv.id, 't2');
    insights.syncSearch();

    let journalQueries = 0;
    const origPrepare = store.db.prepare.bind(store.db);
    (store.db as any).prepare = (sql: string) => {
      if (sql.includes('FROM message_journal')) journalQueries++;
      return origPrepare(sql);
    };
    try {
      insights.syncSearch();
      insights.syncSearch();
      assert.equal(journalQueries, 0, 'Quiet syncs after verified no-op rev must read 0 message_journal rows');
    } finally {
      (store.db as any).prepare = origPrepare;
    }
  } finally {
    insights?.close();
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('115-V2-P2-01 & P2-05: /tasks invalidates same-ms rename and /sessions busts ABA ETag across routes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq115-p2-0105-'));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  let insights: WorkspaceInsights | undefined;
  try {
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    insights = new WorkspaceInsights(store, mail, path.join(dir, 'search.sqlite'));
    const projectsRoot = path.join(dir, 'projects');
    const projectDir = path.join(projectsRoot, 'AbaProj');
    const entityDir = path.join(projectDir, 'Entities');
    fs.mkdirSync(path.join(projectDir, '.cohavero'), {recursive: true});
    fs.mkdirSync(entityDir, {recursive: true});
    const projectId = '22222222-2222-4222-8222-222222222215';
    const entityId = '11111111-1111-4111-8111-111111111115';
    fs.writeFileSync(
      path.join(projectDir, '.cohavero', 'project.json'),
      JSON.stringify({schemaVersion: 1, projectId, name: 'AbaProj', description: 'ABA test project', revision: 1}),
    );
    fs.writeFileSync(
      path.join(entityDir, 'AbaEntity.md'),
      `---\nentity: AbaEntity\nentity_id: ${entityId}\nengine: codex\nhome_profile: .codex\nsession_id: sess-aba-1\nworkdir: ${dir}\n---\n# AbaEntity\n`,
    );
    const spec: any = {
      id: entityId,
      project: projectId,
      entity: 'AbaEntity',
      cwd: dir,
      charter: path.join(entityDir, 'AbaEntity.md'),
      defaultEngine: 'codex',
      lastEngine: 'codex',
      engines: {
        codex: {profile: '.codex', sessionId: 'sess-aba-1', model: ''},
        claude: {profile: '.claude', sessionId: '', model: ''},
        gemini: {profile: '.gemini', sessionId: '', model: ''},
      },
    };
    const conv = store.create({
      title: 'AbaChat',
      project: projectId,
      entity: 'AbaEntity',
      entityId,
      engine: 'codex',
      profile: '.codex',
      nativeId: 'sess-aba-1',
      cwd: dir,
    });
    const ctx = createTestManagerContext({
      managerEpoch: 'epoch-aba-115',
      store,
      workspaceMail: mail,
      ownerTasks,
      insights,
      dispatch: {incomingAdmission: () => ({eligibility: eligibilityDecision('READY')})} as any,
      projectCatalog: {value: {entities: [spec], projects: [], folders: [], revision: '1', checkedAt: '', error: ''}} as any,
      chatDelta: {page: (_id: string, _w: any, msgs: any[]) => ({messages: msgs, delta: false, version: 'v1'})} as any,
      cfg: {work: dir, runtime: dir, projects: projectsRoot, userRoot: dir, cache: dir, kit: dir, testMode: true} as any,
    });
    ctx.sessions = createSessionProjector(ctx);

    // 115-V2-P2-01: Two saves in the exact same millisecond must invalidate /tasks ETag
    const origNow = Date.now;
    Date.now = () => 1796200000000;
    try {
      const w = ownerTasks.create(conv.id, 'k-same-ms', 'One', 'Goal');
      const r1 = fakeHttpPair(`/api/conversations/${conv.id}/tasks`);
      await handleConversationReadRoute(r1.req, r1.res, r1.url, ['api', 'conversations', conv.id, 'tasks'], store.get(conv.id), ctx);
      assert.equal(r1.status(), 200);
      assert.equal(r1.json().tasks[0].title, 'One');

      mail.save({...mail.get(w.id), title: 'Two', updatedAt: 1796200000000});
      const r2 = fakeHttpPair(`/api/conversations/${conv.id}/tasks`, r1.etag());
      await handleConversationReadRoute(r2.req, r2.res, r2.url, ['api', 'conversations', conv.id, 'tasks'], store.get(conv.id), ctx);
      assert.equal(r2.status(), 200);
      assert.equal(r2.json().tasks[0].title, 'Two');
    } finally {
      Date.now = origNow;
    }

    // 115-V2-P2-05 (Direction 1): sessions (A: idle) -> ?view=chat (B: reconciling/needs_check) -> sessions (A: idle) MUST bust ETag!
    const s1 = fakeHttpPair('/api/sessions');
    await handleManagerReadRoute(s1.req, s1.res, s1.url, ['api', 'sessions'], ctx);
    assert.equal(s1.status(), 200);
    const obs1 = s1.json().currentSessions.find((s: any) => s.identity.conversationId === conv.id);
    assert.ok(obs1, 'entity session must be projected by /api/sessions');
    assert.equal(obs1.laneView?.runState, 'idle');

    // Change state -> read via ?view=chat
    store.update(conv.id, {status: 'reconciling'});
    const c2 = fakeHttpPair(`/api/conversations/${conv.id}?view=chat`);
    await handleConversationReadRoute(c2.req, c2.res, c2.url, ['api', 'conversations', conv.id], store.get(conv.id), ctx);
    assert.equal(c2.status(), 200);
    const obs2 = c2.json().currentSession;
    assert.equal(obs2.laneView?.runState, 'needs_check');
    assert.ok(obs2.observationOrder.sequence > obs1.observationOrder.sequence);

    // Revert state back to idle -> conditional GET /sessions with s1 ETag MUST return 200 with fresh higher seq!
    store.update(conv.id, {status: 'idle'});
    const s3 = fakeHttpPair('/api/sessions', s1.etag());
    await handleManagerReadRoute(s3.req, s3.res, s3.url, ['api', 'sessions'], ctx);
    assert.equal(s3.status(), 200, 'ABA transition must bust old /sessions ETag instead of returning stale sequence via 304');
    const obs3 = s3.json().currentSessions.find((s: any) => s.identity.conversationId === conv.id);
    assert.equal(obs3.laneView?.runState, 'idle');
    assert.ok(obs3.observationOrder.sequence > obs2.observationOrder.sequence);
    assert.equal(latestCurrentObservation([obs3, obs2])?.laneView?.runState, 'idle');

    // Steady-state unchanged GET /sessions with s3 ETag still returns 304
    const s4 = fakeHttpPair('/api/sessions', s3.etag());
    await handleManagerReadRoute(s4.req, s4.res, s4.url, ['api', 'sessions'], ctx);
    assert.equal(s4.status(), 304);

    // 115-V2-P2-05 (Direction 2): ?view=chat (A: idle) -> sessions (B: reconciling/needs_check) -> ?view=chat (A: idle) MUST bust ETag!
    const vc1 = fakeHttpPair(`/api/conversations/${conv.id}?view=chat`);
    await handleConversationReadRoute(vc1.req, vc1.res, vc1.url, ['api', 'conversations', conv.id], store.get(conv.id), ctx);
    assert.equal(vc1.status(), 200);

    store.update(conv.id, {status: 'reconciling'});
    const sb2 = fakeHttpPair('/api/sessions');
    await handleManagerReadRoute(sb2.req, sb2.res, sb2.url, ['api', 'sessions'], ctx);
    assert.equal(sb2.status(), 200);
    const obsb2 = sb2.json().currentSessions.find((s: any) => s.identity.conversationId === conv.id);
    assert.equal(obsb2.laneView?.runState, 'needs_check');

    store.update(conv.id, {status: 'idle'});
    const vc3 = fakeHttpPair(`/api/conversations/${conv.id}?view=chat`, vc1.etag());
    await handleConversationReadRoute(vc3.req, vc3.res, vc3.url, ['api', 'conversations', conv.id], store.get(conv.id), ctx);
    assert.equal(vc3.status(), 200, 'ABA transition must bust old ?view=chat ETag instead of returning stale sequence via 304');
    const obsvc3 = vc3.json().currentSession;
    assert.equal(obsvc3.laneView?.runState, 'idle');
    assert.ok(obsvc3.observationOrder.sequence > obsb2.observationOrder.sequence);
    assert.equal(latestCurrentObservation([obsvc3, obsb2])?.laneView?.runState, 'idle');

    // Steady-state unchanged ?view=chat with vc3 ETag still returns 304
    const vc4 = fakeHttpPair(`/api/conversations/${conv.id}?view=chat`, vc3.etag());
    await handleConversationReadRoute(vc4.req, vc4.res, vc4.url, ['api', 'conversations', conv.id], store.get(conv.id), ctx);
    assert.equal(vc4.status(), 304);

    // 115-V3-P2-01: Second conversation of the same entity must NOT collide with primary /sessions _semanticVersion
    const conv2 = store.create({
      title: 'AbaChatSecondary',
      project: projectId,
      entity: 'AbaEntity',
      entityId,
      engine: 'codex',
      profile: '.codex',
      nativeId: 'sess-aba-2',
      cwd: dir,
    });
    const primSess = fakeHttpPair('/api/sessions');
    await handleManagerReadRoute(primSess.req, primSess.res, primSess.url, ['api', 'sessions'], ctx);
    assert.equal(primSess.status(), 200);
    const primChat2 = fakeHttpPair(`/api/conversations/${conv2.id}?view=chat`);
    await handleConversationReadRoute(primChat2.req, primChat2.res, primChat2.url, ['api', 'conversations', conv2.id], store.get(conv2.id), ctx);
    assert.equal(primChat2.status(), 200);

    // 4 alternating requests across /sessions (conv1) and ?view=chat (conv2) on quiet DB MUST all return 304!
    for (let i = 0; i < 2; i++) {
      const altSess = fakeHttpPair('/api/sessions', primSess.etag());
      await handleManagerReadRoute(altSess.req, altSess.res, altSess.url, ['api', 'sessions'], ctx);
      assert.equal(altSess.status(), 304, `alternating /sessions #${i + 1} must stay 304`);
      const altChat2 = fakeHttpPair(`/api/conversations/${conv2.id}?view=chat`, primChat2.etag());
      await handleConversationReadRoute(altChat2.req, altChat2.res, altChat2.url, ['api', 'conversations', conv2.id], store.get(conv2.id), ctx);
      assert.equal(altChat2.status(), 304, `alternating ?view=chat(conv2) #${i + 1} must stay 304`);
    }
  } finally {
    insights?.close();
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('115-V3-P1-01: in-place source_truncated + refill rejects partial archive, accepts full archive, and validates pre-mutation full-range digest', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq115-v3-p1-01-'));
  try {
    const source = path.join(dir, 'source');
    const base = path.join(source, 'sessions');
    fs.mkdirSync(base, {recursive: true});

    const id = '66666666-6666-4666-8666-666666666666';
    const file = path.join(base, `rollout-2026-12-02-${id}.jsonl`);
    const headerLine = JSON.stringify({type: 'session_meta', payload: {id, cwd: dir, pad: 'h'.repeat(120)}}) + '\n';
    const oldBody =
      JSON.stringify({type: 'response_item', payload: {type: 'message', role: 'user', text: 'OLD_MARKER_ONE_' + 'x'.repeat(110)}}) + '\n' +
      JSON.stringify({type: 'response_item', payload: {type: 'message', role: 'assistant', text: 'OLD_MARKER_TWO_' + 'y'.repeat(110)}}) + '\n';
    const originalBytes = Buffer.from(headerLine + oldBody, 'utf8');
    const headerBuf = Buffer.from(headerLine, 'utf8');
    fs.writeFileSync(file, originalBytes);
    const origStat = fs.statSync(file, {bigint: true});

    // Truncate in-place to 0 (same inode/birthtime!) and refill with SAME header + DIFFERENT messages longer than original
    const newBody =
      JSON.stringify({type: 'response_item', payload: {type: 'message', role: 'user', text: 'NEW_DIFFERENT_ONE_' + 'a'.repeat(180)}}) + '\n' +
      JSON.stringify({type: 'response_item', payload: {type: 'message', role: 'assistant', text: 'NEW_DIFFERENT_TWO_' + 'b'.repeat(180)}}) + '\n';
    const refilledBytes = Buffer.from(headerLine + newBody, 'utf8');
    assert.ok(refilledBytes.length > originalBytes.length);
    const fd = fs.openSync(file, 'r+');
    try {
      fs.ftruncateSync(fd, 0);
      fs.writeSync(fd, refilledBytes, 0, refilledBytes.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    const afterStat = fs.statSync(file, {bigint: true});
    assert.equal(String(afterStat.ino), String(origStat.ino), 'in-place truncate+refill preserves inode');

    const headerAnchor = {offset: 0, bytes: headerBuf.length, sha256: sha(headerBuf)};
    const makeDb = (opts: {confirmedBytes: number; exactFullSnapshot?: boolean}) => {
      const db = new DatabaseSync(':memory:');
      db.exec(`
        CREATE TABLE harness_store_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE harness_native_sources(id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE history_native_archives(source_id TEXT NOT NULL, generation TEXT NOT NULL, confirmed_bytes INTEGER NOT NULL);
        CREATE TABLE history_artifacts(namespace TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, metadata_json TEXT NOT NULL);
      `);
      db.prepare('INSERT INTO harness_store_meta VALUES(?,?)').run(
        'native_source_roots',
        JSON.stringify({version: 1, approvedRoots: {r1: base}}),
      );
      const snapRef = opts.exactFullSnapshot ? {namespace: 'native:codex:.codex:originals', id: 'snap-full'} : undefined;
      if (snapRef) {
        db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)').run(
          snapRef.namespace,
          snapRef.id,
          'native_original',
          JSON.stringify({
            coverage: 'exact_copied_file',
            nativeSnapshot: {
              engine: 'codex',
              profile: '.codex',
              sessionId: id,
              sourcePath: file,
              sourceBytes: originalBytes.length,
              sha256: sha(originalBytes),
            },
          }),
        );
      }
      db.prepare('INSERT INTO harness_native_sources VALUES(?,?)').run(
        'src-trunc',
        JSON.stringify({
          id: 'src-trunc',
          rootId: 'r1',
          relativePath: path.basename(file),
          status: 'unknown',
          unknown: {code: 'source_truncated', at: '2026-12-02T02:00:00.000Z'},
          generation: 'gen-trunc',
          identity: {engine: 'codex', profile: '.codex', sessionId: id},
          fileIdentity: {dev: String(origStat.dev), ino: String(origStat.ino), birthtimeNs: String(origStat.birthtimeNs)},
          cursor: {offset: headerBuf.length, nextOrdinal: 2, header: headerAnchor, boundary: headerAnchor},
          bootstrap: {cutoff: originalBytes.length},
          ...(snapRef ? {snapshotArtifact: snapRef} : {}),
        }),
      );
      db.prepare('INSERT INTO history_native_archives VALUES(?,?,?)').run('src-trunc', 'gen-trunc', opts.confirmedBytes);
      return db;
    };

    const conv = {id: 'c-trunc', engine: 'codex', profile: '.codex', nativeId: id} as any;
    const srcProfile = {id: '.codex', engine: 'codex', path: source} as any;

    // Case 1: Partial archive (header only) + in-place truncate & refill -> MUST FAIL CLOSED!
    const dbPartial = makeDb({confirmedBytes: headerBuf.length});
    const reqsPartial = nativeBackupRequirements(dbPartial);
    assert.equal(reqsPartial.length, 1);
    assert.equal(reqsPartial[0].mutationProofRequired, 'source_truncated');
    await assert.rejects(
      () => backupLocalNative(conv, srcProfile, {id: '.codex', engine: 'codex', path: path.join(dir, 'tgt-partial')} as any, path.join(dir, 'work-partial'), {requirements: reqsPartial}),
      /unrecoverable after source_truncated/i,
    );
    dbPartial.close();

    // Case 2: Full archive coverage (100% of originalBytes) -> cleanly skipped, backupLocalNative SUCCEEDS on new refilled file!
    const dbFull = makeDb({confirmedBytes: originalBytes.length});
    dbFull.prepare("UPDATE harness_native_sources SET data = json_set(data, '$.cursor.offset', ?) WHERE id='src-trunc'").run(originalBytes.length);
    const reqsFull = nativeBackupRequirements(dbFull);
    assert.equal(reqsFull.length, 0, 'Fully archived truncated source must be skipped cleanly');
    const fullReceipt = await backupLocalNative(conv, srcProfile, {id: '.codex', engine: 'codex', path: path.join(dir, 'tgt-full')} as any, path.join(dir, 'work-full'), {requirements: reqsFull});
    assert.equal(fullReceipt.bytes, refilledBytes.length);
    dbFull.close();

    // Case 3: Partial archive WITH pre-truncation full-range snapshotIdentity digest:
    // 3a) Refilled with DIFFERENT body -> MUST REJECT (digest differs)!
    const dbDigest = makeDb({confirmedBytes: headerBuf.length, exactFullSnapshot: true});
    const reqsDigest = nativeBackupRequirements(dbDigest);
    assert.equal(reqsDigest.length, 1);
    assert.ok(reqsDigest[0].snapshotIdentity);
    assert.equal(reqsDigest[0].mutationProofRequired, 'source_truncated');
    await assert.rejects(
      () => backupLocalNative(conv, srcProfile, {id: '.codex', engine: 'codex', path: path.join(dir, 'tgt-dig-bad')} as any, path.join(dir, 'work-dig-bad'), {requirements: reqsDigest}),
      /full-range digest differs/i,
    );

    // 3b) File restored to EXACT original bytes (+ optional appended record) -> MUST PASS!
    const extraLine = JSON.stringify({type: 'response_item', payload: {type: 'message', role: 'user', text: 'APPENDED_OK'}}) + '\n';
    const restoredBytes = Buffer.concat([originalBytes, Buffer.from(extraLine, 'utf8')]);
    const fd2 = fs.openSync(file, 'r+');
    try {
      fs.ftruncateSync(fd2, 0);
      fs.writeSync(fd2, restoredBytes, 0, restoredBytes.length, 0);
    } finally {
      fs.closeSync(fd2);
    }
    const okReceipt = await backupLocalNative(conv, srcProfile, {id: '.codex', engine: 'codex', path: path.join(dir, 'tgt-dig-ok')} as any, path.join(dir, 'work-dig-ok'), {requirements: reqsDigest});
    assert.equal(okReceipt.bytes, restoredBytes.length);
    dbDigest.close();
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('115-V3-P2-02: streaming draft updates perform 0 message_journal scans while external Store edits/deletes still invalidate search', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq115-v3-p2-02-'));
  const dbPath = path.join(dir, 'workspace.sqlite');
  const store = new Store(dbPath);
  let store2: Store | undefined;
  let insights: WorkspaceInsights | undefined;
  try {
    const mail = new WorkspaceMail(store);
    insights = new WorkspaceInsights(store, mail, path.join(dir, 'search.sqlite'));
    const conv = store.create({title: 'StreamZeroScan', engine: 'codex', profile: '.codex', cwd: dir});
    store.enqueue(conv.id, 'msg-base-01', 'durable_alpha_original', [], {role: 'user'});
    store.patchMessage('msg-base-01', {status: 'completed'});
    store.enqueue(conv.id, 'msg-base-02', 'durable_beta_removable', [], {role: 'user'});
    store.patchMessage('msg-base-02', {status: 'completed'});
    insights.syncSearch();

    // Fragment #1 creates draft row; sync once
    store.reply(conv.id, 'msg-stream-01', 'chunk_1_tok', 'streaming', {nativeTurnId: 't-s'}, {draft: true});
    insights.syncSearch();

    // Stream 8 consecutive draft updates -> 0 message_journal queries & 0 searchDb writes, while HTTP messages:<chat> rev still advances!
    const revBefore = Number(historyRevision(store.db, conv.id).find((r: any) => r.scope === 'messages:' + conv.id)?.revision ?? 0);
    const writesBefore = (insights.searchDb.prepare('SELECT total_changes() AS n').get() as any).n;
    let journalQueries = 0;
    const origPrepare = store.db.prepare.bind(store.db);
    for (let i = 2; i <= 9; i++) {
      store.reply(conv.id, 'msg-stream-01', `chunk_${i}_tok`, 'streaming', {nativeTurnId: 't-s'}, {draft: true});
      (store.db as any).prepare = (sql: string) => {
        if (sql.includes('FROM message_journal')) journalQueries++;
        return origPrepare(sql);
      };
      try {
        insights.syncSearch();
      } finally {
        (store.db as any).prepare = origPrepare;
      }
    }
    const revAfter = Number(historyRevision(store.db, conv.id).find((r: any) => r.scope === 'messages:' + conv.id)?.revision ?? 0);
    assert.ok(revAfter >= revBefore + 8, 'messages:<chat> HTTP revision must still advance on streaming deltas');
    assert.equal(journalQueries, 0, '8 consecutive streaming draft updates must trigger 0 message_journal scans');
    assert.equal((insights.searchDb.prepare('SELECT total_changes() AS n').get() as any).n, writesBefore, '0 searchDb writes during streaming');

    // Final commit indexes immediately
    store.reply(conv.id, 'msg-stream-01', 'settled_final_gamma_tok', 'completed', {nativeTurnId: 't-s'});
    insights.syncSearch();
    assert.equal(insights.search('settled_final_gamma_tok').length, 1);

    // External Store instance edits msg-base-01 in-place and deletes msg-base-02 -> SearchIndex detects both!
    store2 = new Store(dbPath);
    store2.patchMessage('msg-base-01', {text: 'durable_alpha_edited_ext'});
    store2.db.prepare('DELETE FROM message_journal WHERE id=?').run('msg-base-02');
    insights.syncSearch();
    assert.equal(insights.search('durable_alpha_edited_ext').length, 1);
    assert.equal(insights.search('durable_alpha_original').length, 0);
    assert.equal(insights.search('durable_beta_removable').length, 0);
  } finally {
    store2?.close();
    insights?.close();
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('115-V4-P1-01: registering physical successor via observeActive/observeManaged preserves unarchived predecessor gap and allows fully archived predecessor', async () => {
  for (const mode of ['observeActive', 'observeManaged'] as const) {
    for (const fullImport of [false, true]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `seq115-v4-p1-01-${mode}-${fullImport ? 'full' : 'partial'}-`));
      const dataDir = path.join(dir, 'data');
      const userRoot = path.join(dir, 'home');
      const cwd = path.join(dir, 'cwd');
      const profile = '.codex-v4';
      const sessionId = '77777777-7777-4777-8777-777777777777';
      const projectId = '88888888-8888-4888-8888-888888888888';
      const entityId = '99999999-9999-4999-8999-999999999999';
      const convId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const nativeRoot = path.join(userRoot, profile, 'sessions');
      const sourceFile = path.join(nativeRoot, `rollout-2026-12-02T01-00-00-${sessionId}.jsonl`);
      const charter = path.join(dir, 'projects', 'P', 'Entities', 'Lane.md');
      const runsDir = path.join(userRoot, 'AppData', 'Local', 'AIEntityLauncher', sha(Buffer.from(charter.toLowerCase())).toUpperCase().slice(0, 24), 'runs');
      const runId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const runFile = path.join(runsDir, `20261202-010000-000-${runId}.json`);
      fs.mkdirSync(dataDir, {recursive: true});
      fs.mkdirSync(nativeRoot, {recursive: true});
      fs.mkdirSync(cwd, {recursive: true});
      fs.mkdirSync(path.dirname(charter), {recursive: true});
      fs.mkdirSync(runsDir, {recursive: true});
      fs.writeFileSync(charter, `---\nentity: Lane\nproject: P\nworkdir: ${cwd}\nengine: codex\ncodex_session_id: ${sessionId}\ncodex_home_profile: ${profile}\n---\n`);

      const headerLine = JSON.stringify({type: 'session_meta', payload: {id: sessionId, cwd, source: 'cli'}}) + '\n';
      const msg = (role: string, text: string) =>
        JSON.stringify({type: 'response_item', timestamp: '2026-12-02T01:00:00Z', payload: {type: 'message', role, content: [{type: role === 'user' ? 'input_text' : 'output_text', text}]}}) + '\n';
      const initialContent = headerLine + msg('user', 'V4_OLD_ONE') + msg('assistant', 'V4_OLD_TWO');
      fs.writeFileSync(sourceFile, initialContent);

      const run = {
        Version: 3,
        WorkspaceVersion: 1,
        WorkspaceConversationId: convId,
        Bound: true,
        NoTranscript: false,
        RunId: runId,
        RunFile: runFile,
        Engine: 'codex',
        Profile: profile,
        SessionId: sessionId,
        ExpectedSessionId: sessionId,
        Charter: charter,
        Workdir: cwd,
        UserRoot: userRoot,
        Entity: 'Lane',
        Project: 'P',
        Transcript: sourceFile,
        StartedUtc: '2026-12-02T01:00:00Z',
      };
      fs.writeFileSync(runFile, JSON.stringify(run));

      const store = new Store(path.join(dataDir, 'workspace.sqlite'), {sqliteStorageWrites: true});
      const observer = new NativeBootstrap(store.canonical.history, dataDir);
      try {
        store.canonical.history.project({projectId, name: 'P', description: '', manifestRevision: '1', manifestSource: 'test', manifestSourceHash: null});
        const binding = {engine: 'codex', profile, sessionId};
        const spec: any = {project: projectId, entity: 'Lane', title: 'Lane', id: entityId, cwd, charter};
        const request: any = {userRoot, spec, active: {engine: 'codex', profile, sessionId, model: 'test', runId, pid: 100, runFile, startedAt: run.StartedUtc}};
        const managedProof: any = {userRoot, spec, conversationId: convId, runFile, nativePath: sourceFile, nativeSessionId: sessionId, engine: 'codex', profile};

        const observeOnce = () =>
          mode === 'observeActive'
            ? observer.observeActive(binding, async () => request)
            : observer.observeManaged(binding, managedProof);

        // Initial bootstrap observes full initialContent (cutoff = initialContent.length, cursor = headerLine.length)
        await observeOnce();
        if (fullImport) {
          await observer.refreshRegistered([binding]);
        }
        const oldSource = registeredNativeSource(store.canonical.history, binding)!;
        assert.ok(oldSource);

        // Replace physical file with shorter new version (different inode!)
        fs.renameSync(sourceFile, sourceFile + '.gone');
        fs.unlinkSync(sourceFile + '.gone');
        const replacementContent = headerLine + msg('user', 'V4_NEW_SHORT');
        fs.writeFileSync(sourceFile, replacementContent);

        // Register successor via observeActive/observeManaged -> oldSource gets supersededBy!
        await observeOnce();
        const newSource = registeredNativeSource(store.canonical.history, binding)!;
        assert.notEqual(newSource.id, oldSource.id);
        const oldRow = JSON.parse((store.db.prepare('SELECT data FROM harness_native_sources WHERE id=?').get(oldSource.id) as any).data);
        assert.equal(oldRow.supersededBy, newSource.id);

        const reqs = nativeBackupRequirements(store.db);
        const conv = {id: convId, engine: 'codex', profile, nativeId: sessionId} as any;
        const srcProfile = {id: profile, engine: 'codex', path: path.join(userRoot, profile)} as any;
        const tgtProfile = {id: profile, engine: 'codex', path: path.join(dir, 'backup-target')} as any;
        if (!fullImport) {
          // Partial predecessor MUST remain in requirements and cause backupLocalNative to fail closed!
          assert.ok(reqs.some((r) => r.bytes === Buffer.byteLength(initialContent) && r.superseded === true));
          await assert.rejects(
            () => backupLocalNative(conv, srcProfile, tgtProfile, path.join(dir, 'work'), {requirements: reqs}),
            /identity\/bytes differ|unrecoverable/i,
          );
        } else {
          // Fully archived predecessor is cleanly covered -> only replacement file required -> succeeds!
          assert.equal(reqs.length, 1);
          assert.equal(reqs[0].bytes, Buffer.byteLength(replacementContent));
          const receipt = await backupLocalNative(conv, srcProfile, tgtProfile, path.join(dir, 'work'), {requirements: reqs});
          assert.equal(receipt.bytes, Buffer.byteLength(replacementContent));
        }
      } finally {
        await observer.close();
        store.close();
        fs.rmSync(dir, {recursive: true, force: true});
      }
    }
  }
});

test('115-V4-P1-02: truncating source exactly down to cursor preserves observed high-water bound and latches source_truncated', async () => {
  for (const fullImport of [false, true]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `seq115-v4-p1-02-${fullImport ? 'full' : 'partial'}-`));
    const dataDir = path.join(dir, 'data');
    const userRoot = path.join(dir, 'home');
    const cwd = path.join(dir, 'cwd');
    const profile = '.codex-v4t';
    const sessionId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const projectId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const entityId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const nativeRoot = path.join(userRoot, profile, 'sessions');
    const sourceFile = path.join(nativeRoot, `rollout-2026-12-02T01-00-00-${sessionId}.jsonl`);
    const charter = path.join(dir, 'projects', 'P', 'Entities', 'Lane.md');
    const runsDir = path.join(userRoot, 'AppData', 'Local', 'AIEntityLauncher', sha(Buffer.from(charter.toLowerCase())).toUpperCase().slice(0, 24), 'runs');
    const runId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const runFile = path.join(runsDir, `20261202-010000-000-${runId}.json`);
    fs.mkdirSync(dataDir, {recursive: true});
    fs.mkdirSync(nativeRoot, {recursive: true});
    fs.mkdirSync(cwd, {recursive: true});
    fs.mkdirSync(path.dirname(charter), {recursive: true});
    fs.mkdirSync(runsDir, {recursive: true});
    fs.writeFileSync(charter, `---\nentity: Lane\nproject: P\nworkdir: ${cwd}\nengine: codex\ncodex_session_id: ${sessionId}\ncodex_home_profile: ${profile}\n---\n`);

    const headerLine = JSON.stringify({type: 'session_meta', payload: {id: sessionId, cwd, source: 'cli'}}) + '\n';
    const msg = (role: string, text: string) =>
      JSON.stringify({type: 'response_item', timestamp: '2026-12-02T01:00:00Z', payload: {type: 'message', role, content: [{type: role === 'user' ? 'input_text' : 'output_text', text}]}}) + '\n';
    fs.writeFileSync(sourceFile, headerLine);

    const run = {
      Version: 3,
      Bound: true,
      NoTranscript: false,
      RunId: runId,
      RunFile: runFile,
      Engine: 'codex',
      Profile: profile,
      SessionId: sessionId,
      ExpectedSessionId: sessionId,
      Charter: charter,
      Workdir: cwd,
      UserRoot: userRoot,
      Entity: 'Lane',
      Project: 'P',
      Transcript: sourceFile,
      StartedUtc: '2026-12-02T01:00:00Z',
    };
    fs.writeFileSync(runFile, JSON.stringify(run));

    const store = new Store(path.join(dataDir, 'workspace.sqlite'), {sqliteStorageWrites: true});
    const observer = new NativeBootstrap(store.canonical.history, dataDir);
    try {
      store.canonical.history.project({projectId, name: 'P', description: '', manifestRevision: '1', manifestSource: 'test', manifestSourceHash: null});
      const binding = {engine: 'codex', profile, sessionId};
      const spec: any = {project: projectId, entity: 'Lane', title: 'Lane', id: entityId, cwd, charter};
      const request: any = {userRoot, spec, active: {engine: 'codex', profile, sessionId, model: 'test', runId, pid: 100, runFile, startedAt: run.StartedUtc}};

      // 1) Bootstrap with header only (cursor = headerLen, cutoff = headerLen)
      await observer.observeActive(binding, async () => request);
      const src = registeredNativeSource(store.canonical.history, binding)!;
      const roots = JSON.parse((store.db.prepare("SELECT value FROM harness_store_meta WHERE key='native_source_roots'").get() as any).value).approvedRoots;
      const reader = new NativeIncremental(store.canonical.history, {approvedRoots: roots, artifactRoot: path.join(dataDir, 'native-append-artifacts')});

      // 2) Append 2 messages -> observe records high-water bound = fullLen
      const fullContent = headerLine + msg('user', 'TRUNC_MARKER_1') + msg('assistant', 'TRUNC_MARKER_2');
      fs.appendFileSync(sourceFile, msg('user', 'TRUNC_MARKER_1') + msg('assistant', 'TRUNC_MARKER_2'));
      const obsFull = reader.observe(src.id)!;
      assert.equal(obsFull.status, 'ready');
      assert.equal(obsFull.observation?.bytes, Buffer.byteLength(fullContent));
      assert.equal(obsFull.observation?.maxBytes, Buffer.byteLength(fullContent));

      if (fullImport) {
        await observer.refreshRegistered([binding]);
      }

      // 3) Truncate in-place EXACTLY down to headerLine.length (exact cursor in partial case!)
      const fd = fs.openSync(sourceFile, 'r+');
      try {
        fs.ftruncateSync(fd, Buffer.byteLength(headerLine));
      } finally {
        fs.closeSync(fd);
      }
      const obsAfter = reader.observe(src.id)!;
      assert.equal(obsAfter.status, 'unknown', 'truncation down to cursor must latch unknown/source_truncated');
      assert.equal(obsAfter.unknown?.code, 'source_truncated');
      assert.equal(obsAfter.observation?.maxBytes, Buffer.byteLength(fullContent), 'high-water maxBytes must never shrink');

      const reqs = nativeBackupRequirements(store.db);
      const conv = {id: 'c-v4-trunc', engine: 'codex', profile, nativeId: sessionId} as any;
      const srcProfile = {id: profile, engine: 'codex', path: path.join(userRoot, profile)} as any;
      const tgtProfile = {id: profile, engine: 'codex', path: path.join(dir, 'backup-target')} as any;

      if (!fullImport) {
        assert.equal(reqs.length, 1);
        assert.equal(reqs[0].bytes, Buffer.byteLength(fullContent));
        assert.equal(reqs[0].mutationProofRequired, 'source_truncated');
        await assert.rejects(
          () => backupLocalNative(conv, srcProfile, tgtProfile, path.join(dir, 'work'), {requirements: reqs}),
          /identity\/bytes differ|unrecoverable/i,
        );
      } else {
        assert.equal(reqs.length, 0, 'full archive before truncation covers entire 596-byte bound');
        const receipt = await backupLocalNative(conv, srcProfile, tgtProfile, path.join(dir, 'work'), {requirements: reqs});
        assert.equal(receipt.bytes, Buffer.byteLength(headerLine));
      }
    } finally {
      await observer.close();
      store.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  }
});

test('115-V5-P1-01: partial refresh (record_exceeds_request_budget & last_line_incomplete) persists observed high-water bound without advancing cursor', async () => {
  for (const kind of ['record_exceeds_request_budget', 'last_line_incomplete_partial', 'last_line_incomplete_completed'] as const) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `seq115-v5-p1-01-${kind}-`));
    const dataDir = path.join(dir, 'data');
    const userRoot = path.join(dir, 'home');
    const cwd = path.join(dir, 'cwd');
    const profile = '.codex-v5';
    const sessionId = '12121212-1212-4121-8121-121212121212';
    const projectId = '34343434-3434-4343-8343-343434343434';
    const entityId = '56565656-5656-4565-8565-565656565656';
    const nativeRoot = path.join(userRoot, profile, 'sessions');
    const sourceFile = path.join(nativeRoot, `rollout-2026-12-02T01-00-00-${sessionId}.jsonl`);
    const charter = path.join(dir, 'projects', 'P', 'Entities', 'Lane.md');
    const runsDir = path.join(userRoot, 'AppData', 'Local', 'AIEntityLauncher', sha(Buffer.from(charter.toLowerCase())).toUpperCase().slice(0, 24), 'runs');
    const runId = '78787878-7878-4787-8787-787878787878';
    const runFile = path.join(runsDir, `20261202-010000-000-${runId}.json`);
    fs.mkdirSync(dataDir, {recursive: true});
    fs.mkdirSync(nativeRoot, {recursive: true});
    fs.mkdirSync(cwd, {recursive: true});
    fs.mkdirSync(path.dirname(charter), {recursive: true});
    fs.mkdirSync(runsDir, {recursive: true});
    fs.writeFileSync(charter, `---\nentity: Lane\nproject: P\nworkdir: ${cwd}\nengine: codex\ncodex_session_id: ${sessionId}\ncodex_home_profile: ${profile}\n---\n`);

    const headerLine = JSON.stringify({type: 'session_meta', payload: {id: sessionId, cwd, source: 'cli'}}) + '\n';
    const headerLen = Buffer.byteLength(headerLine);
    fs.writeFileSync(sourceFile, headerLine);

    const run = {
      Version: 3,
      Bound: true,
      NoTranscript: false,
      RunId: runId,
      RunFile: runFile,
      Engine: 'codex',
      Profile: profile,
      SessionId: sessionId,
      ExpectedSessionId: sessionId,
      Charter: charter,
      Workdir: cwd,
      UserRoot: userRoot,
      Entity: 'Lane',
      Project: 'P',
      Transcript: sourceFile,
      StartedUtc: '2026-12-02T01:00:00Z',
    };
    fs.writeFileSync(runFile, JSON.stringify(run));

    const store = new Store(path.join(dataDir, 'workspace.sqlite'), {sqliteStorageWrites: true});
    const observer = new NativeBootstrap(store.canonical.history, dataDir);
    try {
      store.canonical.history.project({projectId, name: 'P', description: '', manifestRevision: '1', manifestSource: 'test', manifestSourceHash: null});
      const binding = {engine: 'codex', profile, sessionId};
      const spec: any = {project: projectId, entity: 'Lane', title: 'Lane', id: entityId, cwd, charter};
      const request: any = {userRoot, spec, active: {engine: 'codex', profile, sessionId, model: 'test', runId, pid: 100, runFile, startedAt: run.StartedUtc}};

      // 1) Initial bootstrap with header only (cursor = headerLen, maxBytes = headerLen)
      await observer.observeActive(binding, async () => request);
      const src = registeredNativeSource(store.canonical.history, binding)!;
      const roots = JSON.parse((store.db.prepare("SELECT value FROM harness_store_meta WHERE key='native_source_roots'").get() as any).value).approvedRoots;
      const reader = new NativeIncremental(store.canonical.history, {approvedRoots: roots, artifactRoot: path.join(dataDir, 'native-append-artifacts')});

      // 2) Append data that causes refresh() to return partial WITHOUT calling observeActive() again
      if (kind === 'record_exceeds_request_budget') {
        const hugeLine = JSON.stringify({type: 'response_item', timestamp: '2026-12-02T01:00:00Z', payload: {type: 'message', role: 'user', content: [{type: 'input_text', text: 'A'.repeat(16 * 1024 * 1024 + 4096)}]}}) + '\n';
        const secondLine = JSON.stringify({type: 'response_item', timestamp: '2026-12-02T01:00:01Z', payload: {type: 'message', role: 'assistant', content: [{type: 'output_text', text: 'V5_SECOND_MSG'}]}}) + '\n';
        fs.appendFileSync(sourceFile, hugeLine + secondLine);
        const expectedTotal = fs.statSync(sourceFile).size;
        const res = refreshBoundNative(store.canonical.history, dataDir, binding, true);
        assert.equal(res.status, 'partial');
        assert.equal(res.reason, 'record_exceeds_request_budget');
        const afterPartial = reader.get(src.id)!;
        assert.equal(afterPartial.cursor.offset, headerLen, 'cursor must NOT advance on partial read');
        assert.equal(afterPartial.observation?.maxBytes, expectedTotal, 'high-water maxBytes must persist on partial read');

        // Truncate back to cursor -> observe must latch source_truncated and backupLocalNative MUST reject!
        const fd = fs.openSync(sourceFile, 'r+');
        try { fs.ftruncateSync(fd, headerLen); } finally { fs.closeSync(fd); }
        const afterTrunc = reader.observe(src.id)!;
        assert.equal(afterTrunc.status, 'unknown');
        assert.equal(afterTrunc.unknown?.code, 'source_truncated');
        const reqs = nativeBackupRequirements(store.db);
        assert.equal(reqs.length, 1);
        assert.equal(reqs[0].bytes, expectedTotal);
        await assert.rejects(
          () => backupLocalNative(
            {id: 'c-v5-huge', engine: 'codex', profile, nativeId: sessionId} as any,
            {id: profile, engine: 'codex', path: path.join(userRoot, profile)} as any,
            {id: profile, engine: 'codex', path: path.join(dir, 'tgt')} as any,
            path.join(dir, 'work'),
            {requirements: reqs},
          ),
          /identity\/bytes differ|unrecoverable/i,
        );
      } else {
        const incompleteLine = JSON.stringify({type: 'response_item', timestamp: '2026-12-02T01:00:00Z', payload: {type: 'message', role: 'user', content: [{type: 'input_text', text: 'V5_INCOMPLETE_LINE_MARKER'}]}});
        fs.appendFileSync(sourceFile, incompleteLine); // deliberately NO trailing \n!
        const incompleteTotal = fs.statSync(sourceFile).size;
        await observer.refreshRegistered([binding]);
        const afterPartial = reader.get(src.id)!;
        assert.equal(afterPartial.cursor.offset, headerLen, 'cursor must NOT advance on last_line_incomplete');
        assert.equal(afterPartial.observation?.maxBytes, incompleteTotal, 'high-water maxBytes must persist on last_line_incomplete');

        if (kind === 'last_line_incomplete_completed') {
          // Control: complete the newline, let refreshRegistered import 100%, then truncate -> backup MUST succeed!
          fs.appendFileSync(sourceFile, '\n');
          await observer.refreshRegistered([binding]);
          assert.equal(reader.get(src.id)!.cursor.offset, incompleteTotal + 1);
        }

        const fd = fs.openSync(sourceFile, 'r+');
        try { fs.ftruncateSync(fd, headerLen); } finally { fs.closeSync(fd); }
        const afterTrunc = reader.observe(src.id)!;
        assert.equal(afterTrunc.status, 'unknown');
        assert.equal(afterTrunc.unknown?.code, 'source_truncated');

        const reqs = nativeBackupRequirements(store.db);
        const conv = {id: 'c-v5-inc', engine: 'codex', profile, nativeId: sessionId} as any;
        const srcProfile = {id: profile, engine: 'codex', path: path.join(userRoot, profile)} as any;
        const tgtProfile = {id: profile, engine: 'codex', path: path.join(dir, 'tgt')} as any;
        if (kind === 'last_line_incomplete_partial') {
          assert.equal(reqs.length, 1);
          assert.equal(reqs[0].bytes, incompleteTotal);
          await assert.rejects(
            () => backupLocalNative(conv, srcProfile, tgtProfile, path.join(dir, 'work'), {requirements: reqs}),
            /identity\/bytes differ|unrecoverable/i,
          );
        } else {
          assert.equal(reqs.length, 0, 'completed import before truncation must be fully covered');
          const receipt = await backupLocalNative(conv, srcProfile, tgtProfile, path.join(dir, 'work'), {requirements: reqs});
          assert.equal(receipt.bytes, headerLen);
        }
      }
    } finally {
      await observer.close();
      store.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  }
});

test('115-V6-P1-01: growth observed by second fstat in refresh() is persisted BEFORE busy archive lock returns limited', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seq115-v6-p1-01-'));
  const dataDir = path.join(dir, 'data');
  const userRoot = path.join(dir, 'home');
  const cwd = path.join(dir, 'cwd');
  const profile = '.codex-v6';
  const sessionId = '23232323-2323-4232-8232-232323232323';
  const projectId = '45454545-4545-4454-8454-454545454545';
  const entityId = '67676767-6767-4676-8676-676767676767';
  const nativeRoot = path.join(userRoot, profile, 'sessions');
  const sourceFile = path.join(nativeRoot, `rollout-2026-12-02T01-00-00-${sessionId}.jsonl`);
  const charter = path.join(dir, 'projects', 'P', 'Entities', 'Lane.md');
  const runsDir = path.join(userRoot, 'AppData', 'Local', 'AIEntityLauncher', sha(Buffer.from(charter.toLowerCase())).toUpperCase().slice(0, 24), 'runs');
  const runId = '89898989-8989-4898-8898-898989898989';
  const runFile = path.join(runsDir, `20261202-010000-000-${runId}.json`);
  fs.mkdirSync(dataDir, {recursive: true});
  fs.mkdirSync(nativeRoot, {recursive: true});
  fs.mkdirSync(cwd, {recursive: true});
  fs.mkdirSync(path.dirname(charter), {recursive: true});
  fs.mkdirSync(runsDir, {recursive: true});
  fs.writeFileSync(charter, `---\nentity: Lane\nproject: P\nworkdir: ${cwd}\nengine: codex\ncodex_session_id: ${sessionId}\ncodex_home_profile: ${profile}\n---\n`);

  const headerLine = JSON.stringify({type: 'session_meta', payload: {id: sessionId, cwd, source: 'cli'}}) + '\n';
  const msg1 = JSON.stringify({type: 'response_item', timestamp: '2026-12-02T01:00:00Z', payload: {type: 'message', role: 'user', content: [{type: 'input_text', text: 'V6_MSG_ONE'}]}}) + '\n';
  const msg2 = JSON.stringify({type: 'response_item', timestamp: '2026-12-02T01:00:01Z', payload: {type: 'message', role: 'assistant', content: [{type: 'output_text', text: 'V6_MSG_TWO'}]}}) + '\n';
  const headerLen = Buffer.byteLength(headerLine);
  const lenWith1 = headerLen + Buffer.byteLength(msg1);
  const lenWith2 = lenWith1 + Buffer.byteLength(msg2);
  fs.writeFileSync(sourceFile, headerLine);

  const run = {
    Version: 3,
    Bound: true,
    NoTranscript: false,
    RunId: runId,
    RunFile: runFile,
    Engine: 'codex',
    Profile: profile,
    SessionId: sessionId,
    ExpectedSessionId: sessionId,
    Charter: charter,
    Workdir: cwd,
    UserRoot: userRoot,
    Entity: 'Lane',
    Project: 'P',
    Transcript: sourceFile,
    StartedUtc: '2026-12-02T01:00:00Z',
  };
  fs.writeFileSync(runFile, JSON.stringify(run));

  const store = new Store(path.join(dataDir, 'workspace.sqlite'), {sqliteStorageWrites: true});
  const observer = new NativeBootstrap(store.canonical.history, dataDir);
  try {
    store.canonical.history.project({projectId, name: 'P', description: '', manifestRevision: '1', manifestSource: 'test', manifestSourceHash: null});
    const binding = {engine: 'codex', profile, sessionId};
    const spec: any = {project: projectId, entity: 'Lane', title: 'Lane', id: entityId, cwd, charter};
    const request: any = {userRoot, spec, active: {engine: 'codex', profile, sessionId, model: 'test', runId, pid: 100, runFile, startedAt: run.StartedUtc}};

    await observer.observeActive(binding, async () => request);
    const src = registeredNativeSource(store.canonical.history, binding)!;
    const arch = nativeArchiveForSource(store.db, src.id, src.generation || src.seedHash)!;
    assert.ok(arch);
    const roots = JSON.parse((store.db.prepare("SELECT value FROM harness_store_meta WHERE key='native_source_roots'").get() as any).value).approvedRoots;
    const reader = new NativeIncremental(store.canonical.history, {approvedRoots: roots, artifactRoot: path.join(dataDir, 'native-append-artifacts')});

    // Append msg1 (404-like size), then during refresh() append msg2 while holding real archive lock!
    fs.appendFileSync(sourceFile, msg1);
    const origReadSync = fs.readSync;
    let appendedSecond = false;
    let refreshResult: any;
    withNativeArchiveLock(arch.file, () => {
      (fs as any).readSync = (...args: any[]) => {
        const res = (origReadSync as any).apply(fs, args);
        if (!appendedSecond && args[4] === headerLen) {
          appendedSecond = true;
          fs.appendFileSync(sourceFile, msg2);
        }
        return res;
      };
      try {
        refreshResult = reader.refresh(src.id, {maxMillis: 1000});
      } finally {
        (fs as any).readSync = origReadSync;
      }
    });
    assert.equal(appendedSecond, true);
    assert.equal(refreshResult.status, 'limited');
    assert.equal(refreshResult.reason, 'archive_or_payload_publication_pending');

    // SQLite MUST have persisted lenWith2 (from second fstat) while keeping cursor at headerLen!
    const afterLimited = reader.get(src.id)!;
    assert.equal(afterLimited.cursor.offset, headerLen, 'cursor must remain at headerLen on limited return');
    assert.equal(afterLimited.observation?.maxBytes, lenWith2, 'second fstat growth must be persisted before prepareNativeArchiveAppend');

    // Truncate in-place back to lenWith1 -> refresh() MUST latch source_truncated and backup MUST fail closed!
    const fd = fs.openSync(sourceFile, 'r+');
    try { fs.ftruncateSync(fd, lenWith1); } finally { fs.closeSync(fd); }
    const retryRes = reader.refresh(src.id);
    assert.equal(retryRes.status, 'unknown');
    assert.equal(retryRes.reason, 'source_truncated');
    const reqs = nativeBackupRequirements(store.db);
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0].bytes, lenWith2);
    await assert.rejects(
      () => backupLocalNative(
        {id: 'c-v6-lock', engine: 'codex', profile, nativeId: sessionId} as any,
        {id: profile, engine: 'codex', path: path.join(userRoot, profile)} as any,
        {id: profile, engine: 'codex', path: path.join(dir, 'tgt')} as any,
        path.join(dir, 'work'),
        {requirements: reqs},
      ),
      /identity\/bytes differ|unrecoverable/i,
    );
  } finally {
    await observer.close();
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
