import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {WorkspaceInsights} from '../src/workspace-insights.ts';
import {GeminiAgent} from '../src/gemini.ts';
import {completedProgress} from '../ui/completed-progress.ts';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/gemini-acp-1.5.9.json', import.meta.url), 'utf8'));

test('Gemini live service commentary streams thoughts and tool status during turn and auto-folds immediately after final answer', async (t) => {
  const tmp = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT || process.env.TEMP || '.', 'gem-prog-'));

  const profileDir = path.join(tmp, 'profile');
  const sessionsDir = path.join(profileDir, 'antigravity-cli', 'conversations');
  fs.mkdirSync(sessionsDir, {recursive: true});
  const nativeId = fixture.session.sessionId;
  fs.writeFileSync(path.join(sessionsDir, nativeId + '.db'), 'SQLite format 3\0');

  const store = new Store(':memory:');
  t.after(() => { store.close(); fs.rmSync(tmp, {recursive: true, force: true}); });
  const chat = store.create({
    engine: 'gemini', profile: '.gemini', cwd: tmp, nativeId,
    model: 'gemini-4-carbon', effort: 'medium', status: 'running',
  });

  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  const fakeChild: any = {
    stdin, stdout, stderr, exitCode: null, pid: 99999,
    on: () => fakeChild, once: (ev: string, fn: any) => { if (ev === 'exit') setTimeout(fn, 10); return fakeChild; },
    kill: () => { fakeChild.exitCode = 0; },
  };

  let promptRpcId = 0;
  stdin.on('data', chunk => {
    for (const line of chunk.toString().split('\n').filter(Boolean)) {
      const req = JSON.parse(line);
      if (req.method === 'initialize') {
        stdout.write(JSON.stringify({jsonrpc: '2.0', id: req.id, result: fixture.initialize}) + '\n');
      } else if (req.method === 'session/resume') {
        stdout.write(JSON.stringify({jsonrpc: '2.0', id: req.id, result: fixture.session}) + '\n');
      } else if (req.method === 'session/prompt') {
        promptRpcId = req.id;
        // 1. Thought chunk -> creates live commentary message
        stdout.write(JSON.stringify({
          jsonrpc: '2.0', method: 'session/update',
          params: {sessionId: nativeId, update: {sessionUpdate: 'agent_thought_chunk', content: {type: 'text', text: 'Checking database state and indexes'}}},
        }) + '\n');
        // 2. Tool call in_progress -> updates live commentary message
        stdout.write(JSON.stringify({
          jsonrpc: '2.0', method: 'session/update',
          params: {sessionId: nativeId, update: {sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'read_file', status: 'in_progress', args: {toolSummary: 'Reading database schema'}}},
        }) + '\n');
      } else if (req.method === 'session/close') {
        stdout.write(JSON.stringify({jsonrpc: '2.0', id: req.id, result: {}}) + '\n');
      }
    }
  });

  const cfg: any = {
    runtime: tmp, logsPath: tmp, gemini: 'fake-agy.exe', python: process.execPath,
    geminiProfiles: [{id: '.gemini', path: profileDir, appDataDir: 'antigravity-cli', model: 'gemini-4-carbon', effort: 'medium', mode: 'auto'}],
  };
  const profile: any = {id: '.gemini', engine: 'gemini', path: profileDir, geminiAppDataDir: 'antigravity-cli'};
  const agent = new GeminiAgent(cfg, {spawn: () => fakeChild, register: () => ({dispose() {}} as any)});

  const events: Array<{method: string; p: any}> = [];
  await agent.start(chat, profile, {
    event: (method, p) => {
      events.push({method, p});
      if (method === 'item/agentMessage/delta') {
        const mid = 'native-' + p.itemId;
        const old = store.message(mid);
        const text = typeof p.replaceText === 'string' ? p.replaceText : (old?.text || '') + (p.delta || '');
        store.reply(chat.id, mid, text, p.turnProgress ? 'commentary' : 'streaming');
        store.patchMessage(mid, {
          taskId: 'open-task-1', nativeTurnId: p.turnId, authorKind: 'primary',
          ...(p.turnProgress ? {turnProgress: true} : {}),
        });
      } else if (method === 'item/completed' && p.item?.type === 'agentMessage') {
        const i = p.item;
        store.reply(chat.id, 'native-' + i.id, i.text || '', i.phase === 'commentary' ? 'commentary' : 'completed');
        store.patchMessage('native-' + i.id, {
          taskId: 'open-task-1', nativeTurnId: p.turnId, authorKind: 'primary',
          ...(i.turnProgress ? {turnProgress: true} : {}),
        });
      }
    },
    request: () => {},
    exit: () => {},
  });

  const msgId = 'input-' + randomUUID();
  const userMsg = store.enqueue(chat.id, msgId, 'Check the database', []).message;
  const sendPromise = agent.send(userMsg, []);

  // Wait a tick for thought + tool_call in_progress to stream
  await new Promise(r => setTimeout(r, 40));

  const midTurnMessages = store.messages(chat.id);
  const progMsg = midTurnMessages.find(m => m.id === `native-gemini-${msgId}-progress`);
  assert.ok(progMsg, 'Live turnProgress commentary message must exist while Gemini is thinking/calling tools');
  assert.equal(progMsg!.status, 'commentary');
  assert.equal(progMsg!.turnProgress, true);
  assert.match(progMsg!.text, /Checking database state/);
  assert.match(progMsg!.text, /⚙️ Reading database schema…/);

  // While turn is still running (no completed final answer yet), completedProgress MUST NOT fold it!
  assert.equal(completedProgress(midTurnMessages, true, [{id: 'open-task-1', status: 'running'}]).size, 0);

  // Now complete tool call, stream final answer, and send end_turn!
  stdout.write(JSON.stringify({
    jsonrpc: '2.0', method: 'session/update',
    params: {sessionId: nativeId, update: {sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', name: 'read_file', status: 'completed', args: {toolSummary: 'Reading database schema'}}},
  }) + '\n');
  stdout.write(JSON.stringify({
    jsonrpc: '2.0', method: 'session/update',
    params: {sessionId: nativeId, update: {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Done! Database verified.'}}},
  }) + '\n');
  stdout.write(JSON.stringify({
    jsonrpc: '2.0', id: promptRpcId, result: {stopReason: 'end_turn', usage: {inputTokens: 100, outputTokens: 20, totalTokens: 120}},
  }) + '\n');

  await sendPromise;

  const finalMessages = store.messages(chat.id);
  const finalAnswer = finalMessages.find(m => m.id === `native-gemini-${msgId}-assistant`);
  assert.equal(finalAnswer?.status, 'completed');
  assert.equal(finalAnswer?.text, 'Done! Database verified.');
  assert.match(store.message(`native-gemini-${msgId}-progress`)!.text, /✓ Reading database schema/);

  // Immediately after final answer completes, even if task is still 'running', turnProgress folds cleanly.
  const folds = completedProgress(finalMessages, true, [{id: 'open-task-1', status: 'running'}]);
  assert.deepEqual([...folds], [[`native-gemini-${msgId}-progress`, 1]]);

  await agent.close();
});

test('Stage 1: external searchDatabasePath isolates ux_documents/ux_search from workspace.sqlite and caps native-event blobs', (t) => {
  const tmp = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT || process.env.TEMP || '.', 'split-db-'));

  const mainPath = path.join(tmp, 'workspace.sqlite');
  const searchPath = path.join(tmp, 'search-index.sqlite');
  const store = new Store(mainPath);
  const mail = new WorkspaceMail(store);
  const insights = new WorkspaceInsights(store, mail, searchPath);
  t.after(() => {
    insights.close();
    store.close();
    fs.rmSync(tmp, {recursive: true, force: true});
  });

  // Main workspace.sqlite must NOT have ux_documents or ux_search!
  const mainTables = (store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map(r => r.name);
  assert.ok(!mainTables.includes('ux_documents'), 'ux_documents must not live in hot workspace.sqlite');
  assert.ok(!mainTables.includes('ux_search'), 'ux_search must not live in hot workspace.sqlite');
  assert.ok(mainTables.includes('ux_attention'), 'lightweight ux_attention stays in workspace.sqlite');

  // Index ordinary message + huge native-event blob
  insights.document('message:m1', {
    scope: 'chat:c1', project: 'Proj', entity: 'Advisor', kind: 'message',
    createdAt: '2026-11-19T10:00:00.000Z', text: 'Unique database offload key',
  });
  insights.document('native-event:ev1', {
    scope: 'canonical:c1', project: 'Proj', entity: 'Advisor', kind: 'progress',
    createdAt: '2026-11-19T10:01:00.000Z', text: 'eventmarker ' + 'z'.repeat(25000),
  });

  const hits = insights.search('database offload', {project: 'Proj'});
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, 'message:m1');

  const storedEvent = insights.entry('native-event:ev1');
  assert.equal(storedEvent.text.length, 4096, 'native-event FTS payload must be bounded to 4096 chars');
});
