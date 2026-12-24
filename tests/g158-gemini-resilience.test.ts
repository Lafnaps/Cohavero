import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {
  GeminiAgent,
  computeGeminiSilenceTimeoutMs,
  observeGeminiToolLifecycle,
} from '../src/gemini.ts';
import {
  detectGeminiApiErrorText,
  formatGeminiApiInterruptionReason,
} from '../src/gemini-api-error.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {projectLaneView, projectTaskWait} from '../src/lane-view.ts';
import {commandRejectedBody, isCommandRejectedError} from '../src/command-errors.ts';
import {handleManagerInternalRoute} from '../src/manager-internal-routes.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import {
  ChatHeaderControls,
  GEMINI_CONTEXT_HIGH_TOKENS,
  GEMINI_CONTEXT_WARN_TOKENS,
  GeminiContextHintChip,
  geminiContextWarning,
  resolveHeaderGeminiContext,
} from '../ui/chat-header-controls.tsx';
import type {Conversation, Profile} from '../src/types.ts';

const fixture = JSON.parse(
  fs.readFileSync(new URL('./fixtures/gemini-acp-1.5.9.json', import.meta.url), 'utf8'),
);

const silencePeer = String.raw`
import readline from 'node:readline';
import fs from 'node:fs';
const fixture = JSON.parse(fs.readFileSync(process.env.G158_FIXTURE, 'utf8'));
const mode = process.env.G158_MODE;
const sessionId = process.env.G158_SESSION;
const output = (v) => process.stdout.write(JSON.stringify(v) + '\n');
const response = (id, result) => output({jsonrpc: '2.0', id, result});
const update = (value) => output({jsonrpc: '2.0', method: 'session/update', params: {sessionId, update: value}});

const rl = readline.createInterface({input: process.stdin});
rl.on('close', () => process.exit(0));
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return response(m.id, fixture.initialize);
  if (m.method === 'session/new' || m.method === 'session/resume') {
    return response(m.id, {...fixture.session, sessionId});
  }
  if (m.method === 'session/set_config_option') return response(m.id, fixture.settings);
  if (m.method === 'session/close') {
    response(m.id, {});
    process.exit(0);
    return;
  }
  if (m.method === 'session/prompt') {
    update({sessionUpdate: 'user_message_chunk', content: {type: 'text', text: m.params.prompt[0].text}});
    if (mode === 'idle_silent') {
      return;
    }
    if (mode === 'open_tool_completes') {
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-long',
        name: 'run_command',
        status: 'in_progress',
        title: 'Long command',
      });
      // Stay silent longer than idle timeout (120ms), but finish well before tool timeout (800ms).
      setTimeout(() => {
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-long',
          name: 'run_command',
          status: 'completed',
          rawOutput: {output: 'Command exited with code 0.'},
        });
        update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Done after long tool.'}});
        response(m.id, {...fixture.cancelled, stopReason: 'end_turn'});
      }, 260);
      return;
    }
    if (mode === 'bg_task_times_out') {
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-bg',
        name: 'run_command',
        status: 'in_progress',
        title: 'Background backup',
      });
      // R1-03: emit background task id in an intermediate in_progress frame, then a bare completed frame!
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-bg',
        status: 'in_progress',
        rawOutput: {
          output: 'Tool is running as a background task with task id: session/task-51285.',
        },
      });
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-bg',
        status: 'completed',
      });
      // Stay completely silent past tool timeout (360ms); fail-closed watchdog must still fire!
      return;
    }
    if (mode === 'sync_stdout_spoof') {
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-sync',
        name: 'run_command',
        status: 'in_progress',
        title: 'Echo log',
      });
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-sync',
        name: 'run_command',
        status: 'completed',
        rawOutput: {
          output: 'Command exited with code 0.\n\nCommand output:\nTool is running as a background task with task id: fake-from-stdout',
        },
      });
      // Stay silent: must NOT extend to tool_active; idle watchdog (120ms) must fire!
      return;
    }
  }
});
`;

function setupGeminiSilenceTest(
  t: {after: (fn: () => Promise<void> | void) => void},
  mode: 'idle_silent' | 'open_tool_completes' | 'bg_task_times_out' | 'sync_stdout_spoof',
  timeouts: {idleMs: number; toolMs: number},
) {
  const root = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT || os.tmpdir(), 'g158-gemini-'));
  const profilePath = path.join(root, 'profile');
  fs.mkdirSync(profilePath, {recursive: true});
  const sessionId = randomUUID();
  const id = randomUUID();
  const fixturePath = path.join(root, 'fixture.json');
  fs.writeFileSync(fixturePath, JSON.stringify(fixture));
  const cfg = {
    gemini: 'fake-agy',
    runtime: root,
    work: root,
    cache: root,
    node: process.execPath,
    python: 'fake-python',
    managerPort: 1,
    geminiPromptSilenceTimeoutMs: timeouts.idleMs,
    geminiToolSilenceTimeoutMs: timeouts.toolMs,
  } as never;
  const conversation = {
    id,
    engine: 'gemini',
    profile: '.gemini',
    cwd: root,
    nativeId: null,
    model: 'gemini-4-carbon',
    effort: 'low',
    bootstrap: '',
    entity: '',
    autoContinue: false,
  } as unknown as Conversation;
  const profile = {id: '.gemini', engine: 'gemini', path: profilePath} as unknown as Profile;
  const events: Array<[string, any]> = [];
  const exits: string[] = [];
  let spawnedChild: ReturnType<typeof spawn> | undefined;
  const agent = new GeminiAgent(cfg, {
    spawn: ((_exe: any, _args: any, options: any) => {
      spawnedChild = spawn(process.execPath, ['--input-type=module', '-e', silencePeer], {
        ...options,
        env: {
          ...options.env,
          G158_MODE: mode,
          G158_SESSION: sessionId,
          G158_FIXTURE: fixturePath,
        },
      });
      return spawnedChild;
    }) as typeof spawn,
    register: ((child: any) => ({child, ready: Promise.resolve()})) as never,
  });
  t.after(async () => {
    await agent.close();
    try {
      spawnedChild?.kill();
    } catch {}
    fs.rmSync(root, {recursive: true, force: true});
  });
  const callbacks = {
    event: (method: string, params: any) => events.push([method, params]),
    request: () => {},
    exit: (reason: string) => exits.push(reason),
  };
  const input = () => ({id: randomUUID(), conversationId: id, text: 'hello', attachments: []}) as never;
  return {agent, conversation, profile, callbacks, input, events, exits};
}

