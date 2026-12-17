import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {CodexAgent} from '../src/codex.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {handleManagerChatSettingsRoute} from '../src/manager-chat-settings-routes.ts';
import {handleHygieneLockRequest, collectVaultCharterCodexPairs} from '../src/hygiene-lock.ts';
import {effectiveSettings} from '../ui/effective-settings.ts';
import {NewChatModal} from '../ui/new-chat-modal.tsx';
import {I18nProvider} from '../ui/i18n/index.ts';
import {ruCore} from '../ui/i18n/locales/ru/core.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import type {Config} from '../src/config.ts';

const execFileAsync = promisify(execFile);

function findPython(): string {
  if (process.env.AW_PYTHON && fs.existsSync(process.env.AW_PYTHON)) return process.env.AW_PYTHON;
  return process.platform === 'win32' ? 'python' : 'python3';
}

function makeMockCodexAppServerScript(options: {omitParentThreadId?: boolean}): string {
  return `
const readline = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
fs.writeFileSync(path.join(process.cwd(), 'spawn-argv.json'), JSON.stringify(process.argv.slice(2)));
const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
rl.on('close', () => process.exit(0));
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({id: msg.id, result: {userAgent: 'cohavero/0.177.3 (Windows) dumb'}});
    return;
  }
  if (msg.method === 'thread/start') {
    const thread = {
      id: '01999999-1111-7111-8111-111111111111',
      status: {type: 'idle'},
      ${options.omitParentThreadId ? '' : 'parentThreadId: null,'}
    };
    send({
      id: msg.id,
      result: {
        thread,
        model: 'gpt-6.3-astra',
        reasoningEffort: 'xhigh',
        serviceTier: 'default',
      },
    });
    return;
  }
  if (msg.method === 'thread/inject_items') {
    send({id: msg.id, result: {}});
    return;
  }
  if (msg.method === 'account/rateLimits/read') {
    send({id: msg.id, result: {rateLimits: null}});
    return;
  }
  if (msg.method === 'model/list') {
    send({
      id: msg.id,
      result: {
        data: [
          {
            id: 'gpt-6.3-astra',
            serviceTiers: [{id: 'default'}, {id: 'priority'}],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'turn/start') {
    const tid = 'turn-g162-01';
    send({id: msg.id, result: {turn: {id: tid, status: 'inProgress'}}});
    send({
      method: 'turn/started',
      params: {threadId: msg.params.threadId, turn: {id: tid, status: 'inProgress'}},
    });
    send({
      method: 'item/started',
      params: {
        threadId: msg.params.threadId,
        turnId: tid,
        item: {
          type: 'userMessage',
          id: 'item-u1',
          clientId: msg.params.clientUserMessageId,
          content: [{type: 'text', text: 'hello'}],
        },
      },
    });
    return;
  }
});
`;
}

