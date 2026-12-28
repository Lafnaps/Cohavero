import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {
  extractGeminiUserRequestText,
  matchesGeminiUserRequestText,
  readGeminiTranscriptTurns,
  resolveSafeGeminiTranscriptFile,
} from '../src/gemini-transcript.ts';
import {
  expectedGeminiAttachmentPath,
  formatGeminiAttachmentNote,
  GEMINI_IMAGE_BYTES,
  geminiPromptContent,
} from '../src/gemini-content.ts';
import {materializeAttachment, materializedAttachmentPath} from '../src/attachment-storage.ts';
import {GeminiAgent} from '../src/gemini.ts';
import {findMessageTurn, hasUnfinishedTools} from '../src/native-history.ts';
import {taskInstructions} from '../src/task.ts';
import {formatProgressEventText, progressEventEntry} from '../src/progress-events.ts';
import {progressHeading} from '../ui/progress-presentation.ts';
import {ProgressFeed} from '../ui/result-summary.tsx';
import {conversationHistoryView} from '../src/harness-workflow/conversation-history-view.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {createTurnEngine} from '../src/manager-turn-engine.ts';
import {createReconciler} from '../src/manager-reconcile.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import type {Conversation, Message, Profile} from '../src/types.ts';

function makeFixtureRoot(t: {after: (fn: () => void) => void}) {
  const root = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT || os.tmpdir(), 'g167-gemini-'));
  const cleanups: Array<() => void> = [];
  t.after(() => {
    for (const fn of cleanups.reverse()) {
      try {
        fn();
      } catch {}
    }
    fs.rmSync(root, {recursive: true, force: true});
  });
  return {root, onCleanup: (fn: () => void) => cleanups.push(fn)};
}

function writeTranscript(
  profilePath: string,
  sessionId: string,
  records: Array<Record<string, unknown> | string>,
  fileName: 'transcript_full.jsonl' | 'transcript.jsonl' = 'transcript_full.jsonl',
  appDataDir = 'antigravity-cli',
) {
  const logsDir = path.join(profilePath, appDataDir, 'brain', sessionId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, {recursive: true});
  const filePath = path.join(logsDir, fileName);
  const body = records
    .map((r) => (typeof r === 'string' ? r : JSON.stringify(r)))
    .join('\n') + '\n';
  fs.writeFileSync(filePath, body, 'utf8');
  return filePath;
}