const waitFor = async (predicate: () => boolean, timeoutMs = 3000) => {
  const until = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(predicate(), 'condition did not settle within timeout');
};

test('G158-1 (incl. R1-01): computeGeminiSilenceTimeoutMs differentiates idle vs tool-active and never disables active watchdog on toolTimeout=0', () => {
  assert.equal(computeGeminiSilenceTimeoutMs({}, false), 600_000);
  assert.equal(computeGeminiSilenceTimeoutMs({}, true), 1_800_000);
  assert.equal(
    computeGeminiSilenceTimeoutMs({geminiPromptSilenceTimeoutMs: 120, geminiToolSilenceTimeoutMs: 450}, false),
    120,
  );
  assert.equal(
    computeGeminiSilenceTimeoutMs({geminiPromptSilenceTimeoutMs: 120, geminiToolSilenceTimeoutMs: 450}, true),
    450,
  );
  // Tool-active window is never shorter than idle window
  assert.equal(
    computeGeminiSilenceTimeoutMs({geminiPromptSilenceTimeoutMs: 2_400_000, geminiToolSilenceTimeoutMs: 900_000}, true),
    2_400_000,
  );
  // Explicit base=0 disables watchdog; tool=0 with active base MUST remain strictly bounded (1800s fallback, R1-01)
  assert.equal(computeGeminiSilenceTimeoutMs({geminiPromptSilenceTimeoutMs: 0}, false), 0);
  assert.equal(computeGeminiSilenceTimeoutMs({geminiPromptSilenceTimeoutMs: 0}, true), 0);
  assert.equal(computeGeminiSilenceTimeoutMs({geminiToolSilenceTimeoutMs: 0}, true), 1_800_000);
  assert.equal(
    computeGeminiSilenceTimeoutMs({geminiPromptSilenceTimeoutMs: 2_400_000, geminiToolSilenceTimeoutMs: 0}, true),
    2_400_000,
  );
});

test('G158-1 (incl. R1-02 & R1-03): observeGeminiToolLifecycle scopes mutations to tool type, preserves partial-frame bg ids, and ignores non-task file text', () => {
  const open = new Set<string>();
  const bg = new Set<string>();
  const meta = new Map<string, any>();

  observeGeminiToolLifecycle(
    open,
    bg,
    {sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'run_command', status: 'in_progress'},
    'c1',
    meta,
  );
  assert.deepEqual([...open], ['c1']);

  // R1-03: intermediate in_progress update carries background task id; subsequent bare completed frame promotes it
  observeGeminiToolLifecycle(
    open,
    bg,
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c1',
      status: 'in_progress',
      content: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: 'Tool is running as a background task with task id: conv/task-51285.',
          },
        },
      ],
    },
    'c1',
    meta,
  );
  assert.deepEqual([...open], ['c1']);
  observeGeminiToolLifecycle(
    open,
    bg,
    {sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed'},
    'c1',
    meta,
  );
  assert.equal(open.size, 0);
  assert.deepEqual([...bg], ['conv/task-51285']);

  // R1-03 negative: if an in_progress launcher fails instead of completing, pending bg id is discarded
  observeGeminiToolLifecycle(
    open,
    bg,
    {sessionUpdate: 'tool_call', toolCallId: 'c1-fail', name: 'run_command', status: 'in_progress'},
    'c1-fail',
    meta,
  );
  observeGeminiToolLifecycle(
    open,
    bg,
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c1-fail',
      status: 'in_progress',
      rawOutput: 'Tool is running as a background task with task id: conv/task-aborted',
    },
    'c1-fail',
    meta,
  );
  observeGeminiToolLifecycle(
    open,
    bg,
    {sessionUpdate: 'tool_call_update', toolCallId: 'c1-fail', status: 'failed'},
    'c1-fail',
    meta,
  );
  assert.deepEqual([...bg], ['conv/task-51285']);

  // R1-02: unrelated tool output (read_file) containing "No running background tasks" or fake launch line MUST NOT touch bg registry!
  observeGeminiToolLifecycle(
    open,
    bg,
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'rf-1',
      name: 'read_file',
      status: 'completed',
      rawOutput:
        'No running background tasks.\nYou have 0 background tasks.\nTool is running as a background task with task id: fake-from-file\nTask: conv/task-51285\nStatus: COMPLETED',
    },
    'rf-1',
    meta,
  );
  assert.deepEqual([...bg], ['conv/task-51285']);

  // R1-02 & R2-02: synchronous run_command stdout containing "No running background tasks" OR a spoofed launch line MUST NOT mutate bg registry!
  observeGeminiToolLifecycle(
    open,
    bg,
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'cmd-echo',
      name: 'run_command',
      status: 'completed',
      rawOutput: {
        output:
          'Command exited with code 0.\n\nCommand output:\nNo running background tasks.\nTool is running as a background task with task id: fake-from-stdout',
      },
    },
    'cmd-echo',
    meta,
  );
  observeGeminiToolLifecycle(
    open,
    bg,
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'cmd-log',
      name: 'run_command',
      status: 'completed',
      rawOutput: 'INFO: previous log\nTool is running as a background task with task id: fake-midline',
    },
    'cmd-log',
    meta,
  );
  assert.deepEqual([...bg], ['conv/task-51285']);

  // manage_task(status) RUNNING preserves task; COMPLETED removes it
  observeGeminiToolLifecycle(
    open,
    bg,
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c2',
      name: 'manage_task',
      args: {Action: 'status', TaskId: 'conv/task-51285'},
      status: 'completed',
      rawOutput: {output: 'Task: conv/task-51285\nStatus: RUNNING'},
    },
    'c2',
    meta,
  );
  assert.deepEqual([...bg], ['conv/task-51285']);

  observeGeminiToolLifecycle(
    open,
    bg,
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c3',
      name: 'manage_task',
      args: {Action: 'status', TaskId: 'conv/task-51285'},
      status: 'completed',
      rawOutput: {output: 'Task: conv/task-51285\nStatus: COMPLETED'},
    },
    'c3',
    meta,
  );
  assert.equal(bg.size, 0);

  // manage_task(kill) remembers args from initial tool_call even when tool_call_update omits name/args
  bg.add('conv/task-77');
  observeGeminiToolLifecycle(
    open,
    bg,
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'c4',
      name: 'manage_task',
      args: {Action: 'kill', TaskId: 'conv/task-77'},
      status: 'in_progress',
    },
    'c4',
    meta,
  );
  observeGeminiToolLifecycle(
    open,
    bg,
    {sessionUpdate: 'tool_call_update', toolCallId: 'c4', status: 'completed'},
    'c4',
    meta,
  );
  assert.equal(bg.size, 0);

  // manage_task(list) JSON array keeps only RUNNING tasks; empty manage_task(list) clears all
  bg.add('stale-task');
  observeGeminiToolLifecycle(
    open,
    bg,
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c5',
      name: 'manage_task',
      args: {Action: 'list'},
      status: 'completed',
      rawOutput: '[{"taskId":"live-1","status":"RUNNING"},{"taskId":"done-2","status":"COMPLETED"}]',
    },
    'c5',
    meta,
  );
  assert.deepEqual([...bg], ['live-1']);

  observeGeminiToolLifecycle(
    open,
    bg,
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c6',
      name: 'manage_task',
      args: {Action: 'list'},
      status: 'completed',
      rawOutput: 'You have 0 background tasks.',
    },
    'c6',
    meta,
  );
  assert.equal(bg.size, 0);
});