test('G162 Fix #1: CodexAgent enables CodexSettingsCapture without engineUpdatesManaged and resolves effort/speed while running', async () => {
  for (const omitParentThreadId of [false, true]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g162-codex-settings-'));
    const profDir = path.join(dir, '.codex-work');
    const cacheDir = path.join(dir, 'cache');
    const runtimeDir = path.join(dir, 'runtime');
    fs.mkdirSync(profDir, {recursive: true});
    fs.mkdirSync(cacheDir, {recursive: true});
    fs.mkdirSync(runtimeDir, {recursive: true});
    fs.writeFileSync(path.join(dir, 'app-server'), makeMockCodexAppServerScript({omitParentThreadId}), 'utf8');

    const events: Array<{method: string; params: any}> = [];
    const sessionSnapshots: any[] = [];
    const executionSnapshots: any[] = [];
    const agent = new CodexAgent({
      testMode: false,
      codex: process.execPath,
      node: process.execPath,
      cache: cacheDir,
      runtime: runtimeDir,
      codexRpcTimeoutMs: 5000,
      managerPort: 1,
      // Explicitly omit engineUpdatesManaged (matching default config.json)
    } as any);

    const conv: any = {
      id: 'conv-g162-1',
      cwd: dir,
      engine: 'codex',
      profile: '.codex-work',
      nativeId: null,
      model: 'gpt-6.3-astra',
      effort: 'high',
      codexSpeed: 'fast',
      bootstrap: '',
      task: '',
      autoContinue: false,
    };

    try {
      await agent.start(
        conv,
        {id: '.codex-work', path: profDir, engine: 'codex', local: false} as any,
        {
          event(method, params) {
            events.push({method, params});
          },
          sessionSettings(value) {
            sessionSnapshots.push(value);
          },
          executionSettings(value) {
            executionSnapshots.push(value);
          },
          request() {
            throw Error('Unexpected request');
          },
          exit() {},
        },
      );

      // Verify -c check_for_update_on_startup=false is passed by default when engineAutoUpdate !== false
      const argv: string[] = JSON.parse(fs.readFileSync(path.join(dir, 'spawn-argv.json'), 'utf8'));
      assert.ok(argv.includes('check_for_update_on_startup=false'), `expected startup update check disabled in argv: ${argv.join(' ')}`);

      // Session settings must be captured immediately on thread/start
      const sess = sessionSnapshots.at(-1);
      assert.ok(sess, 'expected sessionSettings callback on thread/start');
      assert.equal(sess.model.value, 'gpt-6.3-astra');
      assert.equal(sess.effort.value, 'xhigh');
      assert.equal(sess.serviceTier.value, 'default');

      // Start a turn and verify executionSettings captures per-turn effort & speed
      const turnId = await agent.send({id: 'input-g162-1', text: 'check settings'} as any, []);
      assert.equal(turnId, 'turn-g162-01');
      // Wait briefly for turn/started & item/started notifications
      await new Promise((r) => setTimeout(r, 120));

      const latestExec = executionSnapshots.at(-1);
      assert.ok(latestExec, 'expected executionSettings callback while turn is running');
      assert.equal(latestExec.effort.status, 'accepted');
      assert.equal(latestExec.effort.value, 'high');
      assert.equal(latestExec.serviceTier.status, 'accepted');
      assert.equal(latestExec.serviceTier.value, 'priority');

      // Feed into UI effectiveSettings() while status === 'running' - must not show 'unknown'
      const eff = effectiveSettings(
        {
          ...conv,
          status: 'running',
        },
        {
          sessionSettings: sess,
          executionSettings: latestExec,
        },
        true,
      );
      assert.equal(eff.running, true);
      assert.equal(eff.current.model.text, 'gpt-6.3-astra');
      assert.notEqual(eff.current.effort.text, 'unknown', 'effort must not display unknown while running');
      assert.equal(eff.current.effort.text, 'high');
      assert.notEqual(eff.current.serviceTier.text, 'unknown', 'speed must not display unknown while running');
      assert.equal(eff.current.serviceTier.text, 'fast');
    } finally {
      await agent.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  }
});

test('G162 Fix #1b: CodexAgent omits check_for_update_on_startup=false when engineAutoUpdate is explicitly false and engineUpdatesManaged is falsy', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g162-codex-autoupdate-off-'));
  const profDir = path.join(dir, '.codex-work');
  const cacheDir = path.join(dir, 'cache');
  const runtimeDir = path.join(dir, 'runtime');
  fs.mkdirSync(profDir, {recursive: true});
  fs.mkdirSync(cacheDir, {recursive: true});
  fs.mkdirSync(runtimeDir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'app-server'), makeMockCodexAppServerScript({}), 'utf8');

  const agent = new CodexAgent({
    testMode: false,
    codex: process.execPath,
    node: process.execPath,
    cache: cacheDir,
    runtime: runtimeDir,
    codexRpcTimeoutMs: 5000,
    managerPort: 1,
    engineAutoUpdate: false,
    engineUpdatesManaged: false,
  } as any);

  try {
    await agent.start(
      {
        id: 'conv-g162-off',
        cwd: dir,
        engine: 'codex',
        profile: '.codex-work',
        nativeId: null,
        model: 'gpt-6.3-astra',
        effort: 'high',
        bootstrap: '',
        task: '',
        autoContinue: false,
      } as any,
      {id: '.codex-work', path: profDir, engine: 'codex', local: false} as any,
      {event() {}, request() {}, exit() {}},
    );
    const argv: string[] = JSON.parse(fs.readFileSync(path.join(dir, 'spawn-argv.json'), 'utf8'));
    assert.equal(argv.includes('check_for_update_on_startup=false'), false);
  } finally {
    await agent.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('G162 Fix #2: POST /api/conversations/:id/model allows migrating an idle waiting_owner chat off a dead profile, while blocking pending requests / queues / uncertain or colleague works', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g162-model-waiting-owner-'));
  let store: Store | undefined;
  try {
    const userRoot = path.join(dir, 'home');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(path.join(userRoot, '.codex-test2'), {recursive: true});
    fs.mkdirSync(path.join(userRoot, '.codex-work'), {recursive: true});
    fs.writeFileSync(path.join(userRoot, '.codex-test2', 'auth.json'), '{"tokens":{"access_token":"t"}}');
    fs.writeFileSync(path.join(userRoot, '.codex-work', 'auth.json'), '{"tokens":{"access_token":"t"}}');
    fs.mkdirSync(dataDir, {recursive: true});

    const dbPath = path.join(dataDir, 'workspace.sqlite');
    store = new Store(dbPath);
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);

    const chat = store.create({
      id: 'chat-ssl-stuck',
      title: 'SSL',
      project: 'proj-ssl',
      entity: 'SSL',
      cwd: dir,
      engine: 'codex',
      profile: '.codex-test2',
      model: 'gpt-6-astra',
      pool: ['.codex-test2'],
    } as any);
    store.update(chat.id, {
      status: 'waiting_owner',
      error: 'Selected model is unavailable in this profile: gpt-6-astra',
    });

    const cfg = {
      userRoot,
      databasePath: dbPath,
      runtime: path.join(dir, 'runtime'),
      work: path.join(dir, 'work'),
      projects: path.join(dir, 'projects'),
      testMode: true,
    } as unknown as Config;

    let appliedTo: {profile: string; model: string} | null = null;
    let nextBody: Record<string, unknown> = {};
    const ctx = createTestManagerContext({
      cfg,
      store,
      workspaceMail: mail,
      ownerTasks,
      body: async () => nextBody,
    });
    (ctx.accountOps as any).applyAccountSelection = async (_c: any, to: any, model: string) => {
      appliedTo = {profile: to.id, model};
      store!.update(chat.id, {profile: to.id, model, status: 'idle', error: null});
    };

    const callModelPost = async (bodyObj: Record<string, unknown>) => {
      nextBody = bodyObj;
      let statusCode = 0;
      let rawBody = '';
      const req: any = {method: 'POST'};
      const res: any = {
        writeHead(code: number) {
          statusCode = code;
        },
        end(txt: string) {
          rawBody = txt;
        },
      };
      await handleManagerChatSettingsRoute(
        req,
        res,
        ['api', 'conversations', chat.id, 'model'],
        chat.id,
        store!.get(chat.id),
        ctx,
      );
      return {status: statusCode, json: JSON.parse(rawBody)};
    };

    // Case 1: Idle waiting_owner with zero pending requests, zero queued messages, and no blocking work -> ALLOWED!
    const okRes = await callModelPost({profile: '.codex-work', model: 'gpt-6-astra'});
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.ok, true);
    assert.deepEqual(appliedTo, {profile: '.codex-work', model: 'gpt-6-astra'});

    // Reset back to waiting_owner for negative tests
    store.update(chat.id, {profile: '.codex-test2', status: 'waiting_owner'});

    // Case 2: waiting_owner with a pending native request -> BLOCKED
    ctx.lanes.requests.set('req-1', {
      id: 'req-1',
      conversationId: chat.id,
      method: 'approval',
      params: {},
      respond: () => {},
      delivery: 'sent',
    } as any);
    await assert.rejects(
      callModelPost({profile: '.codex-work', model: 'gpt-6-astra'}),
      /Finish the current turn and queued messages first/,
    );
    ctx.lanes.requests.delete('req-1');

    // Case 3: waiting_owner with a queued message -> BLOCKED
    store.enqueue(chat.id, 'msg-queued-g162', 'queued', []);
    await assert.rejects(
      callModelPost({profile: '.codex-work', model: 'gpt-6-astra'}),
      /Finish the current turn and queued messages first/,
    );
    store.patchMessage('msg-queued-g162', {status: 'done'});

    // Case 4: waiting_owner with a colleague mail work in waiting_owner or any uncertain work -> BLOCKED
    const origActiveWorks = mail.activeWorksForConversation.bind(mail);
    (mail as any).activeWorksForConversation = () => [{id: 'w-colleague', origin: 'mail', status: 'waiting_owner'}];
    await assert.rejects(
      callModelPost({profile: '.codex-work', model: 'gpt-6-astra'}),
      /Finish the current turn and queued messages first/,
    );
    (mail as any).activeWorksForConversation = () => [{id: 'w-uncertain', origin: 'chat', status: 'uncertain'}];
    await assert.rejects(
      callModelPost({profile: '.codex-work', model: 'gpt-6-astra'}),
      /Finish the current turn and queued messages first/,
    );

    // Case 5: waiting_owner with ONLY owner's own origin='chat' task in waiting_owner -> ALLOWED!
    (mail as any).activeWorksForConversation = () => [{id: 'w-owner-chat', origin: 'chat', status: 'waiting_owner'}];
    const okOwnerChat = await callModelPost({profile: '.codex-work', model: 'gpt-6-astra'});
    assert.equal(okOwnerChat.status, 200);
    assert.equal(okOwnerChat.json.ok, true);
    (mail as any).activeWorksForConversation = origActiveWorks;
  } finally {
    store?.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('G162 Fix #3: NewChatModal locks charter-bound profile, disables submit if unavailable, and allows free selection when unbound', () => {
  const baseProps = {
    title: 'Worker-Codex',
    setTitle: () => {},
    engine: 'codex' as const,
    profile: '.codex',
    setProfile: () => {},
    model: 'gpt-6.3-astra',
    setModel: () => {},
    creationEffort: 'high',
    setCreationEffort: () => {},
    creationSelection: null,
    setCreationSelection: () => {},
    creationCatalog: null,
    setCreationCatalog: () => {},
    launchCheck: {sessionId: '01a10fe4-0000-7000-8000-000000000001'},
    launchNotice: '',
    openingChat: false,
    error: '',
    available: [
      {id: '.codex', engine: 'codex', model: 'gpt-6.3-astra', effort: 'high', hasLogin: true},
      {id: '.codex-work', engine: 'codex', model: 'gpt-6.3-astra', effort: 'high', hasLogin: true},
    ],
    creationProfiles: [
      {id: '.codex', engine: 'codex', model: 'gpt-6.3-astra', effort: 'high', hasLogin: true},
      {id: '.codex-work', engine: 'codex', model: 'gpt-6.3-astra', effort: 'high', hasLogin: true},
    ],
    selectEntity: () => {},
    selectEngine: () => {},
    create: async () => {},
    onClose: () => {},
    api: async () => ({}),
  };

  // Case A: Entity charter binds an available profile (.codex-work) -> select disabled, hint shown, submit enabled
  const boundAvailHtml = renderToStaticMarkup(
    React.createElement(NewChatModal, {
      ...baseProps,
      entity: 'DemoProject/Worker-Codex',
      catalog: {
        testMode: false,
        entities: [
          {
            project: 'DemoProject',
            entity: 'Worker-Codex',
            title: 'Worker-Codex',
            engines: {codex: {profile: '.codex-work', sessionId: '01a10fe4-0000-7000-8000-000000000001', model: 'gpt-6.3-astra'}},
          },
        ],
      },
    }),
  );
  assert.match(boundAvailHtml, /Pinned by entity charter \(\.codex-work\)/);
  assert.match(boundAvailHtml, /<select[^>]*disabled=""[^>]*>[\s\S]*?\.codex-work/);
  assert.match(boundAvailHtml, /<button class="primary">Open chat<\/button>/);

  // Explicit alternate locale check via I18nProvider (P1-8)
  const expectedRuLabel = ruCore['newChat.open'];
  assert.notEqual(expectedRuLabel, 'Open chat');
  const boundAvailRuHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      {initial: {choice: 'ru', locale: 'ru', catalog: ruCore, pseudo: false, loadWarning: null}},
      React.createElement(NewChatModal, {
        ...baseProps,
        entity: 'DemoProject/Worker-Codex',
        catalog: {
          testMode: false,
          entities: [
            {
              project: 'DemoProject',
              entity: 'Worker-Codex',
              title: 'Worker-Codex',
              engines: {codex: {profile: '.codex-work', sessionId: '01a10fe4-0000-7000-8000-000000000001', model: 'gpt-6.3-astra'}},
            },
          ],
        },
      }),
    ),
  );
  assert.equal(boundAvailRuHtml.includes(`<button class="primary">${expectedRuLabel}</button>`), true);

  // Case B: Entity charter binds a DISABLED/MISSING profile (.codex-test2) -> select disabled, unavailable warning, submit DISABLED
  const boundMissingHtml = renderToStaticMarkup(
    React.createElement(NewChatModal, {
      ...baseProps,
      entity: 'DemoProject/Worker-Codex',
      catalog: {
        testMode: false,
        entities: [
          {
            project: 'DemoProject',
            entity: 'Worker-Codex',
            title: 'Worker-Codex',
            engines: {codex: {profile: '.codex-test2', sessionId: '01a10fe4-0000-7000-8000-000000000001', model: 'gpt-6.3-astra'}},
          },
        ],
      },
    }),
  );
  assert.match(boundMissingHtml, /\.codex-test2 · pinned by charter \(unavailable\)/);
  assert.match(boundMissingHtml, /Charter is pinned to \.codex-test2, but this profile is currently disabled or unavailable/);
  assert.match(boundMissingHtml, /<button class="primary" disabled="">Open chat<\/button>/);

  // Case C: Entity charter is UNBOUND (profile='' and sessionId='') -> select editable, no lock warning, submit enabled
  const unboundHtml = renderToStaticMarkup(
    React.createElement(NewChatModal, {
      ...baseProps,
      entity: 'DemoProject/Worker-Codex',
      launchCheck: {sessionId: ''},
      catalog: {
        testMode: false,
        entities: [
          {
            project: 'DemoProject',
            entity: 'Worker-Codex',
            title: 'Worker-Codex',
            engines: {codex: {profile: '', sessionId: '', model: ''}},
          },
        ],
      },
    }),
  );
  assert.doesNotMatch(unboundHtml, /Pinned by entity charter/);
  assert.doesNotMatch(unboundHtml, /pinned by charter \(unavailable\)/);
  assert.match(unboundHtml, /<button class="primary">Open chat<\/button>/);
});

