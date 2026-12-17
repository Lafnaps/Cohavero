import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {latestOwnerInstructionId, hasUncertainOrActiveSteer} from '../src/manual-self-continue.ts';
import {manualParentWake} from '../src/manual-parent-wake.ts';
import {StreamingDeltaCoalescer} from '../src/streaming-delta-coalescer.ts';

test('G113-r2: findLastMessageMetadata, latestOwnerInstructionId and hasUncertainOrActiveSteer match store.messages() without full body scans', () => {
  const s = new Store(':memory:');
  try {
    const c = s.create({engine: 'codex', profile: 'mock', cwd: process.cwd(), project: 'P', entity: 'E', autoContinue: true} as any);
    const u1 = randomUUID();
    s.enqueue(c.id, u1, 'First owner instruction', [], {role: 'user'});
    s.patchMessage(u1, {status: 'completed', completionPending: false, nativeTurnId: 't1'});
    s.reply(c.id, 'Large assistant reply '.repeat(200), 't1');
    const u2 = randomUUID();
    s.enqueue(c.id, u2, 'Second owner instruction', [], {role: 'user'});
    s.patchMessage(u2, {status: 'completed', completionPending: false, nativeTurnId: 't2'});

    // Guard against full store.messages() calls in fast metadata paths.
    let fullScans = 0;
    const origMessages = s.messages.bind(s);
    s.messages = ((id: string) => {
      fullScans++;
      return origMessages(id);
    }) as any;

    assert.equal(latestOwnerInstructionId(s, c.id, 'task-1'), u2);
    assert.equal(latestOwnerInstructionId(s, c.id, 'other-task'), u2);
    assert.equal(hasUncertainOrActiveSteer(s, c.id), false);
    assert.equal(fullScans, 0, 'latestOwnerInstructionId and hasUncertainOrActiveSteer must not call store.messages()');

    // Steer detection still fires immediately via pendingInputMetadata.
    const steer = randomUUID();
    s.enqueue(c.id, steer, 'Steer input', [], {role: 'user', deliveryMode: 'immediate'});
    s.patchMessage(steer, {status: 'steer_uncertain'});
    assert.equal(hasUncertainOrActiveSteer(s, c.id), true);
    assert.equal(fullScans, 0, 'hasUncertainOrActiveSteer must stay on pendingInputMetadata');
  } finally {
    s.close();
  }
});

test('G113-r2: manualParentWake avoids full store.messages() scans for inactive or non-matching tasks', () => {
  const s = new Store(':memory:');
  const mail = new WorkspaceMail(s);
  try {
    const c = s.create({engine: 'codex', profile: 'mock', cwd: process.cwd(), project: 'P', entity: 'E', autoContinue: true} as any);
    const u1 = randomUUID();
    s.enqueue(c.id, u1, 'Owner prompt', [], {role: 'user'});
    s.patchMessage(u1, {status: 'completed', completionPending: false, nativeTurnId: 't1'});
    for (let i = 0; i < 20; i++) s.reply(c.id, 'Reply ' + i, 't1');

    let fullScans = 0;
    const origMessages = s.messages.bind(s);
    s.messages = ((id: string) => {
      fullScans++;
      return origMessages(id);
    }) as any;

    // Historical work whose id != c.activeTaskId must exit without scanning messages.
    const fakeWork: any = {
      id: 'old-task-id',
      origin: 'chat',
      conversationId: c.id,
      messageId: u1,
      status: 'waiting_children',
      ownerScope: {version: 1, policy: 'until_exhausted', registrationPending: false, ownerInputId: u1, quote: 'Owner prompt', nativeId: null},
    };
    assert.equal(manualParentWake(s, mail, fakeWork), undefined);
    assert.equal(fullScans, 0, 'manualParentWake must not scan store.messages()');
  } finally {
    s.close();
  }
});