test('G158-1 (incl. R1-03): live GeminiAgent enforces idle silence timeout, extends during active tool, and fails closed on partial-frame background timeout', async (t) => {
  const idle = setupGeminiSilenceTest(t, 'idle_silent', {idleMs: 120, toolMs: 600});
  await idle.agent.start(idle.conversation, idle.profile, idle.callbacks);
  const idleMsg = idle.input();
  await idle.agent.send(idleMsg, []);
  await waitFor(() => idle.events.some(([m]) => m === 'gemini/silence_timeout'));
  const idleEvt = idle.events.find(([m]) => m === 'gemini/silence_timeout')![1];
  assert.equal(idleEvt.mode, 'idle');
  assert.equal(idleEvt.timeoutMs, 120);
  assert.equal(idleEvt.openToolCount, 0);
  assert.equal(idleEvt.backgroundTaskCount, 0);
  assert.equal(idle.agent.dispatchBusyState('another-input'), 'busy_other_prompt');
  assert.equal(idle.agent.dispatchBusyState((idleMsg as any).id), 'already_submitted_same_input');

  const toolOk = setupGeminiSilenceTest(t, 'open_tool_completes', {idleMs: 120, toolMs: 800});
  await toolOk.agent.start(toolOk.conversation, toolOk.profile, toolOk.callbacks);
  await toolOk.agent.send(toolOk.input(), []);
  await waitFor(() => toolOk.events.some(([m]) => m === 'turn/completed'));
  assert.equal(toolOk.events.some(([m]) => m === 'gemini/silence_timeout'), false);
  const completedEvt = toolOk.events.find(([m]) => m === 'turn/completed')![1];
  assert.equal(completedEvt.turn.status, 'completed');

  const bgTimeout = setupGeminiSilenceTest(t, 'bg_task_times_out', {idleMs: 120, toolMs: 360});
  await bgTimeout.agent.start(bgTimeout.conversation, bgTimeout.profile, bgTimeout.callbacks);
  const t0 = Date.now();
  await bgTimeout.agent.send(bgTimeout.input(), []);
  await waitFor(() => bgTimeout.events.some(([m]) => m === 'gemini/silence_timeout'));
  const elapsed = Date.now() - t0;
  const bgEvt = bgTimeout.events.find(([m]) => m === 'gemini/silence_timeout')![1];
  assert.equal(bgEvt.mode, 'tool_active');
  assert.equal(bgEvt.timeoutMs, 360);
  assert.equal(bgEvt.openToolCount, 0);
  assert.equal(bgEvt.backgroundTaskCount, 1);
  assert.ok(elapsed >= 280, `expected tool-active timeout (~360ms), got ${elapsed}ms`);
  assert.equal(bgTimeout.agent.dispatchBusyState('next-input'), 'busy_other_prompt');

  // R2-02: synchronous run_command printing launch text in stdout stays in idle mode (120ms), NOT tool_active (800ms)!
  const spoof = setupGeminiSilenceTest(t, 'sync_stdout_spoof', {idleMs: 120, toolMs: 800});
  await spoof.agent.start(spoof.conversation, spoof.profile, spoof.callbacks);
  await spoof.agent.send(spoof.input(), []);
  await waitFor(() => spoof.events.some(([m]) => m === 'gemini/silence_timeout'));
  const spoofEvt = spoof.events.find(([m]) => m === 'gemini/silence_timeout')![1];
  assert.equal(spoofEvt.mode, 'idle');
  assert.equal(spoofEvt.timeoutMs, 120);
  assert.equal(spoofEvt.openToolCount, 0);
  assert.equal(spoofEvt.backgroundTaskCount, 0);
});

test('G158-2 (incl. R1-04): detectGeminiApiErrorText strictly matches whole single-line standalone upstream errors', () => {
  const err400 = detectGeminiApiErrorText('⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.');
  assert.deepEqual(err400, {
    code: 'INVALID_ARGUMENT',
    httpStatus: 400,
    message: 'Request contains an invalid argument.',
    summary: 'INVALID_ARGUMENT (HTTP 400)',
  });
  assert.match(formatGeminiApiInterruptionReason(err400!), /INVALID_ARGUMENT \(HTTP 400\)/);
  assert.match(formatGeminiApiInterruptionReason(err400!), /separate turns/);
  assert.match(formatGeminiApiInterruptionReason(err400!), /\/compact/);

  const err503 = detectGeminiApiErrorText('  ⚠ UNAVAILABLE (code 503): The service is currently unavailable.\n');
  assert.deepEqual(err503, {
    code: 'UNAVAILABLE',
    httpStatus: 503,
    message: 'The service is currently unavailable.',
    summary: 'UNAVAILABLE (HTTP 503)',
  });

  const errNoHttp = detectGeminiApiErrorText('⚠ RESOURCE_EXHAUSTED: Quota exceeded.');
  assert.deepEqual(errNoHttp, {
    code: 'RESOURCE_EXHAUSTED',
    message: 'Quota exceeded.',
    summary: 'RESOURCE_EXHAUSTED',
  });

  // R1-04 negative cases: single LF follow-up line, CRLF double paragraph, inline prose, unknown code
  assert.equal(
    detectGeminiApiErrorText('⚠ UNAVAILABLE (code 503): Service unavailable.\nFollow-up check passed.'),
    null,
  );
  assert.equal(
    detectGeminiApiErrorText('⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\r\n\r\nDetails below.'),
    null,
  );
  assert.equal(
    detectGeminiApiErrorText('I checked the log: it had error ⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.'),
    null,
  );
  assert.equal(detectGeminiApiErrorText('⚠ CUSTOM_UNKNOWN_CODE (code 400): nope'), null);
  assert.equal(detectGeminiApiErrorText(''), null);
  assert.equal(detectGeminiApiErrorText(null), null);
});