test('G162 Fix #4: Vault entity charters protect unbound Codex sessions in both codex-session-hygiene.py and hygiene-lock.ts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g162-hygiene-charters-'));
  let store: Store | undefined;
  try {
    const userRoot = path.join(dir, 'home');
    const dataDir = path.join(dir, 'data');
    const projectsDir = path.join(dir, 'Projects');
    const entDir = path.join(projectsDir, 'DemoProject', 'Entities');
    const sessDir = path.join(userRoot, '.codex-work', 'sessions', '2026', '10', '01');
    fs.mkdirSync(dataDir, {recursive: true});
    fs.mkdirSync(entDir, {recursive: true});
    fs.mkdirSync(sessDir, {recursive: true});

    const sidLive = '01a10fe4-1111-7111-8111-111111111111';
    const sidArchived = '01a10fe4-2222-7222-8222-222222222222';
    const sidOrphan = '01a10fe4-3333-7333-8333-333333333333';

    fs.writeFileSync(
      path.join(entDir, 'Worker-Live.md'),
      `---\nentity: Worker-Live\nworkdir: ${dir}\nengine: codex\ncodex_session_id: ${sidLive}\ncodex_home_profile: .codex-work\n---\n# Worker-Live\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(entDir, 'Worker-Archived.md'),
      `---\nentity: Worker-Archived\nworkdir: ${dir}\narchived: true\ncodex_session_id: ${sidArchived}\ncodex_home_profile: .codex-work\n---\n# Worker-Archived\n`,
      'utf8',
    );

    const writeOldRollout = (sid: string) => {
      const fp = path.join(sessDir, `rollout-2026-10-01T10-00-00-${sid}.jsonl`);
      fs.writeFileSync(fp, JSON.stringify({type: 'session_meta', payload: {id: sid, cwd: dir}}) + '\n', 'utf8');
      const oldTime = new Date(Date.now() - 30 * 86400 * 1000);
      fs.utimesSync(fp, oldTime, oldTime);
      return fp;
    };
    const fpLive = writeOldRollout(sidLive);
    const fpArchived = writeOldRollout(sidArchived);
    const fpOrphan = writeOldRollout(sidOrphan);

    const dbPath = path.join(dataDir, 'workspace.sqlite');
    store = new Store(dbPath);
    const cfgPath = path.join(dir, 'config.json');
    const cfg = {
      userRoot,
      databasePath: dbPath,
      projects: projectsDir,
      runtime: path.join(dir, 'runtime'),
      work: path.join(dir, 'work'),
      cache: path.join(dir, 'cache'),
      testMode: true,
    } as unknown as Config;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');

    // 1. TypeScript helper & manager hygiene-lock archive_prune protection
    const tsPairs = collectVaultCharterCodexPairs(cfg);
    assert.equal(tsPairs.has(`.codex-work\0${sidLive}`), true);
    assert.equal(tsPairs.has(`.codex-work\0${sidArchived}`), false);
    assert.equal(tsPairs.has(`.codex-work\0${sidOrphan}`), false);

    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    const ctx = createTestManagerContext({cfg, store, workspaceMail: mail, ownerTasks});
    const lockRes = await handleHygieneLockRequest(
      {
        action: 'acquire',
        token: 'tok-g162-charter',
        mode: 'archive_prune',
        candidates: [
          {filePath: fpLive, profile: '.codex-work', sessionId: sidLive, kind: 'archive'},
          {filePath: fpArchived, profile: '.codex-work', sessionId: sidArchived, kind: 'archive'},
          {filePath: fpOrphan, profile: '.codex-work', sessionId: sidOrphan, kind: 'archive'},
        ],
      },
      ctx,
    );
    assert.equal(lockRes.status, 200);
    const approved = (lockRes.body.approvedPaths as string[]).map((p) => path.resolve(p).toLowerCase());
    const rejected = (lockRes.body.rejectedPaths as string[]).map((p) => path.resolve(p).toLowerCase());
    assert.ok(rejected.includes(path.resolve(fpLive).toLowerCase()), 'active Vault charter session must be rejected by manager hygiene lock');
    assert.ok(approved.includes(path.resolve(fpArchived).toLowerCase()), 'archived charter session may be archived');
    assert.ok(approved.includes(path.resolve(fpOrphan).toLowerCase()), 'unreferenced session may be archived');
    await handleHygieneLockRequest({action: 'release', token: 'tok-g162-charter'}, ctx);

    // 2. Python codex-session-hygiene.py --dry-run protection (even with 0 conversations in workspace.sqlite!)
    store.close();
    store = undefined;
    const py = findPython();
    const scriptPath = path.resolve('scripts/codex-session-hygiene.py');
    const {stdout} = await execFileAsync(py, [scriptPath, '--config', cfgPath, '--offline', '--keep-days', '7']);
    const report = JSON.parse(stdout);
    assert.equal(report.partA.candidateArchiveCount, 2, `expected only archived+orphan candidates, got: ${JSON.stringify(report.partA)}`);
    assert.equal(report.partA.candidateDeadCount, 0);
  } finally {
    store?.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