test('G113-r2: Store.snapshot with chunked rate=100 produces valid readable SQLite snapshot', async () => {
  assert.ok(process.env.AW_TEST_ROOT);
  const dir = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT, 'snapshot-rate-'));
  const srcPath = path.join(dir, 'src.sqlite');
  const dstPath = path.join(dir, 'dst.sqlite');
  const s = new Store(srcPath);
  try {
    const c = s.create({engine: 'codex', profile: 'mock', cwd: dir, project: 'P', entity: 'E'} as any);
    s.enqueue(c.id, randomUUID(), 'Snapshot check', [], {role: 'user'});
    await s.snapshot(dstPath);
    const copy = new Store(dstPath);
    try {
      assert.equal(copy.conversations().length, 1);
      assert.equal(copy.conversations()[0].id, c.id);
    } finally {
      copy.close();
    }
  } finally {
    s.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('G113-r2: ProjectTree and ProjectOverview default terminals/workSummary/insights props use stable module constants', () => {
  const treeSrc = fs.readFileSync(new URL('../ui/project-tree.tsx', import.meta.url), 'utf8');
  const projSrc = fs.readFileSync(new URL('../ui/projects.tsx', import.meta.url), 'utf8');
  assert.match(treeSrc, /const EMPTY_TERMINALS\b[\s\S]*terminals\s*=\s*EMPTY_TERMINALS/);
  assert.doesNotMatch(treeSrc, /terminals\s*=\s*\[\]/);
  assert.match(projSrc, /const EMPTY_TERMINALS\b[\s\S]*terminals\s*=\s*EMPTY_TERMINALS/);
  assert.doesNotMatch(projSrc, /terminals\s*=\s*\[\]/);
});

test('G113-r3: StreamingDeltaCoalescer reduces rapid token writes while preserving text and authoritative flush/discard', () => {
  let clock = 1000;
  const flushed: Array<{messageId: string; text: string; status: string}> = [];
  const coalescer = new StreamingDeltaCoalescer(250, (e) => flushed.push({messageId: e.messageId, text: e.text, status: e.status}), () => clock);

  let text = '';
  for (let i = 0; i < 100; i++) {
    text += 'x';
    coalescer.push({chatId: 'c1', messageId: 'm1', text, status: 'streaming', patch: {}});
    clock += 2; // 100 tokens over 200ms (< 250ms window)
  }
  // First delta flushes immediately; remaining 99 are coalesced in memory.
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].text, 'x');
  assert.equal(coalescer.latestText('m1'), 'x'.repeat(100));
  assert.equal(coalescer.pendingCount(), 1);

  // Authoritative conversation flush (e.g. GET detail / finish / shutdown) persists full text in one write.
  assert.equal(coalescer.flushConversation('c1'), 1);
  assert.equal(flushed.length, 2);
  assert.equal(flushed[1].text, 'x'.repeat(100));
  assert.equal(coalescer.pendingCount(), 0);

  // Discard before item/completed cancels buffered delta without extra write.
  coalescer.push({chatId: 'c1', messageId: 'm1', text: 'stale', status: 'streaming', patch: {}});
  coalescer.discard('m1');
  assert.equal(coalescer.pendingCount(), 0);
  assert.equal(flushed.length, 2);
});

test('G113-r3: Store.reply accepts extraPatch in one atomic write without separate patchMessage', () => {
  const s = new Store(':memory:');
  try {
    const c = s.create({engine: 'codex', profile: 'mock', cwd: process.cwd(), project: 'P', entity: 'E'} as any);
    const saved = s.reply(c.id, 'native-item-1', 'Hello world', 'completed', {
      nativeTurnId: 'turn-1',
      authorKind: 'primary',
      authorPath: '/root',
    });
    assert.equal(saved.text, 'Hello world');
    assert.equal(saved.nativeTurnId, 'turn-1');
    assert.equal(saved.authorKind, 'primary');
    const readBack = s.message('native-item-1');
    assert.equal(readBack?.text, 'Hello world');
    assert.equal(readBack?.nativeTurnId, 'turn-1');
    assert.equal(readBack?.authorPath, '/root');
  } finally {
    s.close();
  }
});