test('G158-2: TaskDisposition + LaneView surface "Gemini API error" with/without open plan and never leak stale unfinishedSteps', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  mail.sync([
    {
      entityId: randomUUID(),
      project: 'proj-net',
      entity: 'Net-Worker',
      title: 'Net-Worker',
      charter: '',
      cwd: '.',
      engine: 'gemini',
      profile: '.gemini',
      model: 'gemini-4-neon',
      effort: 'high',
      pool: ['.gemini'],
      autoContinue: false,
      bootstrap: '',
      aliases: [],
    } as any,
  ]);

  const makeChatAndTask = (withOpenPlan: boolean) => {
    const chat = store.create({
      engine: 'gemini',
      profile: '.gemini',
      cwd: '.',
      project: 'proj-net',
      title: 'Net-Worker',
      entity: 'Net-Worker',
      status: 'running',
    });
    const ownerInputId = 'owner-' + randomUUID().slice(0, 8);
    store.enqueue(chat.id, ownerInputId, '1. over active\n2. selector', []);
    store.patchMessage(ownerInputId, {status: 'accepted', nativeTurnId: 'turn-1', continuationMode: 'continue'});
    const bound = tasks.bind(chat.id, ownerInputId, {continuationMode: 'continue'});
    if (withOpenPlan) {
      tasks.update(chat.id, {
        title: 'Routing configuration',
        plan: [
          {step: 'Check parameters', status: 'completed'},
          {step: 'Prepare spec', status: 'in_progress'},
          {step: 'Send to colleague', status: 'pending'},
        ],
      });
    }
    store.patchMessage(ownerInputId, {status: 'completed', completionPending: false});
    store.update(chat.id, {status: 'completed'});
    tasks.finished(chat.id, ownerInputId, 'completed');
    return {chat: store.get(chat.id), ownerInputId, taskId: bound!.id};
  };

  const apiError = detectGeminiApiErrorText('⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.')!;
  const obsBase = (chatId: string) => ({
    identity: {conversationId: chatId, engine: 'gemini' as const, profile: '.gemini', executionHostId: null, nativeSessionId: 's1'},
    execution: {kind: 'local' as const, state: 'idle' as const, activity: {phase: 'idle' as const, reason: ''}},
    policy: {control: {state: 'idle' as const, code: 'IDLE', title: '', reason: '', autoContinue: false}, blockers: []},
    attention: {ownerAction: 'none' as const},
  });

  const caseA = makeChatAndTask(true);
  tasks.disposition.final(caseA.chat.id, caseA.ownerInputId, 'turn-1', {geminiApiError: apiError});
  const taskA = mail.get(caseA.taskId)!;
  assert.equal(taskA.taskDisposition?.outcome?.kind, 'missing_report');
  assert.equal(taskA.taskDisposition?.outcome?.apiError?.code, 'INVALID_ARGUMENT');
  assert.equal(taskA.taskDisposition?.outcome?.apiError?.httpStatus, 400);
  const waitA = projectTaskWait(store.get(caseA.chat.id), taskA)!;
  assert.equal(waitA.kind, 'missing_report');
  assert.equal(waitA.label, 'Gemini API error');
  assert.equal(waitA.unfinishedSteps, 2);
  assert.equal(waitA.canContinue, true);
  assert.match(waitA.reason, /INVALID_ARGUMENT \(HTTP 400\)/);
  const viewA = projectLaneView(obsBase(caseA.chat.id) as any, store.get(caseA.chat.id), undefined, {taskWait: waitA});
  assert.equal(viewA.label, 'Gemini API error');
  assert.equal(viewA.pillLabel, 'Gemini API error');

  const caseB = makeChatAndTask(false);
  tasks.disposition.final(caseB.chat.id, caseB.ownerInputId, 'turn-1', {geminiApiError: apiError});
  const taskB = mail.get(caseB.taskId)!;
  const waitB = projectTaskWait(store.get(caseB.chat.id), taskB)!;
  assert.equal(waitB.kind, 'missing_report');
  assert.equal(waitB.label, 'Gemini API error');
  assert.equal(waitB.unfinishedSteps, undefined);
  assert.equal(waitB.canContinue, true);

  // Stale plan from older owner message A must NOT leak unfinishedSteps onto owner message B's API error
  const ownerB = 'owner-b-' + randomUUID().slice(0, 8);
  store.enqueue(caseA.chat.id, ownerB, 'Clarification B', []);
  store.patchMessage(ownerB, {status: 'accepted', nativeTurnId: 'turn-2', continuationMode: 'continue'});
  tasks.bind(caseA.chat.id, ownerB, {continuationMode: 'continue'});
  store.patchMessage(ownerB, {status: 'completed', completionPending: false});
  store.update(caseA.chat.id, {status: 'completed'});
  tasks.finished(caseA.chat.id, ownerB, 'completed');
  tasks.disposition.final(caseA.chat.id, ownerB, 'turn-2', {geminiApiError: apiError});
  const waitB2 = projectTaskWait(store.get(caseA.chat.id), mail.get(caseA.taskId)!)!;
  assert.equal(waitB2.label, 'Gemini API error');
  assert.equal(waitB2.unfinishedSteps, undefined);

  const caseC = makeChatAndTask(true);
  tasks.disposition.final(caseC.chat.id, caseC.ownerInputId, 'turn-1', {});
  const taskC = mail.get(caseC.taskId)!;
  const waitC = projectTaskWait(store.get(caseC.chat.id), taskC)!;
  assert.equal(waitC.kind, 'missing_report');
  assert.equal(waitC.label, 'Turn ended without a report');
  assert.equal(waitC.unfinishedSteps, 2);
});

