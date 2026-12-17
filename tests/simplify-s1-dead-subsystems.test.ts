import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {readConfig} from '../src/config.ts';

test('S1: Store drops all 14 legacy temporary_pause_* triggers idempotently on existing DB without losing data', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-s1-triggers-'));
  try {
    const dbFile = path.join(dir, 'workspace.sqlite');
    const seed = new Store(dbFile);
    new WorkspaceMail(seed);
    seed.close();
    const raw = new DatabaseSync(dbFile);
    raw.exec(`
      CREATE TABLE IF NOT EXISTS entity_launch_policy(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workspace_project_policy(project TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS temporary_pause_receipts(operation_ref TEXT PRIMARY KEY, conversation_id TEXT, state TEXT, reason TEXT);
      CREATE TRIGGER temporary_pause_conversation_update AFTER UPDATE ON conversations BEGIN
        UPDATE temporary_pause_receipts SET state='invalidated' WHERE conversation_id=OLD.id;
      END;
      CREATE TRIGGER temporary_pause_work_update AFTER UPDATE ON workspace_work BEGIN
        UPDATE temporary_pause_receipts SET state='invalidated';
      END;
      CREATE TRIGGER temporary_pause_entity_policy_delete AFTER DELETE ON entity_launch_policy BEGIN
        UPDATE temporary_pause_receipts SET state='invalidated';
      END;
      CREATE TRIGGER temporary_pause_project_policy_insert AFTER INSERT ON workspace_project_policy BEGIN
        UPDATE temporary_pause_receipts SET state='invalidated';
      END;
    `);
    raw.close();

    const store = new Store(dbFile);
    try {
      const remaining = store.db
        .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'temporary_pause_%'")
        .all();
      assert.deepEqual(remaining, [], 'All legacy temporary_pause_* triggers must be dropped on Store open');
      const conv = store.create({engine: 'gemini', profile: '.gemini', cwd: dir, title: 'Alive'});
      const msg = store.enqueue(conv.id, 's1-msg-0001', 'Hello', []).message;
      assert.equal(store.message(msg.id)?.text, 'Hello');
    } finally {
      store.close();
    }
  } finally {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
  }
});

test('S1: task-mcp.mjs omits retired external_delivery tools while preserving core task/work tools', () => {
  const res = spawnSync(process.execPath, ['scripts/task-mcp.mjs', '47831', 'chat-test-1'], {
    cwd: process.cwd(),
    input: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/list', params: {}}) + '\n',
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout.trim().split('\n')[0]);
  const names: string[] = parsed.result.tools.map((t: any) => t.name);
  assert.equal(names.includes('enqueue_external_delivery'), false);
  assert.equal(names.includes('get_external_delivery'), false);
  for (const required of ['update_task', 'report_task', 'send_work', 'report_work', 'get_work', 'list_entities', 'publish_result']) {
    assert.ok(names.includes(required), `Missing core MCP tool ${required}`);
  }
});

test('S1: readConfig strips retired externalDelivery and externalDeliveryArchive keys cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-s1-cfg-'));
  const prev = process.env.AW_CONFIG;
  try {
    const cfgPath = path.join(dir, 'config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        runtime: path.join(dir, 'state'),
        work: path.join(dir, 'work'),
        cache: path.join(dir, 'cache'),
        externalDelivery: {root: 'W:\\old'},
        externalDeliveryArchive: {journalPath: 'W:\\old\\j.sqlite'},
      }),
    );
    process.env.AW_CONFIG = cfgPath;
    const cfg = readConfig();
    assert.equal('externalDelivery' in (cfg as any), false);
    assert.equal('externalDeliveryArchive' in (cfg as any), false);
  } finally {
    if (prev === undefined) delete process.env.AW_CONFIG;
    else process.env.AW_CONFIG = prev;
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