test('G113-r3: check-test-baseline fails closed on empty, truncated, unknown format, TAP new failure, and new skip', () => {
  assert.ok(process.env.AW_TEST_ROOT);
  const dir = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT, 'baseline-cli-'));
  const checker = fileURLToPath(new URL('./helpers/check-test-baseline.mjs', import.meta.url));
  const runCli = (name: string, content: string) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content, 'utf8');
    const r = spawnSync(process.execPath, [checker, file], {encoding: 'utf8', windowsHide: true});
    return {status: r.status, out: JSON.parse(r.stdout)};
  };
  try {
    // 1. Valid complete spec log using an entry from the real Wave 0 registry -> exit 0, ok: true
    const realReg = JSON.parse(fs.readFileSync(new URL('./test-baseline-registry.json', import.meta.url), 'utf8'));
    const knownFail = realReg.knownHistoricalFailuresNormalized[0];
    const knownSkip = realReg.knownSkippedNormalized[0];
    const validSpec = [
      '✔ passing test (1.0ms)',
      `✖ ${knownFail} (2.0ms)`,
      `﹣ ${knownSkip} (0.5ms) # SKIP`,
      'ℹ tests 3',
      'ℹ pass 1',
      'ℹ fail 1',
      'ℹ cancelled 0',
      'ℹ skipped 1',
    ].join('\n');
    const okRes = runCli('valid-spec.log', validSpec);
    assert.equal(okRes.status, 0);
    assert.equal(okRes.out.ok, true);

    // 2. Complete TAP log with 1 new failure -> exit 1, ok: false, reports exact test name
    const tapNewFail = [
      'TAP version 13',
      'ok 1 - passing test',
      'not ok 2 - brand new regression',
      '# tests 2',
      '# pass 1',
      '# fail 1',
      '# cancelled 0',
      '# skipped 0',
    ].join('\n');
    const tapRes = runCli('tap-fail.log', tapNewFail);
    assert.equal(tapRes.status, 1);
    assert.equal(tapRes.out.ok, false);
    assert.equal(tapRes.out.format, 'tap');
    assert.deepEqual(tapRes.out.newRegressions, ['brand new regression']);

    // 3. Empty log -> exit 1, ok: false
    const emptyRes = runCli('empty.log', '');
    assert.equal(emptyRes.status, 1);
    assert.equal(emptyRes.out.ok, false);

    // 4. Truncated spec log (missing summary) -> exit 1, ok: false
    const truncRes = runCli('trunc.log', `✔ passing test (1.0ms)\n✖ ${knownFail} (2.0ms)\n`);
    assert.equal(truncRes.status, 1);
    assert.equal(truncRes.out.ok, false);

    // 5. Unknown format -> exit 1, ok: false
    const unkRes = runCli('unknown.log', 'random output without reporter markers\n');
    assert.equal(unkRes.status, 1);
    assert.equal(unkRes.out.ok, false);

    // 6. Previously passing test flipped to SKIP -> exit 1, ok: false, names the new skip
    const specNewSkip = [
      '﹣ newly skipped test (0.5ms) # SKIP',
      `✖ ${knownFail} (2.0ms)`,
      `﹣ ${knownSkip} (0.5ms) # SKIP`,
      'ℹ tests 3',
      'ℹ pass 0',
      'ℹ fail 1',
      'ℹ cancelled 0',
      'ℹ skipped 2',
    ].join('\n');
    const skipRes = runCli('new-skip.log', specNewSkip);
    assert.equal(skipRes.status, 1);
    assert.equal(skipRes.out.ok, false);
    assert.deepEqual(skipRes.out.newSkips, ['newly skipped test']);

    // 7. G113-r4 P2 #1: TAP with deleted `not ok` entry (summary fail=2, only 1 known failure line) -> FAIL CLOSED
    const tapMissingFail = [
      'TAP version 13',
      `not ok 1 - ${knownFail}`,
      '# tests 2',
      '# suites 0',
      '# pass 0',
      '# fail 2',
      '# cancelled 0',
      '# skipped 0',
    ].join('\n');
    const tapMissingFailRes = runCli('tap-missing-fail.log', tapMissingFail);
    assert.equal(tapMissingFailRes.status, 1);
    assert.equal(tapMissingFailRes.out.ok, false);
    assert.match(tapMissingFailRes.out.formatError, /Incomplete TAP log/);

    // 8. G113-r4 P2 #1: TAP with deleted `# SKIP` entry (summary skipped=2, only 1 known skip line) -> FAIL CLOSED
    const tapMissingSkip = [
      'TAP version 13',
      `ok 1 - ${knownSkip} # SKIP`,
      '# tests 2',
      '# suites 0',
      '# pass 0',
      '# fail 0',
      '# cancelled 0',
      '# skipped 2',
    ].join('\n');
    const tapMissingSkipRes = runCli('tap-missing-skip.log', tapMissingSkip);
    assert.equal(tapMissingSkipRes.status, 1);
    assert.equal(tapMissingSkipRes.out.ok, false);
    assert.match(tapMissingSkipRes.out.formatError, /Incomplete TAP log/);

    // 9. G113-r4 P2 #1: spec footer-only log declaring 2 passing tests without per-test lines -> FAIL CLOSED
    const specFooterOnly = [
      'ℹ tests 2',
      'ℹ suites 0',
      'ℹ pass 2',
      'ℹ fail 0',
      'ℹ cancelled 0',
      'ℹ skipped 0',
    ].join('\n');
    const specFooterRes = runCli('spec-footer-only.log', specFooterOnly);
    assert.equal(specFooterRes.status, 1);
    assert.equal(specFooterRes.out.ok, false);
    assert.match(specFooterRes.out.formatError, /Incomplete spec log/);

    // 10. G113-r4 P2 #1: spec with nested tests + describe suites + repeated failing tests tail -> ACCEPTED
    const specNestedWithSuites = [
      '▶ suite ok',
      '  ✔ child pass (0.5ms)',
      '✔ suite ok (1.0ms)',
      `▶ ${knownFail}`,
      `  ✖ ${knownFail} (1.0ms)`,
      `  ﹣ ${knownSkip} (0.2ms) # SKIP`,
      `✖ ${knownFail} (2.0ms)`,
      'ℹ tests 4',
      'ℹ suites 1',
      'ℹ pass 1',
      'ℹ fail 2',
      'ℹ cancelled 0',
      'ℹ skipped 1',
      '',
      '✖ failing tests:',
      '',
      `✖ ${knownFail} (1.0ms)`,
    ].join('\n');
    const specNestedRes = runCli('spec-nested.log', specNestedWithSuites);
    assert.equal(specNestedRes.status, 0);
    assert.equal(specNestedRes.out.ok, true);
    assert.equal(specNestedRes.out.failCount, 2);

    // 11. G113-r5 P2 #2: Real Node TAP with suite after() hookFailed (tests=1, pass=1, fail=0, suites=1) -> REJECTED (exit 1)
    const tapHookFail = [
      'TAP version 13',
      '# Subtest: ordinary group',
      '    # Subtest: child ok',
      '    ok 1 - child ok',
      '      ---',
      '      duration_ms: 0.4',
      "      type: 'test'",
      '      ...',
      '    1..1',
      'not ok 1 - ordinary group',
      '  ---',
      '  duration_ms: 1.1',
      "  type: 'suite'",
      "  failureType: 'hookFailed'",
      "  error: 'after boom'",
      '  ...',
      '1..1',
      '# tests 1',
      '# suites 1',
      '# pass 1',
      '# fail 0',
      '# cancelled 0',
      '# skipped 0',
      '# todo 0',
    ].join('\n');
    const tapHookRes = runCli('tap-hook-fail.log', tapHookFail);
    assert.equal(tapHookRes.status, 1);
    assert.equal(tapHookRes.out.ok, false);
    assert.deepEqual(tapHookRes.out.newRegressions, ['ordinary group']);

    // 12. G113-r5 P2 #2: Real Node spec with suite after() hookFailed -> REJECTED (exit 1)
    const specHookFail = [
      '▶ ordinary group',
      '  ✔ child ok (0.4ms)',
      '✖ ordinary group (1.1ms)',
      'ℹ tests 1',
      'ℹ suites 1',
      'ℹ pass 1',
      'ℹ fail 0',
      'ℹ cancelled 0',
      'ℹ skipped 0',
      'ℹ todo 0',
      '',
      '✖ failing tests:',
      '',
      '✖ ordinary group (1.1ms)',
    ].join('\n');
    const specHookRes = runCli('spec-hook-fail.log', specHookFail);
    assert.equal(specHookRes.status, 1);
    assert.equal(specHookRes.out.ok, false);
    assert.deepEqual(specHookRes.out.newRegressions, ['ordinary group']);

    // 13. G113-r5 P2 #3: Real Node green spec with empty describe, describe.todo, and describe.skip (no `▶` header) -> ACCEPTED (exit 0)
    const specEmptySuites = [
      '✔ empty suite (0.5ms)',
      '✔ todo suite (0.1ms) # TODO',
      '﹣ skip suite (0.1ms) # SKIP',
      '✔ normal pass (1.0ms)',
      'ℹ tests 1',
      'ℹ suites 3',
      'ℹ pass 1',
      'ℹ fail 0',
      'ℹ cancelled 0',
      'ℹ skipped 0',
      'ℹ todo 0',
    ].join('\n');
    const specEmptyRes = runCli('spec-empty-suites.log', specEmptySuites);
    assert.equal(specEmptyRes.status, 0);
    assert.equal(specEmptyRes.out.ok, true);

    // 14. G113-r6 P2 #1: spec with after() hookFailed truncated right after `✖ failing tests:` -> FAIL CLOSED (exit 1)
    const specTruncAfterHeader = [
      '▶ ordinary group',
      '  ✔ child ok (0.4ms)',
      '✖ ordinary group (1.1ms)',
      'ℹ tests 1',
      'ℹ suites 1',
      'ℹ pass 1',
      'ℹ fail 0',
      'ℹ cancelled 0',
      'ℹ skipped 0',
      'ℹ todo 0',
      '',
      '✖ failing tests:',
    ].join('\n');
    const truncDiagRes = runCli('spec-trunc-diag.log', specTruncAfterHeader);
    assert.equal(truncDiagRes.status, 1);
    assert.equal(truncDiagRes.out.ok, false);
    assert.match(truncDiagRes.out.formatError, /Truncated spec log/);

    // 15. G113-r6 P2 #2: spec with empty describe.skip + known skipped test:
    //     (a) spec alone fails closed as ambiguous; (b) spec + companion --tap distinguishes suite vs test in BOTH permutations!
    const specAmbigA = [
      '✔ passing test (0.5ms)',
      '﹣ empty skip (0.1ms) # SKIP',
      `﹣ ${knownSkip} (0.1ms) # SKIP`,
      'ℹ tests 2',
      'ℹ suites 1',
      'ℹ pass 1',
      'ℹ fail 0',
      'ℹ cancelled 0',
      'ℹ skipped 1',
      'ℹ todo 0',
    ].join('\n');
    const ambigAlone = runCli('spec-ambig-a.log', specAmbigA);
    assert.equal(ambigAlone.status, 1);
    assert.equal(ambigAlone.out.ok, false);
    assert.match(ambigAlone.out.formatError, /Ambiguous spec log/);

    const tapCaseA = [
      'TAP version 13',
      'ok 1 - passing test',
      '  ---',
      "  type: 'test'",
      '  ...',
      'ok 2 - empty skip # SKIP',
      '  ---',
      "  type: 'suite'",
      '  ...',
      `ok 3 - ${knownSkip} # SKIP`,
      '  ---',
      "  type: 'test'",
      '  ...',
      '# tests 2',
      '# suites 1',
      '# pass 1',
      '# fail 0',
      '# cancelled 0',
      '# skipped 1',
      '# todo 0',
    ].join('\n');
    const tapCaseB = [
      'TAP version 13',
      'ok 1 - passing test',
      '  ---',
      "  type: 'test'",
      '  ...',
      `ok 2 - ${knownSkip} # SKIP`,
      '  ---',
      "  type: 'suite'",
      '  ...',
      'ok 3 - empty skip # SKIP',
      '  ---',
      "  type: 'test'",
      '  ...',
      '# tests 2',
      '# suites 1',
      '# pass 1',
      '# fail 0',
      '# cancelled 0',
      '# skipped 1',
      '# todo 0',
    ].join('\n');
    const specFileA = path.join(dir, 'spec-ambig-a.log');
    const tapFileA = path.join(dir, 'tap-case-a.log');
    const tapFileB = path.join(dir, 'tap-case-b.log');
    fs.writeFileSync(tapFileA, tapCaseA, 'utf8');
    fs.writeFileSync(tapFileB, tapCaseB, 'utf8');

    const dualA = spawnSync(process.execPath, [checker, specFileA, '--tap', tapFileA], {encoding: 'utf8', windowsHide: true});
    const outA = JSON.parse(dualA.stdout);
    assert.equal(dualA.status, 0);
    assert.equal(outA.ok, true);
    assert.deepEqual(outA.newSkips, []);

    const dualB = spawnSync(process.execPath, [checker, specFileA, '--tap', tapFileB], {encoding: 'utf8', windowsHide: true});
    const outB = JSON.parse(dualB.stdout);
    assert.equal(dualB.status, 1);
    assert.equal(outB.ok, false);
    assert.deepEqual(outB.newSkips, ['empty skip']);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('G113-r4: StreamingDeltaCoalescer retains pending delta on transient write error and commits ABC once on recovery', () => {
  let clock = 1000;
  let failWrites = false;
  const writes: Array<{messageId: string; text: string}> = [];
  const coalescer = new StreamingDeltaCoalescer(
    250,
    (entry) => {
      if (failWrites) throw new Error('SQLITE_READONLY: transient write failure');
      writes.push({messageId: entry.messageId, text: entry.text});
    },
    () => clock,
  );

  // First delta A flushes immediately.
  coalescer.push({chatId: 'c1', messageId: 'm1', text: 'A', status: 'streaming', patch: {}});
  assert.equal(writes.length, 1);
  assert.equal(writes[0].text, 'A');

  // Second delta B within 250ms buffers AB.
  clock += 10;
  coalescer.push({chatId: 'c1', messageId: 'm1', text: 'AB', status: 'streaming', patch: {}});
  assert.equal(coalescer.pendingCount(), 1);
  assert.equal(coalescer.latestText('m1'), 'AB');

  // Transient SQLite write error: flushConversation MUST throw (not report 1) and retain AB.
  failWrites = true;
  assert.throws(() => coalescer.flushConversation('c1'), /SQLITE_READONLY/);
  assert.equal(coalescer.pendingCount(), 1);
  assert.equal(coalescer.latestText('m1'), 'AB');

  // Recovery + next delta C builds ABC from retained AB and flushes once.
  failWrites = false;
  clock += 10;
  const prevText = coalescer.peek('m1')?.text ?? 'A';
  coalescer.push({chatId: 'c1', messageId: 'm1', text: prevText + 'C', status: 'streaming', patch: {}});
  assert.equal(coalescer.flushConversation('c1'), 1);
  assert.equal(coalescer.pendingCount(), 0);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].text, 'ABC');
  assert.equal(coalescer.flushConversation('c1'), 0);
});