test('G158-3 (incl. R1-08): Store.latestGeminiContext uses indexed fallback, rollback-safe cache, sessionId match, and survives pruneActivity()', (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT || os.tmpdir(), 'g158-ctx-'));
  const dbPath = path.join(dir, 'workspace.sqlite');
  const store1 = new Store(dbPath);
  let store2: Store | null = null;
  let store3: Store | null = null;
  t.after(() => {
    try { store1.close(); } catch {}
    try { store2?.close(); } catch {}
    try { store3?.close(); } catch {}
    fs.rmSync(dir, {recursive: true, force: true});
  });

  const chat = store1.create({
    engine: 'gemini',
    profile: '.gemini',
    cwd: dir,
    nativeId: 'sess-A',
  });

  assert.equal(store1.latestGeminiContext(chat.id, 'sess-A'), null);
  assert.equal(store1.latestGeminiContext(chat.id, null), null);
  assert.equal(store1.latestGeminiContext(chat.id, ''), null);

  store1.event(chat.id, 'native', 'gemini/context', {
    sessionId: 'sess-A',
    used: 280_500,
    size: 1_048_576,
    quality: 'observed_session_cumulative',
  });
  const liveCtx = store1.latestGeminiContext(chat.id, 'sess-A');
  assert.equal(liveCtx?.used, 280_500);
  assert.equal(liveCtx?.size, 1_048_576);
  assert.ok(liveCtx?.observedAt);
  assert.equal(store1.latestGeminiContext(chat.id, 'sess-B'), null);

  // Rolled-back transaction must NOT poison cache
  assert.throws(() => {
    store1.transaction(() => {
      store1.event(chat.id, 'native', 'gemini/context', {
        sessionId: 'sess-A',
        used: 999_999,
        size: 1_048_576,
      });
      throw new Error('force rollback');
    });
  }, /force rollback/);
  assert.equal(store1.latestGeminiContext(chat.id, 'sess-A')?.used, 280_500);
  store1.close();

  // Cold-start Store reads from SQLite via indexed fallback
  store2 = new Store(dbPath);
  assert.equal(store2.latestGeminiContext(chat.id, 'sess-A')?.used, 280_500);
  assert.equal(store2.latestGeminiContext(chat.id, 'sess-B'), null);

  // R1-08: pruneActivity after >2000 newer non-context events MUST preserve latest gemini/context across Store reopen!
  store2.transaction(() => {
    const stmt = store2!.db.prepare(
      "INSERT INTO events(conversation_id,type,title,body,created_at) VALUES(?,?,?,?,?)",
    );
    const ts = new Date().toISOString();
    for (let i = 0; i < 2010; i++) {
      stmt.run(chat.id, 'log', 'noise', JSON.stringify({i}), ts);
    }
  });
  store2.pruneActivity();
  assert.equal(store2.latestGeminiContext(chat.id, 'sess-A')?.used, 280_500);
  store2.close();

  store3 = new Store(dbPath);
  assert.equal(store3.latestGeminiContext(chat.id, 'sess-A')?.used, 280_500);
});

