import assert from 'node:assert/strict';
import test from 'node:test';
import type {Config} from '../src/config.ts';
import {
  formatGeminiSilenceTimeoutMailReconcileReason,
  formatGeminiSilenceTimeoutNotice,
  formatGeminiSilenceTimeoutReconcileReason,
  formatGeminiToolHeartbeatSummary,
  type GeminiSilenceTimeoutPayload,
  type GeminiToolHeartbeatPayload,
} from '../src/gemini-api-error.ts';
import {taskInstructions} from '../src/task.ts';
import type {Conversation} from '../src/types.ts';

test('Gemini schedules follow-ups after the one-shot notification and yields for long external jobs', () => {
  const text = taskInstructions({engine: 'gemini'} as Conversation);
  assert.match(text, /Gemini background commands:.*report_task\(waiting_children\/completed\).*manage_task\(Action='kill'\)/);
  assert.match(text, /holds the ACP turn open.*blocks delivery of queued messages/);
  assert.match(text, /5-25 min.*NotificationTimeoutSeconds=600.*one-shot notification.*still running.*schedule\(DurationSeconds=600, TimerCondition=<taskId>\) before waiting again/);
  assert.match(text, /> 20-30 min.*run_command.*detached resumable process.*PID.*log file.*0 open background tasks.*report_task\(status='continue', resumeAfterSeconds=600\.\.900\)/);
  assert.match(text, /Gemini MCP tool calls:.*one call_mcp_tool per model turn/);
  assert.doesNotMatch(text, /[^\x00-\x7f]/);
});

test('Codex and Claude instructions exclude Gemini scheduling, cleanup and MCP rules', () => {
  for (const engine of ['codex', 'claude'] as const) {
    const text = taskInstructions({engine} as Conversation);
    assert.doesNotMatch(text, /Gemini|manage_task|NotificationTimeoutSeconds|TimerCondition|detached resumable process|600\.\.900|call_mcp_tool/);
  }
});

test('heartbeat summarizes short task IDs and binary byte deltas in one line', () => {
  const heartbeat: GeminiToolHeartbeatPayload = {
    backgroundTaskIds: ['session/task-48391'],
    silentMs: 1_800_000,
    logDeltaBytes: 12 * 1024,
    ioDeltaBytes: Math.round(4.1 * 1024 ** 3),
    cpuDeltaMs: 0,
  };
  assert.equal(
    formatGeminiToolHeartbeatSummary(heartbeat),
    'Active background work (task-48391; 30 min; log +12 KiB, I/O +4.1 GiB)',
  );
  assert.equal(
    formatGeminiToolHeartbeatSummary({
      backgroundTaskIds: [' ', 's/task-1', 'task-1', 's/task-2', 's/task-3', 's/task-4'],
      silentMs: 45_000, logDeltaBytes: 512, ioDeltaBytes: 1.5 * 1024 ** 2, cpuDeltaMs: 125,
    }),
    'Active background work (task-1, task-2, task-3; 45 s; log +512 B, I/O +1.5 MiB, CPU +125 ms)',
  );
});

test('heartbeat uses seconds for CPU and hours only for whole hours of elapsed time', () => {
  assert.equal(formatGeminiToolHeartbeatSummary({silentMs: 1_800_000, cpuDeltaMs: 2400}),
    'Active background work (30 min; CPU +2.4 s)');
  assert.equal(formatGeminiToolHeartbeatSummary({silentMs: 14_400_000, cpuDeltaMs: 1000}),
    'Active background work (4 h; CPU +1 s)');
  assert.equal(formatGeminiToolHeartbeatSummary({silentMs: 5_400_000}), 'Active background work (90 min)');
  assert.equal(formatGeminiToolHeartbeatSummary({silentMs: 90_000}), 'Active background work (1.5 min)');
});

test('empty or invalid heartbeat measurements do not invent activity details', () => {
  assert.equal(formatGeminiToolHeartbeatSummary({}), 'Active background work');
  assert.equal(formatGeminiToolHeartbeatSummary({
    backgroundTaskIds: [' ', 'bad\nid', 'task-\u2603'], reasons: ['raw\ntext'],
    silentMs: 0, cpuDeltaMs: -5, logDeltaBytes: NaN, ioDeltaBytes: Infinity,
  }), 'Active background work');
});