test('G113-r4: manager.ts filters high-frequency item/*Delta events, updates pending modelSignature on reroute, and flushes after agent/LAN teardown', () => {
  const managerSrc = fs.readFileSync(new URL('../src/manager.ts', import.meta.url), 'utf8');
  const turnSrc = fs.readFileSync(new URL('../src/manager-turn-engine.ts', import.meta.url), 'utf8');
  // P1: item/commandExecution/outputDelta and other camelCase item/*Delta events do not fall through to event()
  assert.match(turnSrc, /method\.startsWith\("item\/"\)\s*&&\s*\/\(\?:delta\|Delta\)\$\/\.test\(method\)/);
  // P2 #3: streamingDeltas onFlush does NOT swallow store.reply errors in catch {}
  const coalescerBlock = managerSrc.slice(managerSrc.indexOf('const streamingDeltas = new StreamingDeltaCoalescer'), managerSrc.indexOf('const store = new Store'));
  assert.doesNotMatch(coalescerBlock, /catch\s*\{\s*\}/);
  // P2 #4: both syncTurnModelSignatures and streamingDeltas onFlush preserve confirmed modelSignature
  assert.match(coalescerBlock, /buildTurnModelSignature/);
  const syncBlock = turnSrc.slice(turnSrc.indexOf('function syncTurnModelSignatures'), turnSrc.indexOf('async function finish('));
  assert.match(syncBlock, /streamingDeltas\.updatePending/);
  // P2 #2: performShutdown flushes streamingDeltas AFTER agents close and BEFORE store.close()
  const shutdownSrc = fs.readFileSync(new URL('../src/manager-shutdown.ts', import.meta.url), 'utf8');
  const agentsIdx = shutdownSrc.indexOf("shutdownPhase = 'agents'");
  const flushIdx = shutdownSrc.indexOf("shutdownPhase = 'flush_streams'");
  const storeCloseIdx = shutdownSrc.indexOf('store.close()');
  assert.ok(agentsIdx > 0 && flushIdx > agentsIdx && storeCloseIdx > flushIdx, 'performShutdown must flush streamingDeltas after agents close and before store.close()');
  // G113-r5 P2 #1: item/completed discards buffered delta ONLY AFTER store.reply succeeds in both commentary and final branches
  const completedIdx = turnSrc.indexOf('if (method === "item/completed")');
  const userMsgIdx = turnSrc.indexOf('if (i.type === "userMessage")', completedIdx);
  const completedAgentBlock = turnSrc.slice(completedIdx, userMsgIdx);
  const commentaryIdx = completedAgentBlock.indexOf('if (i.phase === "commentary")');
  const elseIdx = completedAgentBlock.indexOf('} else {', commentaryIdx);
  assert.equal(completedAgentBlock.slice(0, commentaryIdx).includes('discard(mid)'), false, 'must not discard buffered delta before event/store.reply');
  const commentaryBranch = completedAgentBlock.slice(commentaryIdx, elseIdx);
  assert.ok(commentaryBranch.indexOf('store.reply(') < commentaryBranch.indexOf('discard(mid)'), 'commentary branch must discard only after store.reply succeeds');
  const finalBranch = completedAgentBlock.slice(elseIdx);
  assert.ok(finalBranch.indexOf('store.reply(') < finalBranch.indexOf('discard(mid)'), 'final branch must discard only after store.reply succeeds');
});