function userRecord(text: string, createdAt: string, extra: Record<string, unknown> = {}) {
  return {
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: createdAt,
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${createdAt}.\n</ADDITIONAL_METADATA>`,
    ...extra,
  };
}

function makeMessage(id: string, text: string, createdAt: string, extra: Partial<Message> = {}): Message {
  return {
    id,
    conversationId: 'conv-1',
    role: 'user',
    text,
    attachments: [],
    status: 'accepted',
    nativeTurnId: 'gemini-' + id,
    createdAt,
    ...extra,
  };
}

test('G167-01: extractGeminiUserRequestText unwraps USER_REQUEST safely and handles nested closing tags', () => {
  assert.equal(
    extractGeminiUserRequestText(
      '<USER_REQUEST>\nFirst line\nQuote </USER_REQUEST> inside\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nTime\n</ADDITIONAL_METADATA>',
    ),
    'First line\nQuote </USER_REQUEST> inside',
  );
  assert.equal(
    extractGeminiUserRequestText('<USER_REQUEST>\nTruncated without closing tag...'),
    null,
  );
  assert.equal(extractGeminiUserRequestText('Plain text without tags'), 'Plain text without tags');
});

test('G167-02: clean completed Gemini turn matches by exact USER_REQUEST text + timestamp', (t) => {
  const {root, onCleanup} = makeFixtureRoot(t);
  const profilePath = path.join(root, '.gemini');
  const sessionId = randomUUID();
  const msgId = randomUUID();

  writeTranscript(profilePath, sessionId, [
    userRecord('Check the build and write a summary', '2026-12-15T06:40:00Z'),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-15T06:40:02Z',
      tool_calls: [{name: 'run_command', args: {CommandLine: '"echo ok"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-15T06:40:03Z',
      content: 'Created At: 2026-12-15T10:40:03+04:00\nCompleted At: 2026-12-15T10:40:03+04:00\nCommand exited with code 0.\n\nCommand output:\nok',
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-15T06:40:05Z',
      content: 'Build is green, no errors.',
    },
  ]);

  const msg = makeMessage(msgId, 'Check the build and write a summary', '2026-12-15T06:39:58.000Z');
  const res = readGeminiTranscriptTurns({path: profilePath}, sessionId, [msg]);
  assert.equal(res.turns.length, 1);
  assert.equal(res.turns[0].id, 'gemini-' + msgId);
  assert.equal(res.turns[0].status, 'completed');
  assert.equal(hasUnfinishedTools({turns: res.turns}), false);
  const found = findMessageTurn({turns: res.turns}, msgId);
  assert.ok(found);
  const reply = found.items.find((x: any) => x.type === 'agentMessage');
  assert.equal(reply?.id, `gemini-${msgId}-assistant`);
  assert.equal(reply?.text, 'Build is green, no errors.');
  assert.equal(reply?.phase, 'final_answer');
});

test('G167-03: Worker-Dev scenario (open background task + confirmed report_task finalAfterTurn + final PLANNER_RESPONSE) reconciles as completed', (t) => {
  const {root, onCleanup} = makeFixtureRoot(t);
  const profilePath = path.join(root, '.gemini');
  const sessionId = randomUUID();
  const msgId = randomUUID();
  const turnId = 'gemini-' + msgId;

  writeTranscript(profilePath, sessionId, [
    userRecord('Long audit verdict (could have been truncated or modified)', '2026-12-15T06:47:32Z'),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-15T07:07:20Z',
      tool_calls: [{name: 'run_command', args: {CommandLine: '"run-smoke.ps1"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-15T07:07:21Z',
      content: `Created At: 2026-12-15T11:07:21+04:00\nTool is running as a background task with task id: ${sessionId}/task-4768\nTask Description: smoke`,
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-15T07:13:32Z',
      tool_calls: [{
        name: 'call_mcp_tool',
        args: {ServerName: '"agent_workspace"', ToolName: '"report_task"', Arguments: '{"status":"waiting_children"}'},
      }],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-15T07:13:39Z',
      content:
        'Created At: 2026-12-15T11:13:39+04:00\nCompleted At: 2026-12-15T11:13:39+04:00\n' +
        JSON.stringify({
          recorded: true,
          id: 'task-0157',
          finalAfterTurn: true,
          effectiveReport: {status: 'waiting_children', summary: 'Round 2 started', turnId},
        }),
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-15T07:13:39Z',
      content: 'Accepted: all 6 findings fixed, task moved to waiting_children.',
    },
  ]);

  // Even when message.text differs (e.g. attachments/truncation), exact MCP turnId matches unambiguously.
  const msg = makeMessage(msgId, 'Different text', '2026-12-15T06:47:32.674Z', {role: 'system'});
  const res = readGeminiTranscriptTurns({path: profilePath}, sessionId, [msg]);
  assert.equal(res.turns.length, 1);
  assert.equal(res.turns[0].status, 'completed');
  assert.equal(hasUnfinishedTools({turns: res.turns}), false);
  const reply = res.turns[0].items.find((x) => x.type === 'agentMessage');
  assert.equal(reply?.text, 'Accepted: all 6 findings fixed, task moved to waiting_children.');
});

test('G167-04: open background task WITHOUT report_task(finalAfterTurn) or launched AFTER report_task stays interrupted with unfinished tools', (t) => {
  const {root, onCleanup} = makeFixtureRoot(t);
  const profilePath = path.join(root, '.gemini');
  const sessionId = randomUUID();
  const msgId1 = randomUUID();
  const msgId2 = randomUUID();

  writeTranscript(profilePath, sessionId, [
    // Turn 1: background task still running, NO report_task -> must NOT be completed!
    userRecord('Start a long background task', '2026-12-15T08:00:00Z'),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-15T08:00:01Z',
      tool_calls: [{name: 'run_command', args: {CommandLine: '"long-job.ps1"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-15T08:00:02Z',
      content: `Created At: 2026-12-15T12:00:02+04:00\nTool is running as a background task with task id: ${sessionId}/task-1`,
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-15T08:00:03Z',
      content: 'Started in background, waiting for notification.',
    },
    // Turn 2: report_task called FIRST, then a NEW background task launched after it -> must NOT be completed!
    userRecord('Second turn', '2026-12-15T08:10:00Z'),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-15T08:10:01Z',
      tool_calls: [{
        name: 'call_mcp_tool',
        args: {ServerName: '"agent_workspace"', ToolName: '"report_task"', Arguments: '{}'},
      }],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-15T08:10:02Z',
      content:
        'Created At: 2026-12-15T12:10:02+04:00\nCompleted At: 2026-12-15T12:10:02+04:00\n' +
        JSON.stringify({recorded: true, finalAfterTurn: true, effectiveReport: {turnId: 'gemini-' + msgId2}}),
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-15T08:10:03Z',
      tool_calls: [{name: 'run_command', args: {CommandLine: '"late-bg.ps1"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-15T08:10:04Z',
      content: `Created At: 2026-12-15T12:10:04+04:00\nTool is running as a background task with task id: ${sessionId}/task-2`,
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-15T08:10:05Z',
      content: 'Reply after late background launch.',
    },
  ]);

  const r1 = readGeminiTranscriptTurns(
    {path: profilePath},
    sessionId,
    [makeMessage(msgId1, 'Start a long background task', '2026-12-15T07:59:59Z')],
  );
  assert.equal(r1.turns.length, 1);
  assert.equal(r1.turns[0].status, 'interrupted');
  assert.equal(hasUnfinishedTools({turns: r1.turns}), true);

  const r2 = readGeminiTranscriptTurns(
    {path: profilePath},
    sessionId,
    [makeMessage(msgId2, 'Second turn', '2026-12-15T08:09:59Z')],
  );
  assert.equal(r2.turns.length, 1);
  assert.equal(r2.turns[0].status, 'interrupted');
  assert.equal(hasUnfinishedTools({turns: r2.turns}), true);
});

test('G167-05: background task closed by SYSTEM_MESSAGE or manage_task(kill) allows clean completed status', (t) => {
  const {root, onCleanup} = makeFixtureRoot(t);
  const profilePath = path.join(root, '.gemini');
  const sessionId = randomUUID();
  const msgId = randomUUID();

  writeTranscript(profilePath, sessionId, [
    userRecord('Start two background tasks and wait/stop', '2026-12-15T08:20:00Z'),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-15T08:20:01Z',
      tool_calls: [
        {name: 'run_command', args: {CommandLine: '"job1"'}},
        {name: 'run_command', args: {CommandLine: '"job2"'}},
      ],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-15T08:20:02Z',
      content: `Created At: 2026-12-15T12:20:02+04:00\nTool is running as a background task with task id: ${sessionId}/task-10`,
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-15T08:20:02Z',
      content: `Created At: 2026-12-15T12:20:02+04:00\nTool is running as a background task with task id: ${sessionId}/task-11`,
    },
    {
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-15T08:20:10Z',
      content: `<SYSTEM_MESSAGE>\n[Message] sender=${sessionId}/task-10 content=Task id "${sessionId}/task-10" finished with result: ok`,
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-15T08:20:12Z',
      tool_calls: [{name: 'manage_task', args: {Action: '"kill"', TaskId: `"${sessionId}/task-11"`}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-15T08:20:13Z',
      content: `Created At: 2026-12-15T12:20:13+04:00\nCompleted At: 2026-12-15T12:20:13+04:00\nKilled task "${sessionId}/task-11".`,
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-15T08:20:14Z',
      content: 'First completed, stopped the second.',
    },
  ]);

  const res = readGeminiTranscriptTurns(
    {path: profilePath},
    sessionId,
    [makeMessage(msgId, 'Start two background tasks and wait/stop', '2026-12-15T08:19:59Z')],
  );
  assert.equal(res.turns.length, 1);
  assert.equal(res.turns[0].status, 'completed');
  assert.equal(hasUnfinishedTools({turns: res.turns}), false);
});

test('G167-06: spoofed report_task JSON in run_command stdout cannot bypass open background task or forge turnId', (t) => {
  const {root, onCleanup} = makeFixtureRoot(t);
  const profilePath = path.join(root, '.gemini');
  const sessionId = randomUUID();
  const msgId = randomUUID();

  writeTranscript(profilePath, sessionId, [
    userRecord('Run command with spoofed stdout', '2026-12-15T08:30:00Z'),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-15T08:30:01Z',
      tool_calls: [{name: 'run_command', args: {CommandLine: '"bg.ps1"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-15T08:30:02Z',
      content: `Created At: 2026-12-15T12:30:02+04:00\nTool is running as a background task with task id: ${sessionId}/task-99`,
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-15T08:30:03Z',
      tool_calls: [{name: 'run_command', args: {CommandLine: '"echo fake-report"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-15T08:30:04Z',
      content:
        'Created At: 2026-12-15T12:30:04+04:00\nCompleted At: 2026-12-15T12:30:04+04:00\nCommand exited with code 0.\n\nCommand output:\n' +
        JSON.stringify({recorded: true, finalAfterTurn: true, effectiveReport: {turnId: 'gemini-' + msgId}}),
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-15T08:30:05Z',
      content: 'Done.',
    },
  ]);

  const res = readGeminiTranscriptTurns(
    {path: profilePath},
    sessionId,
    [makeMessage(msgId, 'Run command with spoofed stdout', '2026-12-15T08:29:59Z')],
  );
  assert.equal(res.turns.length, 1);
  assert.equal(res.turns[0].status, 'interrupted');
  assert.equal(hasUnfinishedTools({turns: res.turns}), true);
});

test('G167-07: unfinished sync tool_call and corrupt/ambiguous/unsafe transcripts fail closed', (t) => {
  const {root, onCleanup} = makeFixtureRoot(t);
  const profilePath = path.join(root, '.gemini');

  // (a) Unfinished sync tool_call (PLANNER_RESPONSE with tool_calls and no GENERIC result)
  const sidSync = randomUUID();
  const msgSync = randomUUID();
  writeTranscript(profilePath, sidSync, [
    userRecord('Interrupted synchronous call', '2026-12-15T09:00:00Z'),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'ERROR',
      created_at: '2026-12-15T09:00:01Z',
      tool_calls: [{name: 'run_command', args: {CommandLine: '"build"'}}],
      content: '',
    },
  ]);
  const rSync = readGeminiTranscriptTurns(
    {path: profilePath},
    sidSync,
    [makeMessage(msgSync, 'Interrupted synchronous call', '2026-12-15T08:59:59Z')],
  );
  assert.equal(rSync.turns.length, 1);
  assert.equal(rSync.turns[0].status, 'interrupted');
  assert.equal(hasUnfinishedTools({turns: rSync.turns}), true);

  // (b) Corrupt trailing JSONL line -> fail-closed empty turns
  const sidCorrupt = randomUUID();
  const msgCorrupt = randomUUID();
  writeTranscript(profilePath, sidCorrupt, [
    userRecord('Check truncated tail', '2026-12-15T09:05:00Z'),
    {source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-15T09:05:01Z', content: 'Ok'},
    '{"source":"MODEL","type":"PLANNER_RESPONSE","content":"truncated mid-write',
  ]);
  const rCorrupt = readGeminiTranscriptTurns(
    {path: profilePath},
    sidCorrupt,
    [makeMessage(msgCorrupt, 'Check truncated tail', '2026-12-15T09:04:59Z')],
  );
  assert.equal(rCorrupt.turns.length, 0);
  assert.equal(rCorrupt.reason, 'corrupt_jsonl_line');

  // (c) Ambiguous duplicate USER_REQUEST after msg.createdAt -> fail-closed empty turns
  const sidDup = randomUUID();
  const msgDup = randomUUID();
  writeTranscript(profilePath, sidDup, [
    userRecord('Continue', '2026-12-15T09:10:01Z'),
    {source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-15T09:10:02Z', content: 'One'},
    userRecord('Continue', '2026-12-15T09:10:10Z'),
    {source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-15T09:10:11Z', content: 'Two'},
  ]);
  const rDup = readGeminiTranscriptTurns(
    {path: profilePath},
    sidDup,
    [makeMessage(msgDup, 'Continue', '2026-12-15T09:10:00Z')],
  );
  assert.equal(rDup.turns.length, 0);
  assert.equal(rDup.reason, 'no_unambiguous_match');

  // (d) Path traversal sessionId & mismatched profileBinding -> fail-closed
  assert.equal(resolveSafeGeminiTranscriptFile({path: profilePath}, '../escape'), null);
  assert.equal(
    resolveSafeGeminiTranscriptFile({path: profilePath}, sidSync, {
      id: '.gemini',
      path: path.join(root, 'other-profile'),
      appDataDir: 'antigravity-cli',
    }),
    null,
  );
});

test('G167-08: chunked reverse-tail read handles multi-byte UTF-8 boundaries and compact transcript fallback flag', (t) => {
  const {root, onCleanup} = makeFixtureRoot(t);
  const profilePath = path.join(root, '.gemini');
  const sessionId = randomUUID();
  const msgId = randomUUID();

  const oldRecords: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 20; i++) {
    oldRecords.push(userRecord(`Old multibyte message #${i} - ${'é'.repeat(60)}`, `2026-12-15T01:00:${String(i).padStart(2, '0')}Z`));
    oldRecords.push({
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: `2026-12-15T01:00:${String(i).padStart(2, '0')}Z`,
      content: `Old reply #${i} - ${'ü'.repeat(80)}`,
    });
  }
  oldRecords.push(userRecord('Current request with café résumé', '2026-12-15T09:30:00Z'));
  oldRecords.push({
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-15T09:30:02Z',
    content: 'Final answer preserved completely.',
  });

  writeTranscript(profilePath, sessionId, oldRecords, 'transcript_full.jsonl');

  // Force tiny chunkBytes so UTF-8 characters split across chunks.
  const res = readGeminiTranscriptTurns(
    {path: profilePath},
    sessionId,
    [makeMessage(msgId, 'Current request with café résumé', '2026-12-15T09:29:58Z')],
    {chunkBytes: 127},
  );
  assert.equal(res.turns.length, 1);
  assert.equal(res.turns[0].status, 'completed');
  assert.equal(res.turns[0].items.find((i) => i.type === 'agentMessage')?.text, 'Final answer preserved completely.');

  // Compact transcript.jsonl fallback preserves textTruncated marker
  const sidCompact = randomUUID();
  const msgCompact = randomUUID();
  writeTranscript(
    profilePath,
    sidCompact,
    [
      userRecord('Compact request', '2026-12-15T09:40:00Z'),
      {
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-15T09:40:02Z',
        content: 'Start of reply...<truncated 500 bytes>',
        truncated_fields: ['content'],
      },
    ],
    'transcript.jsonl',
  );
  const resCompact = readGeminiTranscriptTurns(
    {path: profilePath},
    sidCompact,
    [makeMessage(msgCompact, 'Compact request', '2026-12-15T09:39:59Z')],
  );
  assert.equal(resCompact.turns.length, 1);
  assert.equal(resCompact.turns[0].items.find((i) => i.type === 'agentMessage')?.textTruncated, true);
});