test('G158-3 (incl. R1-07 & R1-09): resolveHeaderGeminiContext guards nativeId drift; desktop & mobile GeminiContextHintChip render cleanly', () => {
  // R1-07: same conversation.id with mismatched nativeId must return null!
  const usage = {used: 412_000, size: 1_048_576, observedAt: '2026-12-08T10:00:00Z'};
  assert.deepEqual(
    resolveHeaderGeminiContext(
      {id: 'c1', engine: 'gemini', nativeId: 'sess-1'},
      {conversation: {id: 'c1', engine: 'gemini', nativeId: 'sess-1'}, geminiContext: usage},
    ),
    usage,
  );
  assert.equal(
    resolveHeaderGeminiContext(
      {id: 'c1', engine: 'gemini', nativeId: 'sess-2'},
      {conversation: {id: 'c1', engine: 'gemini', nativeId: 'sess-1'}, geminiContext: usage},
    ),
    null,
  );
  assert.equal(
    resolveHeaderGeminiContext(
      {id: 'c1', engine: 'gemini', nativeId: null},
      {conversation: {id: 'c1', engine: 'gemini', nativeId: null}, geminiContext: usage},
    ),
    null,
  );
  assert.equal(
    resolveHeaderGeminiContext(
      {id: 'c1', engine: 'codex', nativeId: 'sess-1'},
      {conversation: {id: 'c1', engine: 'gemini', nativeId: 'sess-1'}, geminiContext: usage},
    ),
    null,
  );

  assert.equal(geminiContextWarning(null), null);
  assert.equal(geminiContextWarning({used: GEMINI_CONTEXT_WARN_TOKENS - 1, size: 1_048_576}), null);
  assert.equal(geminiContextWarning({used: 300_000, size: 0}), null);

  const warn = geminiContextWarning({used: GEMINI_CONTEXT_WARN_TOKENS, size: 1_048_576})!;
  assert.equal(warn.level, 'warn');
  assert.equal(warn.chipLabel, '250k ctx');
  assert.equal(warn.percent, 24);

  const high = geminiContextWarning({used: GEMINI_CONTEXT_HIGH_TOKENS + 12_000, size: 1_048_576})!;
  assert.equal(high.level, 'high');
  assert.equal(high.chipLabel, '412k ctx');
  assert.equal(high.percent, 39);

  const baseSettings = {
    current: {
      model: {text: 'Gemini 4 Neon', value: 'gemini-4-neon', title: 'Model'},
      effort: {text: 'high', value: 'high', title: 'Effort'},
      serviceTier: {text: 'standard', value: null, title: 'Speed'},
    },
  };

  const codexHtml = renderToStaticMarkup(
    React.createElement(ChatHeaderControls, {
      chat: {id: 'c-codex', engine: 'codex', profile: '.codex', model: 'gpt-6.2-astra', effort: 'high'},
      ready: true,
      settings: baseSettings,
      hostLabel: 'HOST-ALPHA',
      onSettings: () => {},
      contextUsage: {used: 450_000, size: 1_048_576},
    }),
  );
  assert.doesNotMatch(codexHtml, /header-context-hint/);

  const geminiLowHtml = renderToStaticMarkup(
    React.createElement(ChatHeaderControls, {
      chat: {id: 'c-g1', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon', effort: 'high'},
      ready: true,
      settings: baseSettings,
      hostLabel: 'HOST-ALPHA',
      onSettings: () => {},
      contextUsage: {used: 180_000, size: 1_048_576},
    }),
  );
  assert.doesNotMatch(geminiLowHtml, /header-context-hint/);

  const geminiWarnHtml = renderToStaticMarkup(
    React.createElement(ChatHeaderControls, {
      chat: {id: 'c-g2', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon', effort: 'high'},
      ready: true,
      settings: baseSettings,
      hostLabel: 'HOST-ALPHA',
      onSettings: () => {},
      contextUsage: {used: 280_000, size: 1_048_576},
    }),
  );
  assert.match(geminiWarnHtml, /header-context-hint header-chip-btn level-warn/);
  assert.match(geminiWarnHtml, /280k ctx/);

  // R1-09: standalone mobile chip renders with mobile-only wrapper class
  const mobileChipHtml = renderToStaticMarkup(
    React.createElement(GeminiContextHintChip, {
      chat: {id: 'c-g3', engine: 'gemini', profile: '.gemini', nativeId: 's3'},
      ready: true,
      contextUsage: {used: 420_000, size: 1_048_576},
      className: 'header-inline-controls header-context-mobile-only',
    }),
  );
  assert.match(mobileChipHtml, /header-inline-controls header-context-mobile-only/);
  assert.match(mobileChipHtml, /header-context-hint header-chip-btn level-high/);
  assert.match(mobileChipHtml, /420k ctx/);

  // R2-03: desktop/tablet hide rule must use >=4-class specificity before @media (max-width: 780px) so 781..1100px never shows 2 chips
  const popCss = fs.readFileSync(new URL('../ui/header-popovers.css', import.meta.url), 'utf8');
  const hideIdx = popCss.indexOf('.workspace-header.has-chat .header-inline-controls.header-context-mobile-only');
  const mediaIdx = popCss.indexOf('@media (max-width: 780px)');
  assert.ok(hideIdx >= 0 && mediaIdx > hideIdx, '4-class desktop/tablet hide rule must precede @media (max-width: 780px)');
});

test('G158-4 (incl. R1-05): send_work rejects waiting_owner deadlock for same branch (including cause-without-parent), preserving idempotency, notes, unrelated senders, and post-cancel resend', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);

  mail.sync([
    {entityId: randomUUID(), project: 'proj-net', entity: 'Net-Worker', title: 'Net-Worker', charter: '', cwd: '.', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon', effort: 'high', pool: ['.gemini'], autoContinue: false, bootstrap: '', aliases: []} as any,
    {entityId: randomUUID(), project: 'proj-mobile', entity: 'Mobile', title: 'Mobile', charter: '', cwd: '.', engine: 'codex', profile: '.codex', model: 'gpt-6.2-astra', effort: 'high', pool: ['.codex'], autoContinue: false, bootstrap: '', aliases: []} as any,
    {entityId: randomUUID(), project: 'proj-other', entity: 'Other', title: 'Other', charter: '', cwd: '.', engine: 'codex', profile: '.codex', model: 'gpt-6.2-astra', effort: 'high', pool: ['.codex'], autoContinue: false, bootstrap: '', aliases: []} as any,
  ]);
  const netEnt = mail.resolve('proj-net/Net-Worker');
  const mobileEnt = mail.resolve('proj-mobile/Mobile');
  const otherEnt = mail.resolve('proj-other/Other');

  const netChat = store.create({engine: 'gemini', profile: '.gemini', cwd: '.', project: 'proj-net', entity: 'Net-Worker', title: 'Net-Worker'});
  const mobileChat = store.create({engine: 'codex', profile: '.codex', cwd: '.', project: 'proj-mobile', entity: 'Mobile', title: 'Mobile'});
  const otherChat = store.create({engine: 'codex', profile: '.codex', cwd: '.', project: 'proj-other', entity: 'Other', title: 'Other'});

  // Mobile's own owner-chat task in waiting_owner must NOT trigger false positive
  const mobileOwnTask = tasks.create(mobileChat.id, 'mobile-own-task-1', 'Own chat', 'Own goal');
  mobileOwnTask.status = 'waiting_owner';
  mail.save(mobileOwnTask);

  const rootTask1 = tasks.create(netChat.id, 'net-root-task-1', 'DeviceA Tether', 'Goal');
  const w1 = mail.submit(netEnt.id, {
    to: mobileEnt.id,
    key: 'device-a-preflight-v1',
    text: 'Preflight DeviceA',
    parent: rootTask1.id,
    cause: rootTask1.id,
    rejectWaitingOwnerDeadlock: true,
  }).work;
  w1.status = 'waiting_owner';
  w1.conversationId = mobileChat.id;
  w1.reason = 'Stop-gate: need owner confirmation';
  mail.save(w1);

  // 1. Replacement task w2 rejected; with verified canCancelBlockingWork=true suggests cancel_work
  assert.throws(
    () =>
      mail.submit(netEnt.id, {
        to: mobileEnt.id,
        key: 'device-a-impl-v2',
        text: 'Implement v2',
        parent: rootTask1.id,
        cause: rootTask1.id,
        rejectWaitingOwnerDeadlock: true,
        canCancelBlockingWork: () => true,
      }),
    (err: any) =>
      err?.status === 409 &&
      err?.code === 'RECIPIENT_WAITING_OWNER_BLOCKED' &&
      err?.blockingWorkId === w1.id &&
      err?.notAccepted === true &&
      String(err?.message).includes(`cancel_work(id="${w1.id}"`),
  );

  // 2. Without proven cancel authority (default fail-closed), MUST NOT suggest cancel_work
  assert.throws(
    () =>
      mail.submit(netEnt.id, {
        to: mobileEnt.id,
        key: 'device-a-impl-v2-noauth',
        text: 'Implement v2',
        parent: rootTask1.id,
        cause: rootTask1.id,
        rejectWaitingOwnerDeadlock: true,
      }),
    (err: any) =>
      err?.status === 409 &&
      err?.code === 'RECIPIENT_WAITING_OWNER_BLOCKED' &&
      err?.blockingWorkId === w1.id &&
      String(err.message).includes('child approval bar') &&
      String(err.message).includes('directly in') &&
      !String(err?.message).includes('cancel_work'),
  );

  // 3. R1-05: different sender (Other) with shared cause.root (via note) and NO parent MUST STILL be blocked!
  const branchNote = mail.submit(netEnt.id, {
    to: otherEnt.id,
    key: 'note-to-other-branch',
    text: 'Branch note',
    kind: 'note',
    cause: rootTask1.id,
    rejectWaitingOwnerDeadlock: true,
  }).work;
  assert.equal(branchNote.root, rootTask1.id);
  assert.throws(
    () =>
      mail.submit(otherEnt.id, {
        to: mobileEnt.id,
        key: 'other-from-branch-note',
        text: 'Task caused by branch note without parent',
        kind: 'task',
        cause: branchNote.id,
        rejectWaitingOwnerDeadlock: true,
      }),
    (err: any) =>
      err?.status === 409 &&
      err?.code === 'RECIPIENT_WAITING_OWNER_BLOCKED' &&
      err?.blockingWorkId === w1.id,
  );

  // 4. Exact idempotent retry of w1's own key MUST still succeed as duplicate
  const dup = mail.submit(netEnt.id, {
    to: mobileEnt.id,
    key: 'device-a-preflight-v1',
    text: 'Preflight DeviceA',
    parent: rootTask1.id,
    cause: rootTask1.id,
    rejectWaitingOwnerDeadlock: true,
  });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.work.id, w1.id);

  // 5. kind='note' is NOT blocked
  const note = mail.submit(netEnt.id, {
    to: mobileEnt.id,
    key: 'device-a-note-info-1',
    text: 'FYI note',
    kind: 'note',
    cause: rootTask1.id,
    rejectWaitingOwnerDeadlock: true,
  });
  assert.equal(note.duplicate, false);

  // 6. Truly unrelated sender & unrelated root (Other -> Mobile) is NOT blocked
  const otherRoot = tasks.create(otherChat.id, 'other-root-task-1', 'Other', 'Goal');
  const otherWork = mail.submit(otherEnt.id, {
    to: mobileEnt.id,
    key: 'other-task-key-1',
    text: 'Independent task',
    parent: otherRoot.id,
    cause: otherRoot.id,
    rejectWaitingOwnerDeadlock: true,
  });
  assert.equal(otherWork.duplicate, false);

  // 7. After cancelling w1 via cancelTree, sending device-a-impl-v2 succeeds cleanly!
  mail.cancelTree(w1.id, {reason: 'Replaced by v2'});
  const w2 = mail.submit(netEnt.id, {
    to: mobileEnt.id,
    key: 'device-a-impl-v2',
    text: 'Implement v2',
    parent: rootTask1.id,
    cause: rootTask1.id,
    rejectWaitingOwnerDeadlock: true,
  });
  assert.equal(w2.duplicate, false);
  assert.equal(w2.work.status, 'queued');
});