test('legacy silence messages preserve task context, colleague wake and mail wording exactly', () => {
  const payload = {timeoutMs: 1_800_000, backgroundTaskIds: ['session/task-8500'], openToolCount: 1};
  assert.equal(formatGeminiSilenceTimeoutNotice(payload),
    'Gemini did not respond for 30 min (active background task: task-8500; open tools: 1). Connection reset for state reconciliation.');
  assert.equal(formatGeminiSilenceTimeoutReconcileReason(payload, ['task-8500'], true),
    'Turn after colleague wake interrupted by silence timeout (30 min; active background task: task-8500; open tools: 1). Auto-retry stopped to avoid duplicating completed steps.');
  assert.equal(formatGeminiSilenceTimeoutMailReconcileReason(payload, ['s/task-2']),
    'Mail turn was interrupted by Gemini silence timeout (30 min; active background tasks: task-8500, task-2; open tools: 1). Verify its receipt and actual outcome; automatic retry is disabled.');
  assert.equal(formatGeminiSilenceTimeoutNotice({timeoutMs: 600_000, mode: 'idle'}),
    'Gemini did not respond for 10 min (no active tools). Connection reset for state reconciliation.');
  assert.equal(formatGeminiSilenceTimeoutNotice(null),
    'Gemini did not respond for timeout limit. Connection reset for state reconciliation.');
});

test('without a liveness reason all three messages retain minutes even at an exact hour', () => {
  const payload = {timeoutMs: 3_600_000, totalSilentMs: 7_200_000, maxDurationMs: 14_400_000, heartbeatCount: 3};
  assert.equal(formatGeminiSilenceTimeoutNotice(payload),
    'Gemini did not respond for 60 min. Connection reset for state reconciliation.');
  assert.equal(formatGeminiSilenceTimeoutReconcileReason(payload),
    'Gemini turn interrupted by silence timeout (60 min). Auto-retry stopped to avoid duplicating completed steps.');
  assert.equal(formatGeminiSilenceTimeoutMailReconcileReason(payload),
    'Mail turn was interrupted by Gemini silence timeout (60 min). Verify its receipt and actual outcome; automatic retry is disabled.');
});

test('all timeout messages distinguish the active limit from inactivity and unavailable probes', () => {
  const cfg: Pick<Config, 'geminiToolMaxDurationMs'> = {geminiToolMaxDurationMs: 14_400_000};
  const payload: GeminiSilenceTimeoutPayload = {
    timeoutMs: 1_800_000, backgroundTaskIds: ['s/task-1'], openToolCount: 2,
    maxDurationMs: cfg.geminiToolMaxDurationMs, totalSilentMs: 14_400_000, heartbeatCount: 7,
  };
  assert.equal(formatGeminiSilenceTimeoutNotice({...payload, livenessReason: 'max_duration'}),
    'Gemini did not respond for 4 h (active background task: task-1; open tools: 2; max active tool limit (4 h) reached). Connection reset for state reconciliation.');
  assert.equal(formatGeminiSilenceTimeoutReconcileReason({...payload, livenessReason: 'max_duration'}),
    'Gemini turn interrupted by silence timeout (4 h; active background task: task-1; open tools: 2; max active tool limit (4 h) reached). Auto-retry stopped to avoid duplicating completed steps.');
  assert.equal(formatGeminiSilenceTimeoutMailReconcileReason({...payload, livenessReason: 'max_duration'}),
    'Mail turn was interrupted by Gemini silence timeout (4 h; active background task: task-1; open tools: 2; max active tool limit (4 h) reached). Verify its receipt and actual outcome; automatic retry is disabled.');
  assert.equal(formatGeminiSilenceTimeoutNotice({...payload, totalSilentMs: undefined, livenessReason: 'max_duration'}),
    'Gemini did not respond for 4 h (active background task: task-1; open tools: 2; max active tool limit (4 h) reached). Connection reset for state reconciliation.');
  for (const format of [
    formatGeminiSilenceTimeoutNotice,
    formatGeminiSilenceTimeoutReconcileReason,
    formatGeminiSilenceTimeoutMailReconcileReason,
  ]) {
    const limit = format({...payload, totalSilentMs: 14_401_000, livenessReason: 'max_duration'});
    assert.match(limit, /240 min.*active background task: task-1; open tools: 2; max active tool limit \(4 h\) reached/);
    assert.doesNotMatch(limit, /no task log/);
    const idle = format({...payload, livenessReason: 'no_activity'});
    assert.match(idle, /30 min.*active background task: task-1; open tools: 2; no task log, CPU, or I\/O activity/);
    assert.doesNotMatch(idle, /max active tool limit/);
    const unavailable = format({...payload, livenessReason: 'probe_unavailable'});
    assert.match(unavailable, /30 min.*active background task: task-1; open tools: 2/);
    assert.doesNotMatch(unavailable, /no task log|max active tool limit/);
  }
});

test('missing active limit falls back first to total silence, then the timeout window', () => {
  const payload = {livenessReason: 'max_duration', timeoutMs: 600_000} as const;
  assert.equal(formatGeminiSilenceTimeoutNotice({...payload, totalSilentMs: 7_200_000}),
    'Gemini did not respond for 2 h (max active tool limit (2 h) reached). Connection reset for state reconciliation.');
  assert.equal(formatGeminiSilenceTimeoutNotice(payload),
    'Gemini did not respond for 10 min (max active tool limit (10 min) reached). Connection reset for state reconciliation.');
});