test('G167-09: end-to-end reconcile recovers Gemini turn from transcript_full.jsonl without duplicating streaming reply', async (t) => {
  const {root, onCleanup} = makeFixtureRoot(t);
  const profilePath = path.join(root, '.gemini');
  fs.mkdirSync(profilePath, {recursive: true});
  const sessionId = randomUUID();
  const cfg: any = {
    runtime: root,
    work: root,
    cache: root,
    projects: root,
    userRoot: root,
    node: process.execPath,
    python: 'python',
    gemini: 'fake-agy',
    managerPort: 1,
    geminiProfiles: [{id: '.gemini', path: profilePath}],
  };
  const store = new Store(path.join(root, 'workspace.sqlite'));
  onCleanup(() => store.close());
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);

  const conv = store.create({
    title: 'Worker-Dev',
    project: 'DemoProject',
    entity: 'Worker-Dev',
    cwd: root,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
  });
  store.update(conv.id, {
    nativeId: sessionId,
    status: 'reconciling',
    profileBinding: {id: '.gemini', path: fs.realpathSync(profilePath), appDataDir: 'antigravity-cli'},
  });

  const msgId = randomUUID();
  const {message: msg} = store.enqueue(conv.id, msgId, 'Fix audit findings', []);
  const turnId = 'gemini-' + msg.id;
  store.patchMessage(msg.id, {
    status: 'accepted',
    nativeTurnId: turnId,
    turnIdentity: {quality: 'adapter_input_id', nativeTurnId: null, adapterTurnId: turnId, inputId: msg.id},
  });
  // Simulate live streaming draft written right before silence_timeout killed agy.exe
  const streamReplyId = 'native-' + turnId + '-assistant';
  store.reply(
    conv.id,
    streamReplyId,
    'Accepted: all 6 findings fixed (stream draft).',
    'streaming',
    {nativeTurnId: turnId, authorKind: 'primary'},
    {draft: true},
  );

  writeTranscript(profilePath, sessionId, [
    userRecord('Fix audit findings', msg.createdAt),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: msg.createdAt,
      tool_calls: [{name: 'run_command', args: {CommandLine: '"smoke.ps1"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: msg.createdAt,
      content: `Created At: 2026-12-15T11:07:21+04:00\nTool is running as a background task with task id: ${sessionId}/task-4768`,
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: msg.createdAt,
      tool_calls: [{
        name: 'call_mcp_tool',
        args: {ServerName: '"agent_workspace"', ToolName: '"report_task"', Arguments: '{}'},
      }],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: msg.createdAt,
      content:
        'Created At: 2026-12-15T11:13:39+04:00\nCompleted At: 2026-12-15T11:13:39+04:00\n' +
        JSON.stringify({recorded: true, finalAfterTurn: true, effectiveReport: {status: 'completed', summary: 'Done', turnId}}),
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: msg.createdAt,
      content: 'Accepted: all 6 findings fixed (full final from transcript).',
    },
  ]);

  // Simulate freshly resumed GeminiAgent with empty in-memory this.turns
  const resumedAgent = new GeminiAgent(cfg);
  resumedAgent.conversation = store.get(conv.id);
  resumedAgent.profile = {id: '.gemini', engine: 'gemini', path: profilePath, hasLogin: true, model: 'gemini-4-neon', effort: 'xhigh'} as Profile;

  let pumped = 0;
  const ctx = createTestManagerContext({
    cfg,
    store,
    workspaceMail: mail,
    ownerTasks,
    allProfiles: () => [resumedAgent.profile],
    event: (cid, type, title, body) => {
      store.event(cid, type, title, body);
    },
    pool: {ensureAgent: async () => resumedAgent},
    schedulePump: () => {
      pumped++;
    },
  });
  ctx.turnEngine = createTurnEngine(ctx);
  const reconciler = createReconciler(ctx);

  await reconciler.reconcile(conv.id, false, true);

  const afterConv = store.get(conv.id);
  assert.equal(afterConv.status, 'completed');
  assert.equal(afterConv.error, null);
  assert.equal(pumped >= 1, true);
  const afterMsg = store.message(msg.id)!;
  assert.equal(afterMsg.status, 'completed');
  assert.equal(afterMsg.completionPending, false);

  // Exactly one assistant reply (streaming draft promoted to completed, no duplicate created)
  const assistantRows = store.messages(conv.id).filter((m) => m.role === 'assistant');
  assert.equal(assistantRows.length, 1);
  assert.equal(assistantRows[0].id, streamReplyId);
  assert.equal(assistantRows[0].status, 'completed');
  assert.equal(assistantRows[0].text, 'Accepted: all 6 findings fixed (full final from transcript).');

  // Verify recovery event succeeded (not stopped)
  const evs = store.progressEvents(conv.id, 10);
  assert.ok(evs.some((e) => e.type === 'recovery' && e.title === 'Native history reconciled'));
  assert.equal(evs.some((e) => e.title === 'Automatic retry stopped'), false);
});

test('G167-09b: end-to-end reconcile stays fail-closed when background task is open without finalAfterTurn and surfaces reason', async (t) => {
  const {root, onCleanup} = makeFixtureRoot(t);
  const profilePath = path.join(root, '.gemini');
  fs.mkdirSync(profilePath, {recursive: true});
  const sessionId = randomUUID();
  const cfg: any = {
    runtime: root,
    work: root,
    cache: root,
    projects: root,
    userRoot: root,
    node: process.execPath,
    python: 'python',
    gemini: 'fake-agy',
    managerPort: 1,
    geminiProfiles: [{id: '.gemini', path: profilePath}],
  };
  const store = new Store(path.join(root, 'workspace.sqlite'));
  onCleanup(() => store.close());
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);

  const conv = store.create({
    title: 'Worker-Dev-OpenBg',
    project: 'DemoProject',
    entity: 'Worker-Dev',
    cwd: root,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
  });
  store.update(conv.id, {
    nativeId: sessionId,
    status: 'reconciling',
    profileBinding: {id: '.gemini', path: fs.realpathSync(profilePath), appDataDir: 'antigravity-cli'},
  });

  const msgId = randomUUID();
  const {message: msg} = store.enqueue(conv.id, msgId, 'Run test suite', []);
  const turnId = 'gemini-' + msg.id;
  store.patchMessage(msg.id, {status: 'accepted', nativeTurnId: turnId});

  writeTranscript(profilePath, sessionId, [
    userRecord('Run test suite', msg.createdAt),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: msg.createdAt,
      tool_calls: [{name: 'run_command', args: {CommandLine: '"smoke.ps1"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: msg.createdAt,
      content: `Created At: 2026-12-15T11:07:21+04:00\nTool is running as a background task with task id: ${sessionId}/task-unfinished`,
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: msg.createdAt,
      content: 'Started test run, but report_task has not been called yet.',
    },
  ]);

  const resumedAgent = new GeminiAgent(cfg);
  resumedAgent.conversation = store.get(conv.id);
  resumedAgent.profile = {id: '.gemini', engine: 'gemini', path: profilePath, hasLogin: true, model: 'gemini-4-neon', effort: 'xhigh'} as Profile;

  const ctx = createTestManagerContext({
    cfg,
    store,
    workspaceMail: mail,
    ownerTasks,
    allProfiles: () => [resumedAgent.profile],
    event: (cid, type, title, body) => {
      store.event(cid, type, title, body);
    },
    pool: {ensureAgent: async () => resumedAgent},
    schedulePump: () => {},
  });
  ctx.turnEngine = createTurnEngine(ctx);
  const reconciler = createReconciler(ctx);

  await reconciler.reconcile(conv.id, false, true);

  const afterConv = store.get(conv.id);
  assert.equal(afterConv.status, 'waiting_owner');
  assert.match(afterConv.error || '', /An operation with an unknown outcome remained after disconnect/);

  const rawEvent = store.db
    .prepare("SELECT seq, type, title, body, created_at FROM events WHERE conversation_id=? AND type='recovery' ORDER BY seq DESC LIMIT 1")
    .get(conv.id) as any;
  assert.ok(rawEvent);
  const entry = progressEventEntry({...rawEvent, lastAt: rawEvent.created_at, repeats: 1, runConflict: 0});
  assert.match(entry.text, /^Automatic retry stopped: An operation with an unknown outcome remained after disconnect/);
});

test('G167-10: taskInstructions adds Gemini background-task and sequential MCP guidance only for engine=gemini', () => {
  const geminiText = taskInstructions({entity: 'Worker-Dev', engine: 'gemini'} as Conversation);
  const codexText = taskInstructions({entity: 'Lead', engine: 'codex'} as Conversation);
  const claudeText = taskInstructions({entity: 'Lead', engine: 'claude'} as Conversation);

  assert.match(geminiText, /Gemini background commands/);
  assert.match(geminiText, /manage_task\(Action='kill'\)/);
  assert.match(geminiText, /Gemini MCP tool calls:.*one call_mcp_tool per model turn/);
  assert.equal(/Gemini background commands/.test(codexText), false);
  assert.equal(/Gemini background commands/.test(claudeText), false);
  assert.equal(/Gemini MCP tool calls/.test(codexText), false);
  assert.equal(/Gemini MCP tool calls/.test(claudeText), false);
});

test('G167-11: recovery stop event surfaces body.reason in timeline, avoids duplicate heading, and renders in ProgressFeed + HistoryView', (t) => {
  const {root, onCleanup} = makeFixtureRoot(t);
  const reason = 'Message confirmation not found in native history. Retry aborted.';
  const row = {
    seq: 7343795,
    type: 'recovery',
    title: 'Automatic retry stopped',
    body: JSON.stringify({reason}),
    created_at: '2026-12-15T07:43:50.258Z',
    lastAt: '2026-12-15T07:43:50.258Z',
    repeats: 1,
    runConflict: 0,
  };

  const entry = progressEventEntry(row);
  assert.equal(entry.title, 'Automatic retry stopped');
  assert.equal(entry.text, `Automatic retry stopped: ${reason}`);
  // Side panel ChatProgress must not duplicate title when text already starts with "Title: reason"
  assert.equal(progressHeading(entry.title, entry.text), '');
  // Avoid duplicating if reason already starts with title
  assert.equal(
    formatProgressEventText('Automatic retry stopped', {reason: 'Automatic retry stopped: details'}),
    'Automatic retry stopped: details',
  );

  // ProgressFeed renders reason visibly
  const html = renderToStaticMarkup(
    React.createElement(ProgressFeed, {
      mode: 'normal',
      events: [{seq: 1, type: 'recovery', title: 'Automatic retry stopped', body: {reason}, createdAt: row.created_at}],
    }),
  );
  assert.ok(html.includes(reason), 'Expected ProgressFeed HTML to include recovery reason');

  // conversationHistoryView (view=progress) also includes reason in text
  const store = new Store(path.join(root, 'history-view.sqlite'));
  onCleanup(() => store.close());
  const c = store.create({
    title: 'Demo',
    project: 'Demo',
    entity: 'Demo',
    cwd: root,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    effort: 'high',
  });
  store.event(c.id, 'recovery', 'Automatic retry stopped', {reason});
  const hv = conversationHistoryView(store, c.id, {view: 'progress'});
  const evItem = hv.items.find((it: any) => it.semanticKind === 'event');
  assert.ok(evItem);
  assert.equal(evItem.text, `Automatic retry stopped: ${reason}`);
});

test('G167-12: Start-WorkspaceMaintenance.ps1 wraps pwsh in conhost.exe --headless to prevent Windows Terminal focus flash', {skip: process.platform !== 'win32'}, (t) => {
  const {root} = makeFixtureRoot(t);
  const workDir = path.join(root, 'work');
  fs.mkdirSync(workDir, {recursive: true});
  const pyDummy = path.join(root, 'python.exe');
  const scriptDummy = path.join(root, 'maint.py');
  fs.writeFileSync(pyDummy, 'stub');
  fs.writeFileSync(scriptDummy, 'print("ok")\n');
  const cfgPath = path.join(root, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({testMode: true, python: pyDummy, runtime: root, work: workDir}));
  const harness = path.join(root, 'check-start-maint.ps1');
  const startScript = path.resolve('scripts', 'Start-WorkspaceMaintenance.ps1');
  fs.writeFileSync(
    harness,
    [
      '$ErrorActionPreference = "Stop"',
      '$state = @{ captured = $null }',
      'function Get-ScheduledTask { param($TaskName,$ErrorAction) $null }',
      'function New-ScheduledTaskAction { param($Execute,$Argument,$WorkingDirectory) $state.captured = [ordered]@{Execute=$Execute;Argument=$Argument;WorkingDirectory=$WorkingDirectory}; $state.captured }',
      'function New-ScheduledTaskSettingsSet { param($MultipleInstances,$ExecutionTimeLimit,[switch]$AllowStartIfOnBatteries,[switch]$DontStopIfGoingOnBatteries) @{} }',
      'function New-ScheduledTaskPrincipal { param($UserId,$LogonType,$RunLevel) @{} }',
      'function New-ScheduledTask { param($Action,$Settings,$Principal,$Description) @{Action=$Action} }',
      'function Register-ScheduledTask { param($TaskName,$InputObject) }',
      'function Start-ScheduledTask { param($TaskName) }',
      `& '${startScript.replace(/'/g, "''")}' -Script '${scriptDummy.replace(/'/g, "''")}' -WorkDirectory '${workDir.replace(/'/g, "''")}' -Key 'g167-headless-check' -Config '${cfgPath.replace(/'/g, "''")}' | Out-Null`,
      '$state.captured | ConvertTo-Json -Compress',
    ].join('\n'),
    'utf8',
  );
  const out = execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', harness], {
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  const captured = JSON.parse(out);
  assert.match(captured.Execute, /conhost\.exe$/i, `Expected conhost.exe, got ${captured.Execute}`);
  assert.match(
    captured.Argument,
    /^--headless "[^"]*pwsh\.exe" -NoProfile -NonInteractive -WindowStyle Hidden -File "[^"]*Invoke-WorkspaceMaintenance\.ps1" -LaunchFile "/i,
  );
});

test('G167-13: matchesGeminiUserRequestText and readGeminiTranscriptTurns match non-image attachments (direct, storage-materialized, mixed, file-only) and fail closed on mismatch', async (t) => {
  const {root} = makeFixtureRoot(t);
  const profilePath = path.join(root, '.gemini');
  const attDir = path.join(root, 'attachments', 'att-1');
  fs.mkdirSync(attDir, {recursive: true});

  const bodyA = Buffer.from('audit report alpha\n', 'utf8');
  const shaA = createHash('sha256').update(bodyA).digest('hex');
  const fileA = path.join(attDir, 'worker-audit-r2.txt');
  fs.writeFileSync(fileA, bodyA);
  const attA: any = {
    id: 'att-a',
    name: 'worker-audit-r2.txt',
    path: fileA,
    mime: 'text/plain; charset=utf-8',
    size: bodyA.length,
    sha256: shaA,
    createdAt: '2026-12-28T13:11:24.000Z',
  };

  const bodyB = Buffer.from('audit report beta\n', 'utf8');
  const shaB = createHash('sha256').update(bodyB).digest('hex');
  const fileB = path.join(attDir, 'worker-audit-beta.txt');
  fs.writeFileSync(fileB, bodyB);
  const attB: any = {
    id: 'att-b',
    name: 'worker-audit-beta.txt',
    path: fileB,
    mime: 'text/plain; charset=utf-8',
    size: bodyB.length,
    sha256: shaB,
    createdAt: '2026-12-28T13:11:24.000Z',
  };

  // Minimal valid 1x1 PNG for mixed image + non-image test
  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  const shaImg = createHash('sha256').update(pngBytes).digest('hex');
  const fileImg = path.join(attDir, 'shot.png');
  fs.writeFileSync(fileImg, pngBytes);
  const attImg: any = {
    id: 'att-img',
    name: 'shot.png',
    path: fileImg,
    mime: 'image/png',
    size: pngBytes.length,
    sha256: shaImg,
    createdAt: '2026-12-28T13:11:24.000Z',
  };

  // (a) Parity with actual geminiPromptContent output for text + non-image + image
  const msgMixed: any = {
    ...makeMessage(randomUUID(), 'Worker batch finished.\n', '2026-12-28T13:11:24.541Z'),
    attachments: [attImg.id, attA.id],
  };
  const promptBlocks = await geminiPromptContent(msgMixed, [attImg, attA], true);
  const sentText = (promptBlocks[0] as {type: 'text'; text: string}).text;
  const unwrapped = extractGeminiUserRequestText(
    `<USER_REQUEST>\n${sentText}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-28T17:11:24+04:00.\n</ADDITIONAL_METADATA>`,
  )!;
  assert.equal(matchesGeminiUserRequestText(unwrapped, msgMixed, [attImg, attA]), true);
  // Bare message text without attachment footer MUST fail closed
  assert.equal(matchesGeminiUserRequestText('Worker batch finished.', msgMixed, [attImg, attA]), false);
  // Missing or mismatched attachment metadata MUST fail closed
  assert.equal(matchesGeminiUserRequestText(unwrapped, msgMixed, undefined), false);
  assert.equal(matchesGeminiUserRequestText(unwrapped, msgMixed, [attImg, attB]), false);
  assert.equal(matchesGeminiUserRequestText(unwrapped, msgMixed, [attA, attImg]), false);

  // (b) File-only message (empty message.text + non-image attachment)
  const msgFileOnly: any = {
    ...makeMessage(randomUUID(), '', '2026-12-28T13:12:00.000Z'),
    attachments: [attA.id, attB.id],
  };
  const fileOnlyBlocks = await geminiPromptContent(msgFileOnly, [attA, attB], false);
  const fileOnlyUnwrapped = extractGeminiUserRequestText(
    `<USER_REQUEST>\n${(fileOnlyBlocks[0] as {type: 'text'; text: string}).text}\n</USER_REQUEST>`,
  )!;
  assert.equal(matchesGeminiUserRequestText(fileOnlyUnwrapped, msgFileOnly, [attA, attB]), true);
  assert.equal(matchesGeminiUserRequestText(fileOnlyUnwrapped, msgFileOnly, [attB, attA]), false);

  // (c) Storage-backed attachment matches ONLY materialized .native-materialized/<sha256>.bin path
  //     and validates SQLite storage descriptor identity (R1-03)
  const storageAtt: any = {
    ...attA,
    storage: {
      version: 4,
      format: 'cohavero-sqlite',
      database: path.join(root, 'content.sqlite'),
      storeId: randomUUID(),
      objectId: shaA,
      logicalBytes: bodyA.length,
      logicalSha256: shaA,
    },
  };
  const expectedMatPath = expectedGeminiAttachmentPath(storageAtt);
  assert.ok(expectedMatPath);
  assert.equal(expectedMatPath, materializedAttachmentPath(storageAtt));
  assert.match(expectedMatPath, new RegExp(`\\.native-materialized[\\\\/]${shaA}\\.bin$`));
  const storageNote = formatGeminiAttachmentNote(storageAtt, expectedMatPath);
  const provenanceNote = formatGeminiAttachmentNote(storageAtt, path.resolve(storageAtt.path));

  // Provenance path for a storage-backed attachment MUST fail closed (R1-03)
  const msgStorageCheck: any = {
    ...makeMessage(randomUUID(), 'Worker batch demo-01 finished.', '2026-12-28T13:11:24.500Z'),
    attachments: [storageAtt.id],
  };
  assert.equal(
    matchesGeminiUserRequestText(`${msgStorageCheck.text}\n\n${storageNote}`, msgStorageCheck, [storageAtt]),
    true,
  );
  assert.equal(
    matchesGeminiUserRequestText(`${msgStorageCheck.text}\n\n${provenanceNote}`, msgStorageCheck, [storageAtt]),
    false,
  );
  // Mismatched storage.objectId MUST fail closed even when logicalSha256 matches (R1-03)
  const badObjectIdAtt = {
    ...storageAtt,
    storage: {...storageAtt.storage, objectId: shaB},
  };
  assert.equal(expectedGeminiAttachmentPath(badObjectIdAtt), null);
  assert.equal(
    matchesGeminiUserRequestText(`${msgStorageCheck.text}\n\n${storageNote}`, msgStorageCheck, [badObjectIdAtt]),
    false,
  );

  // Two segments with identical base text but different attachment SHA-256: matches ONLY exact SHA-256!
  const sid = randomUUID();
  const msgId = randomUUID();
  const baseText = 'Worker batch demo-01 finished.';
  const noteB = formatGeminiAttachmentNote(attB, path.resolve(attB.path));
  writeTranscript(profilePath, sid, [
    userRecord(`${baseText}\n\n${noteB}`, '2026-12-28T13:11:24Z'),
    {source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-28T13:11:25Z', content: 'Wrong turn B'},
    userRecord(`${baseText}\n\n${storageNote}`, '2026-12-28T13:11:26Z'),
    {source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-28T13:11:27Z', content: 'Exact turn A'},
  ]);

  const msgWithStorage: any = {
    ...makeMessage(msgId, baseText, '2026-12-28T13:11:24.500Z'),
    attachments: [storageAtt.id],
  };
  const res = readGeminiTranscriptTurns({path: profilePath}, sid, [msgWithStorage], {
    attachmentsByMessageId: new Map([[msgId, [storageAtt]]]),
  });
  assert.equal(res.turns.length, 1);
  assert.equal(res.turns[0].status, 'completed');
  assert.equal(res.turns[0].items.find((i) => i.type === 'agentMessage')?.text, 'Exact turn A');

  // Corrupt storage digest in attachment metadata fails closed
  const corruptStorageAtt = {...storageAtt, storage: {...storageAtt.storage, logicalSha256: '0'.repeat(64)}};
  const resCorrupt = readGeminiTranscriptTurns({path: profilePath}, sid, [msgWithStorage], {
    attachmentsByMessageId: new Map([[msgId, [corruptStorageAtt]]]),
  });
  assert.equal(resCorrupt.turns.length, 0);
  assert.equal(resCorrupt.reason, 'no_unambiguous_match');

  // (d) Malformed attachment bindings and invalid image metadata fail closed (R1-04)
  for (const badList of [null, undefined, 'att-a', {id: 'att-a'}, ['']]) {
    assert.equal(
      matchesGeminiUserRequestText('Plain request', {...makeMessage(randomUUID(), 'Plain request', '2026-12-28T13:11:24Z'), attachments: badList as any}),
      false,
    );
  }
  assert.equal(
    matchesGeminiUserRequestText('Plain request', makeMessage(randomUUID(), 'Plain request', '2026-12-28T13:11:24Z'), [attA]),
    false,
  );
  const msgImage: any = {
    ...makeMessage(randomUUID(), 'Inspect image', '2026-12-28T13:11:24Z'),
    attachments: [attImg.id],
  };
  assert.equal(matchesGeminiUserRequestText('Inspect image', msgImage, [attImg]), true);
  // Unsupported image MIME, relative image path, and over-budget image (>20 MiB) fail closed
  assert.equal(matchesGeminiUserRequestText('Inspect image', msgImage, [{...attImg, mime: 'image/gif'}]), false);
  assert.equal(matchesGeminiUserRequestText('Inspect image', msgImage, [{...attImg, path: 'relative/shot.png'}]), false);
  assert.equal(
    matchesGeminiUserRequestText('Inspect image', msgImage, [{...attImg, size: GEMINI_IMAGE_BYTES + 1}]),
    false,
  );
  // Empty text with image-only attachment stays rejected
  assert.equal(
    matchesGeminiUserRequestText('', {...msgImage, text: ''}, [attImg]),
    false,
  );

  // Verify materializeAttachment direct fallback check
  assert.equal(materializeAttachment(attA).path, attA.path);
});

test('G167-14: report-ID shortcut validates attachment bindings, truncated RUNNING records stay unfinished, and byte-limited tails fail closed on uniqueness (R1-05, R1-06, R1-07)', (t) => {
  const {root} = makeFixtureRoot(t);
  const profilePath = path.join(root, '.gemini');
  const attDir = path.join(root, 'attachments', 'att-r1');
  fs.mkdirSync(attDir, {recursive: true});

  const bodyA = Buffer.from('report evidence alpha\n', 'utf8');
  const shaA = createHash('sha256').update(bodyA).digest('hex');
  const fileA = path.join(attDir, 'report-a.txt');
  fs.writeFileSync(fileA, bodyA);
  const attA: any = {
    id: 'att-r1-a',
    name: 'report-a.txt',
    path: fileA,
    mime: 'text/plain',
    size: bodyA.length,
    sha256: shaA,
    createdAt: '2026-12-28T13:20:00.000Z',
  };
  const noteA = formatGeminiAttachmentNote(attA, path.resolve(fileA));

  // (a) R1-05: Report-ID shortcut MUST validate attachment bindings and reject truncated/conflicting attachment USER_INPUT
  const sidReport = randomUUID();
  const msgReportId = randomUUID();
  const reportTurnId = 'gemini-' + msgReportId;
  const reportGeneric = {
    source: 'MODEL',
    type: 'GENERIC',
    status: 'DONE',
    created_at: '2026-12-28T13:20:05Z',
    content:
      'Created At: 2026-12-28T17:20:05+04:00\nCompleted At: 2026-12-28T17:20:05+04:00\n' +
      JSON.stringify({recorded: true, finalAfterTurn: true, effectiveReport: {status: 'completed', summary: 'Done', turnId: reportTurnId}}),
  };
  const reportCall = {
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-28T13:20:04Z',
    tool_calls: [{name: 'call_mcp_tool', args: {ServerName: '"agent_workspace"', ToolName: '"report_task"', Arguments: '{}'}}],
    content: '',
  };
  const finalReply = {
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-28T13:20:06Z',
    content: 'All done.',
  };

  // Truncated USER_INPUT with matching report_task turnId fails closed for attachment-bearing message
  writeTranscript(profilePath, sidReport, [
    {
      source: 'USER',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-28T13:20:01Z',
      truncated_fields: ['content'],
      content: '<USER_REQUEST>\nCheck report...<truncated>',
    },
    reportCall,
    reportGeneric,
    finalReply,
  ]);
  const msgAttReport: any = {
    ...makeMessage(msgReportId, 'Check report', '2026-12-28T13:20:00Z'),
    attachments: [attA.id],
  };
  assert.equal(
    readGeminiTranscriptTurns({path: profilePath}, sidReport, [msgAttReport]).turns.length,
    0,
  );
  assert.equal(
    readGeminiTranscriptTurns({path: profilePath}, sidReport, [msgAttReport], {
      attachmentsByMessageId: new Map([[msgReportId, [attA]]]),
    }).turns.length,
    0,
  );

  // Full non-truncated USER_INPUT with matching report_task turnId:
  // - fails closed when attachmentsByMessageId is omitted
  // - fails closed when USER_INPUT has conflicting attachment text
  // - succeeds when attachment bindings and USER_INPUT match
  const sidReportFull = randomUUID();
  writeTranscript(profilePath, sidReportFull, [
    userRecord(`Check report\n\n${noteA}`, '2026-12-28T13:20:01Z'),
    reportCall,
    reportGeneric,
    finalReply,
  ]);
  assert.equal(
    readGeminiTranscriptTurns({path: profilePath}, sidReportFull, [msgAttReport]).turns.length,
    0,
  );
  assert.equal(
    readGeminiTranscriptTurns({path: profilePath}, sidReportFull, [{...msgAttReport, text: 'Different text'}], {
      attachmentsByMessageId: new Map([[msgReportId, [attA]]]),
    }).turns.length,
    0,
  );
  const okReport = readGeminiTranscriptTurns({path: profilePath}, sidReportFull, [msgAttReport], {
    attachmentsByMessageId: new Map([[msgReportId, [attA]]]),
  });
  assert.equal(okReport.turns.length, 1);
  assert.equal(okReport.turns[0].status, 'completed');

  // (b) R1-06: Truncated RUNNING generic record without parsable task ID stays interrupted/unfinished
  const sidTruncRun = randomUUID();
  const msgTruncRunId = randomUUID();
  const msgTruncRun: any = {
    ...makeMessage(msgTruncRunId, 'Run gate', '2026-12-28T13:25:00Z'),
    attachments: [attA.id],
  };
  writeTranscript(profilePath, sidTruncRun, [
    userRecord(`Run gate\n\n${noteA}`, '2026-12-28T13:25:00Z'),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T13:25:01Z',
      tool_calls: [{name: 'run_command', args: {CommandLine: '"git push"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-28T13:25:02Z',
      truncated_fields: ['content'],
      content: 'Created At: 2026-12-28T17:25:02+04:00\nTool is running as a background task...<truncated>',
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T13:25:03Z',
      content: 'Waiting for completion.',
    },
  ]);
  const resTruncRun = readGeminiTranscriptTurns({path: profilePath}, sidTruncRun, [msgTruncRun], {
    attachmentsByMessageId: new Map([[msgTruncRunId, [attA]]]),
  });
  assert.equal(resTruncRun.turns.length, 1);
  assert.equal(resTruncRun.turns[0].status, 'interrupted');
  assert.ok(
    resTruncRun.turns[0].items.some((i) => i.type === 'toolCall' && i.status === 'inProgress'),
    'Truncated RUNNING record must retain an inProgress toolCall so reconcile cannot mark it completed',
  );

  // Affirmative manage_task(list) showing 0 active tasks clears the unparsed RUNNING op
  const sidCleared = randomUUID();
  writeTranscript(profilePath, sidCleared, [
    userRecord(`Run gate\n\n${noteA}`, '2026-12-28T13:25:00Z'),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T13:25:01Z',
      tool_calls: [{name: 'run_command', args: {CommandLine: '"git push"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-28T13:25:02Z',
      truncated_fields: ['content'],
      content: 'Created At: 2026-12-28T17:25:02+04:00\nTool is running...<truncated>',
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T13:25:10Z',
      tool_calls: [{name: 'manage_task', args: {Action: '"list"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-28T13:25:11Z',
      content: 'No background tasks are currently running.',
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T13:25:12Z',
      content: 'Confirmed finished.',
    },
  ]);
  const resCleared = readGeminiTranscriptTurns({path: profilePath}, sidCleared, [msgTruncRun], {
    attachmentsByMessageId: new Map([[msgTruncRunId, [attA]]]),
  });
  assert.equal(resCleared.turns.length, 1);
  assert.equal(resCleared.turns[0].status, 'completed');

  // (c) R1-07: Byte-limited tail that does not cover the lookback window MUST refuse text-based recovery
  const sidTail = randomUUID();
  const msgTailId = randomUUID();
  const msgTail: any = {
    ...makeMessage(msgTailId, 'Duplicate attachment request', '2026-12-28T13:30:00Z'),
    attachments: [attA.id],
  };
  const padding = 'x'.repeat(2048);
  writeTranscript(profilePath, sidTail, [
    userRecord(`Duplicate attachment request\n\n${noteA}`, '2026-12-28T13:30:01Z'),
    {source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-28T13:30:02Z', content: padding},
    userRecord(`Duplicate attachment request\n\n${noteA}`, '2026-12-28T13:30:10Z'),
    {source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-28T13:30:11Z', content: 'Second reply'},
  ]);
  // Full read detects ambiguity and refuses
  const fullTail = readGeminiTranscriptTurns({path: profilePath}, sidTail, [msgTail], {
    attachmentsByMessageId: new Map([[msgTailId, [attA]]]),
  });
  assert.equal(fullTail.turns.length, 0);
  assert.equal(fullTail.reason, 'no_unambiguous_match');
  // Small maxTailBytes that hides the first duplicate MUST ALSO refuse (tail_window_incomplete)
  const clippedTail = readGeminiTranscriptTurns({path: profilePath}, sidTail, [msgTail], {
    attachmentsByMessageId: new Map([[msgTailId, [attA]]]),
    maxTailBytes: 1200,
    chunkBytes: 600,
  });
  assert.equal(clippedTail.turns.length, 0);
  assert.equal(clippedTail.reason, 'tail_window_incomplete');
});

test('G167-15: mixed-tool empty phrases, truncated task ID suffixes, valid empty-list formats, and v5/falsy storage refs (R2-01, R2-02, R2-03, R2-05)', (t) => {
  const {root} = makeFixtureRoot(t);
  const profilePath = path.join(root, '.gemini');
  const attDir = path.join(root, 'attachments', 'att-r2');
  fs.mkdirSync(attDir, {recursive: true});

  const body = Buffer.from('round 2 evidence\n', 'utf8');
  const sha = createHash('sha256').update(body).digest('hex');
  const filePath = path.join(attDir, 'r2.txt');
  fs.writeFileSync(filePath, body);
  const att: any = {
    id: 'att-r2-1',
    name: 'r2.txt',
    path: filePath,
    mime: 'text/plain',
    size: body.length,
    sha256: sha,
    createdAt: '2026-12-28T16:00:00.000Z',
  };
  const note = formatGeminiAttachmentNote(att, path.resolve(filePath));

  // (a) R2-01: Mixed planner wave (manage_task(list) + read_file) must NEVER clear unparsedRunningOps
  const sidMixed = randomUUID();
  const msgMixedId = randomUUID();
  const msgMixed: any = {
    ...makeMessage(msgMixedId, 'Check status', '2026-12-28T16:00:00Z'),
    attachments: [att.id],
  };
  writeTranscript(profilePath, sidMixed, [
    userRecord(`Check status\n\n${note}`, '2026-12-28T16:00:00Z'),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T16:00:01Z',
      tool_calls: [{name: 'run_command', args: {CommandLine: '"long.sh"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-28T16:00:02Z',
      truncated_fields: ['content'],
      content: 'Tool is running...<truncated>',
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T16:00:05Z',
      tool_calls: [
        {name: 'manage_task', args: {Action: '"list"'}},
        {name: 'read_file', args: {Path: '"notes.txt"'}},
      ],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-28T16:00:06Z',
      content: `Task: ${sidMixed}/task-300\nStatus: RUNNING`,
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-28T16:00:06Z',
      content: 'No running background tasks.',
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T16:00:07Z',
      content: 'Looks done.',
    },
  ]);
  const resMixed = readGeminiTranscriptTurns({path: profilePath}, sidMixed, [msgMixed], {
    attachmentsByMessageId: new Map([[msgMixedId, [att]]]),
  });
  assert.equal(resMixed.turns.length, 1);
  assert.equal(resMixed.turns[0].status, 'interrupted');

  // Truncated sole manage_task(list) output also must NOT clear unparsedRunningOps
  const sidTruncList = randomUUID();
  writeTranscript(profilePath, sidTruncList, [
    userRecord(`Check status\n\n${note}`, '2026-12-28T16:00:00Z'),
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T16:00:01Z',
      tool_calls: [{name: 'run_command', args: {CommandLine: '"long.sh"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-28T16:00:02Z',
      truncated_fields: ['content'],
      content: 'Tool is running...<truncated>',
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T16:00:05Z',
      tool_calls: [{name: 'manage_task', args: {Action: '"list"'}}],
      content: '',
    },
    {
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-28T16:00:06Z',
      truncated_fields: ['content'],
      content: 'No running background tasks.',
    },
    {
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T16:00:07Z',
      content: 'Done.',
    },
  ]);
  const resTruncList = readGeminiTranscriptTurns({path: profilePath}, sidTruncList, [msgMixed], {
    attachmentsByMessageId: new Map([[msgMixedId, [att]]]),
  });
  assert.equal(resTruncList.turns.length, 1);
  assert.equal(resTruncList.turns[0].status, 'interrupted');

  // (b) R2-02: Truncated task ID ending in '...' or '<truncated' before newline stays unparsed even with final report
  for (const badIdSuffix of ['task-12...', 'task-12<truncated 40 bytes>']) {
    const sidSuffix = randomUUID();
    const msgSuffixId = randomUUID();
    const suffixTurnId = 'gemini-' + msgSuffixId;
    const msgSuffix: any = {
      ...makeMessage(msgSuffixId, 'Run check', '2026-12-28T16:05:00Z'),
      attachments: [att.id],
    };
    writeTranscript(profilePath, sidSuffix, [
      userRecord(`Run check\n\n${note}`, '2026-12-28T16:05:00Z'),
      {
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-28T16:05:01Z',
        tool_calls: [{name: 'run_command', args: {CommandLine: '"run.sh"'}}],
        content: '',
      },
      {
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-28T16:05:02Z',
        truncated_fields: ['content'],
        content: `Created At: 2026-12-28T20:05:02+04:00\nTool is running as a background task with task id: ${sidSuffix}/${badIdSuffix}\n`,
      },
      {
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-28T16:05:03Z',
        tool_calls: [{name: 'call_mcp_tool', args: {ServerName: '"agent_workspace"', ToolName: '"report_task"', Arguments: '{}'}}],
        content: '',
      },
      {
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-28T16:05:04Z',
        content:
          'Created At: 2026-12-28T20:05:04+04:00\nCompleted At: 2026-12-28T20:05:04+04:00\n' +
          JSON.stringify({recorded: true, finalAfterTurn: true, effectiveReport: {status: 'completed', summary: 'Done', turnId: suffixTurnId}}),
      },
      {
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-28T16:05:05Z',
        content: 'Final answer.',
      },
    ]);
    const resSuffix = readGeminiTranscriptTurns({path: profilePath}, sidSuffix, [msgSuffix], {
      attachmentsByMessageId: new Map([[msgSuffixId, [att]]]),
    });
    assert.equal(resSuffix.turns.length, 1);
    assert.equal(resSuffix.turns[0].status, 'interrupted', `Expected interrupted for ${badIdSuffix}`);
  }

  // (c) R2-03: Valid sole manage_task(list) empty outputs ('You have 0 background tasks.' and '[]') clear unresolved ops
  for (const emptyOutput of ['You have 0 background tasks.', '[]', 'Created At: 2026-12-28T20:10:05+04:00\nCompleted At: 2026-12-28T20:10:05+04:00\n[]']) {
    const sidEmpty = randomUUID();
    const msgEmptyId = randomUUID();
    const msgEmpty: any = {
      ...makeMessage(msgEmptyId, 'Check empty list', '2026-12-28T16:10:00Z'),
      attachments: [att.id],
    };
    writeTranscript(profilePath, sidEmpty, [
      userRecord(`Check empty list\n\n${note}`, '2026-12-28T16:10:00Z'),
      {
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-28T16:10:01Z',
        tool_calls: [{name: 'run_command', args: {CommandLine: '"run.sh"'}}],
        content: '',
      },
      {
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-28T16:10:02Z',
        truncated_fields: ['content'],
        content: 'Tool is running...<truncated>',
      },
      {
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-28T16:10:05Z',
        tool_calls: [{name: 'manage_task', args: {Action: '"list"'}}],
        content: '',
      },
      {
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-28T16:10:06Z',
        content: emptyOutput,
      },
      {
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-28T16:10:07Z',
        content: 'All tasks confirmed clear.',
      },
    ]);
    const resEmpty = readGeminiTranscriptTurns({path: profilePath}, sidEmpty, [msgEmpty], {
      attachmentsByMessageId: new Map([[msgEmptyId, [att]]]),
    });
    assert.equal(resEmpty.turns.length, 1);
    assert.equal(resEmpty.turns[0].status, 'completed', `Expected completed for empty output: ${emptyOutput}`);
  }

  // (d) R2-05: Native archive v5 invalid refs and falsy malformed storage values fail closed
  const archiveFile = path.join(root, 'archive', 'native', 'seg.dat');
  const validV5: any = {
    ...att,
    storage: {
      version: 5,
      format: 'cohavero-native-archive',
      file: archiveFile,
      archiveId: 'arch-01',
      archiveOffset: 0,
      archiveBytes: body.length,
      archiveSha256: sha,
      sealed: true,
      logicalBytes: body.length,
      logicalSha256: sha,
    },
  };
  const v5MatPath = expectedGeminiAttachmentPath(validV5);
  assert.ok(v5MatPath);
  const v5Note = formatGeminiAttachmentNote(validV5, v5MatPath);
  const msgV5: any = {
    ...makeMessage(randomUUID(), 'Archive test', '2026-12-28T16:15:00Z'),
    attachments: [validV5.id],
  };
  assert.equal(matchesGeminiUserRequestText(`Archive test\n\n${v5Note}`, msgV5, [validV5]), true);

  const badStorageCases: Array<{label: string; storage: any}> = [
    {label: 'relative v5 file', storage: {...validV5.storage, file: 'relative/seg.dat'}},
    {label: 'invalid v5 archiveId', storage: {...validV5.storage, archiveId: '../escape'}},
    {label: 'v5 range past archiveBytes', storage: {...validV5.storage, archiveOffset: 10, archiveBytes: body.length}},
    {label: 'v5 sealed without archiveSha256', storage: {...validV5.storage, archiveSha256: undefined}},
    {label: 'falsy false', storage: false},
    {label: 'falsy 0', storage: 0},
    {label: 'falsy empty string', storage: ''},
    {label: 'falsy null', storage: null},
  ];
  for (const tc of badStorageCases) {
    const badAtt = {...att, storage: tc.storage};
    assert.equal(expectedGeminiAttachmentPath(badAtt), null, `expectedGeminiAttachmentPath must reject ${tc.label}`);
    assert.equal(
      matchesGeminiUserRequestText(`Archive test\n\n${v5Note}`, msgV5, [badAtt]),
      false,
      `matchesGeminiUserRequestText must reject ${tc.label}`,
    );
    assert.equal(
      matchesGeminiUserRequestText(`Archive test\n\n${note}`, msgV5, [badAtt]),
      false,
      `matchesGeminiUserRequestText direct note must reject ${tc.label}`,
    );
  }
});