test('G113-r4: confirmed model/rerouted observedModel survives buffered delta flush on history read', () => {
  const s = new Store(':memory:');
  try {
    const c = s.create({engine: 'codex', profile: 'mock', cwd: process.cwd(), project: 'P', entity: 'E', model: 'model-req'} as any);
    let clock = 1000;
    const coalescer = new StreamingDeltaCoalescer(
      250,
      (entry) => {
        let nextPatch = entry.patch;
        if (nextPatch.modelSignature) {
          const existingSig = s.message(entry.messageId)?.modelSignature;
          const mergedExisting = existingSig
            ? {
                ...nextPatch.modelSignature,
                requestedModel: existingSig.requestedModel ?? nextPatch.modelSignature.requestedModel,
                sentModel: existingSig.sentModel ?? nextPatch.modelSignature.sentModel,
                observedModel: existingSig.observedModel ?? nextPatch.modelSignature.observedModel,
              }
            : nextPatch.modelSignature;
          nextPatch = {
            ...nextPatch,
            modelSignature: {
              ...mergedExisting,
              observedModel: s.get(entry.chatId).executionSettings?.model.status === 'confirmed'
                ? s.get(entry.chatId).executionSettings!.model.value
                : mergedExisting.observedModel,
            },
          };
        }
        s.reply(entry.chatId, entry.messageId, entry.text, entry.status, nextPatch);
      },
      () => clock,
    );

    const mid = 'native-item-reroute';
    const baseSig = {engine: 'codex' as const, profile: 'mock', requestedModel: 'model-req', sentModel: 'model-req', observedModel: null, effort: null, serviceTier: null};
    // Delta 1 flushes immediately with observedModel=null.
    coalescer.push({chatId: c.id, messageId: mid, text: 'A', status: 'streaming', patch: {nativeTurnId: 't1', authorKind: 'primary', modelSignature: baseSig}});
    // Delta 2 buffers AB with stale observedModel=null.
    clock += 10;
    coalescer.push({chatId: c.id, messageId: mid, text: 'AB', status: 'streaming', patch: {nativeTurnId: 't1', authorKind: 'primary', modelSignature: baseSig}});
    // model/rerouted confirms observedModel='model-confirmed' on conversation + persisted message + pending entry.
    s.executionSettings.rerouted(c.id, {threadId: c.nativeId, turnId: 't1', toModel: 'model-confirmed'});
    s.patchMessage(mid, {modelSignature: {...baseSig, observedModel: 'model-confirmed'}});
    coalescer.updatePending(c.id, (entry) => ({
      ...entry,
      patch: {...entry.patch, modelSignature: {...entry.patch.modelSignature!, observedModel: 'model-confirmed'}},
    }));
    // History read flushes buffered AB: observedModel MUST remain 'model-confirmed'.
    assert.equal(coalescer.flushConversation(c.id), 1);
    const saved = s.message(mid);
    assert.equal(saved?.text, 'AB');
    assert.equal(saved?.modelSignature?.observedModel, 'model-confirmed');
  } finally {
    s.close();
  }
});