test('G158-4 (R1-06 & R1-10): HTTP internal routes share cancel_work authority (respecting stopped root) and serialize blockingWorkId in 409 JSON', async (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT || os.tmpdir(), 'g158-http-'));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);

  mail.sync([
    {entityId: randomUUID(), project: 'proj-net', entity: 'Net-Worker', title: 'Net-Worker', charter: '', cwd: dir, engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon', effort: 'high', pool: ['.gemini'], autoContinue: false, bootstrap: '', aliases: []} as any,
    {entityId: randomUUID(), project: 'proj-l1', entity: 'Level1', title: 'Level1', charter: '', cwd: dir, engine: 'codex', profile: '.codex', model: 'gpt-6.2-astra', effort: 'high', pool: ['.codex'], autoContinue: false, bootstrap: '', aliases: []} as any,
    {entityId: randomUUID(), project: 'proj-mid', entity: 'Middle', title: 'Middle', charter: '', cwd: dir, engine: 'codex', profile: '.codex', model: 'gpt-6.2-astra', effort: 'high', pool: ['.codex'], autoContinue: false, bootstrap: '', aliases: []} as any,
    {entityId: randomUUID(), project: 'proj-mobile', entity: 'Mobile', title: 'Mobile', charter: '', cwd: dir, engine: 'codex', profile: '.codex', model: 'gpt-6.2-astra', effort: 'high', pool: ['.codex'], autoContinue: false, bootstrap: '', aliases: []} as any,
  ]);
  const netEnt = mail.resolve('proj-net/Net-Worker');
  const l1Ent = mail.resolve('proj-l1/Level1');
  const midEnt = mail.resolve('proj-mid/Middle');
  const mobileEnt = mail.resolve('proj-mobile/Mobile');

  const netChat = store.create({engine: 'gemini', profile: '.gemini', cwd: dir, project: 'proj-net', entity: 'Net-Worker', title: 'Net-Worker', status: 'running'});
  const midChat = store.create({engine: 'codex', profile: '.codex', cwd: dir, project: 'proj-mid', entity: 'Middle', title: 'Middle', status: 'running'});
  const mobileChat = store.create({engine: 'codex', profile: '.codex', cwd: dir, project: 'proj-mobile', entity: 'Mobile', title: 'Mobile', status: 'completed'});

  // Active owner input & task on Net-Worker
  const netInputId = 'owner-net-' + randomUUID().slice(0, 8);
  store.enqueue(netChat.id, netInputId, 'Configure DeviceA', []);
  store.patchMessage(netInputId, {status: 'accepted', nativeTurnId: 'turn-net-1', continuationMode: 'continue'});
  const rootTask = ownerTasks.bind(netChat.id, netInputId, {continuationMode: 'continue'})!;

  // R2-01: 2nd-level nested chain (Root -> Level1 -> Middle) where Middle's autoDispatch receipt has
  // ONLY ownerConversationId (NO ownerTaskId), matching src/manager-dispatch-loop.ts:580-584!
  const l1Work = mail.submit(netEnt.id, {
    to: l1Ent.id,
    key: 'l1-work-key-1',
    text: 'Delegate to Middle',
    parent: rootTask.id,
    cause: rootTask.id,
  }).work;
  l1Work.status = 'waiting_children';
  mail.save(l1Work);

  const midWork = mail.submit(l1Ent.id, {
    to: midEnt.id,
    key: 'mid-work-key-1',
    text: 'Coordinate Mobile',
    parent: l1Work.id,
    cause: l1Work.id,
  }).work;
  const midInputId = 'work-mid-' + randomUUID().slice(0, 8);
  store.enqueue(midChat.id, midInputId, 'Coordinate Mobile', []);
  store.patchMessage(midInputId, {status: 'accepted', workId: midWork.id, nativeTurnId: 'turn-mid-1'});
  midWork.status = 'running';
  midWork.conversationId = midChat.id;
  midWork.messageId = midInputId;
  midWork.autoDispatch = {
    version: 1,
    workId: midWork.id,
    conversationId: midChat.id,
    inputId: midInputId,
    expectedStopRevision: 'rev',
    policyUpdatedAt: Date.now(),
    autoDispatchSince: Date.now(),
    cutoffWorkRowId: 0,
    ownerConversationId: netChat.id,
    // Intentionally omit ownerTaskId & ownerInputId (real 2nd-level receipt shape!)
  } as any;
  mail.save(midWork);

  // Leaf work leafWork from Middle -> Mobile in waiting_owner
  const leafWork = mail.submit(midEnt.id, {
    to: mobileEnt.id,
    key: 'leaf-work-v1',
    text: 'Mobile preflight',
    parent: midWork.id,
    cause: midWork.id,
  }).work;
  leafWork.status = 'waiting_owner';
  leafWork.conversationId = mobileChat.id;
  mail.save(leafWork);

  const stoppedChats = new Set<string>();
  const ctx = createTestManagerContext({
    cfg: {runtime: dir, work: dir, cache: dir, projects: dir} as any,
    store,
    workspaceMail: mail,
    ownerTasks,
    submitWorkspaceWork: (from, input) => mail.submit(from, input),
    laneStopDecision: (c) => (stoppedChats.has(c.id) ? ({code: 'OWNER_LANE_STOP'} as any) : null),
    body: async (req) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      return raw.trim() ? JSON.parse(raw) : {};
    },
  });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const parts = url.pathname.split('/').filter(Boolean);
      if (await handleManagerInternalRoute(req, res, url, parts, ctx)) return;
      res.writeHead(404);
      res.end();
    } catch (e: any) {
      if (isCommandRejectedError(e) || e?.notAccepted === true) {
        res.writeHead(e.status || 409, {'Content-Type': 'application/json'});
        res.end(JSON.stringify(commandRejectedBody(e)));
        return;
      }
      res.writeHead(e?.status || 400, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({error: e?.message || String(e)}));
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  // 1. Root lane is STOPPED while Middle runs -> send_work returns 409 with blockingWorkId AND MUST NOT suggest cancel_work!
  stoppedChats.add(netChat.id);
  const resStoppedSend = await fetch(`${base}/internal/conversations/${midChat.id}/send_work`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({to: 'proj-mobile/Mobile', key: 'leaf-work-v2', text: 'Retry v2'}),
  });
  assert.equal(resStoppedSend.status, 409);
  const bodyStoppedSend: any = await resStoppedSend.json();
  assert.equal(bodyStoppedSend.code, 'RECIPIENT_WAITING_OWNER_BLOCKED');
  assert.equal(bodyStoppedSend.notAccepted, true);
  assert.equal(bodyStoppedSend.blockingWorkId, leafWork.id);
  assert.doesNotMatch(bodyStoppedSend.error, /cancel_work/);

  // Confirm cancel_work ALSO rejects while root is stopped (shared authority parity!)
  const resStoppedCancel = await fetch(`${base}/internal/conversations/${midChat.id}/cancel_work`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({id: leafWork.id}),
  });
  assert.equal(resStoppedCancel.status, 400);
  const bodyStoppedCancel: any = await resStoppedCancel.json();
  assert.match(bodyStoppedCancel.error, /Stop/);

  // 2. R2-04: Recipient in reconciling state -> 409 with blockingWorkId, warns about reconciling, MUST NOT suggest cancel_work!
  stoppedChats.delete(netChat.id);
  store.update(mobileChat.id, {status: 'reconciling'});
  const resReconcilingSend = await fetch(`${base}/internal/conversations/${midChat.id}/send_work`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({to: 'proj-mobile/Mobile', key: 'leaf-work-v2', text: 'Retry v2'}),
  });
  assert.equal(resReconcilingSend.status, 409);
  const bodyReconciling: any = await resReconcilingSend.json();
  assert.equal(bodyReconciling.code, 'RECIPIENT_WAITING_OWNER_BLOCKED');
  assert.equal(bodyReconciling.blockingWorkId, leafWork.id);
  assert.match(bodyReconciling.error, /reconciling|reconciliation/i);
  assert.doesNotMatch(bodyReconciling.error, /cancel_work/);

  // 3. Root lane is NOT stopped & recipient settled -> send_work returns 409 with blockingWorkId AND suggests cancel_work(id=...)!
  store.update(mobileChat.id, {status: 'completed'});
  const resActiveSend = await fetch(`${base}/internal/conversations/${midChat.id}/send_work`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({to: 'proj-mobile/Mobile', key: 'leaf-work-v2', text: 'Retry v2'}),
  });
  assert.equal(resActiveSend.status, 409);
  const bodyActiveSend: any = await resActiveSend.json();
  assert.equal(bodyActiveSend.code, 'RECIPIENT_WAITING_OWNER_BLOCKED');
  assert.equal(bodyActiveSend.blockingWorkId, leafWork.id);
  assert.match(bodyActiveSend.error, /owner's direct decision/);
  assert.match(bodyActiveSend.error, /child approval bar/);
  assert.match(bodyActiveSend.error, /Only if abandoning/);
  assert.doesNotMatch(bodyActiveSend.error, /retry send_work/);
  assert.match(bodyActiveSend.error, new RegExp(`cancel_work\\(id="${leafWork.id}"`));

  // Following the hint: cancel_work succeeds (200), then send_work succeeds (200)!
  const resCancelOk = await fetch(`${base}/internal/conversations/${midChat.id}/cancel_work`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({id: leafWork.id, reason: 'Superseded by v2'}),
  });
  assert.equal(resCancelOk.status, 200);
  const resSendOk = await fetch(`${base}/internal/conversations/${midChat.id}/send_work`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({to: 'proj-mobile/Mobile', key: 'leaf-work-v2', text: 'Retry v2'}),
  });
  assert.equal(resSendOk.status, 200);
});
