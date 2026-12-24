import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {ChatComposer} from '../ui/chat-composer.tsx';
import {I18nProvider} from '../ui/i18n/index.ts';
import {ruCore} from '../ui/i18n/locales/ru/core.ts';
import {WorkElapsed} from '../ui/work-elapsed.tsx';
import {resolveBoundConversationSession} from '../ui/use-bound-conversation-session.ts';

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function makeObservation(overrides: Record<string, any> = {}) {
  const base = {
    schemaVersion: 1,
    revision: 'rev-1',
    controlRevision: 'crev-1',
    observedAt: '2026-12-02T17:00:00.000Z',
    observationOrder: {epoch: 'epoch-1', sequence: 10},
    identity: {
      scope: 'entity_lane',
      projectId: 'proj-1',
      entityId: 'ent-1',
      entityName: 'Worker',
      conversationId: 'chat-current',
      engine: 'codex',
      profile: '.codex',
      nativeSessionId: 'native-1',
      runId: null,
      hostId: 'host-alpha',
    },
    execution: {kind: 'managed', state: 'idle', reason: ''},
    ownership: {mode: 'managed'},
    policy: {
      control: {state: 'open', code: 'READY', title: 'Ready', reason: ''},
      task: {items: []},
      blockers: [],
    },
    capabilities: {
      history: {status: 'supported', allowed: true, reason: ''},
      send: {status: 'supported', allowed: true, reason: ''},
      steer: {status: 'supported', allowed: false, reason: 'Not active'},
      interrupt: {status: 'supported', allowed: true, reason: ''},
      pauseQueue: {status: 'supported', allowed: true, reason: ''},
      resume: {status: 'supported', allowed: true, reason: ''},
      transfer: {status: 'unsupported', allowed: false, reason: ''},
    },
    laneView: {
      blockingIncomingWork: {
        id: 'work-1',
        status: 'waiting_owner',
        fromEntity: 'Advisor',
        fromConversationId: 'chat-parent',
        parentWorkId: 'parent-1',
        parentStatus: 'waiting_children',
        parentOwned: true,
        reason: 'Reply needed',
        updatedAt: 100,
        key: 'k-1',
        root: 'parent-1',
        reportStatus: 'waiting_owner',
        reportMessageId: 'm-1',
        nextStep: '',
        overrideActions: {canResume: true, canCancel: true, canCancelAndSend: true},
      },
    },
  };
  return {
    ...base,
    ...overrides,
    identity: {...base.identity, ...(overrides.identity || {})},
    execution: {...base.execution, ...(overrides.execution || {})},
    ownership: {...base.ownership, ...(overrides.ownership || {})},
  };
}

test('SEQ 117 Wave B: resolveBoundConversationSession keeps Primary & SplitPane consistent on current, historical, and external sessions', () => {
  const currentObs = makeObservation();
  const historicalChat = {
    id: 'chat-old',
    project: 'proj-1',
    entity: 'Worker',
    entityId: 'ent-1',
    engine: 'codex',
    profile: '.codex',
    nativeId: 'native-old',
    currentSession: makeObservation({identity: {conversationId: 'chat-current'}}),
  };
  const currentChat = {
    id: 'chat-current',
    project: 'proj-1',
    entity: 'Worker',
    entityId: 'ent-1',
    engine: 'codex',
    profile: '.codex',
    nativeId: 'native-1',
    currentSession: currentObs,
  };

  // 1) Primary waits for matching detail before binding chat; SplitPane falls back to list snapshot while loading
  const primaryLoading = resolveBoundConversationSession({
    chatId: 'chat-current',
    chats: [currentChat],
    detail: null,
    requireDetail: true,
    sendMode: 'after_step',
  });
  assert.equal(primaryLoading.chat, undefined);
  assert.equal(primaryLoading.headingChat?.id, 'chat-current');
  assert.equal(primaryLoading.boundCurrentSession, null);

  const splitLoading = resolveBoundConversationSession({
    chatId: 'chat-current',
    chats: [currentChat],
    detail: null,
    requireDetail: false,
    sendMode: 'after_step',
  });
  assert.equal(splitLoading.chat?.id, 'chat-current');
  assert.equal(splitLoading.boundCurrentSession?.identity.conversationId, 'chat-current');
  assert.equal(splitLoading.blockingIncomingWork?.id, 'work-1');

  // 2) Historical conversation: BOTH Primary & SplitPane refuse boundCurrentSession, blockingIncomingWork, and sendCapability
  for (const requireDetail of [true, false]) {
    const resolved = resolveBoundConversationSession({
      chatId: 'chat-old',
      chats: [historicalChat, currentChat],
      detail: {conversation: historicalChat},
      requireDetail,
      sendMode: 'after_step',
    });
    assert.equal(resolved.chat?.id, 'chat-old');
    assert.equal(resolved.boundCurrentSession, null, `requireDetail=${requireDetail} must not bind foreign session`);
    assert.equal(resolved.blockingIncomingWork, null);
    assert.equal(resolved.sendCapability.allowed, false);
    assert.match(resolved.sendCapability.reason, /Another web chat/i);
  }

  // 3) External run & steer capability resolution
  const extObs = makeObservation({
    execution: {kind: 'external_run', state: 'observed', reason: ''},
    ownership: {mode: 'external'},
  });
  const extChat = {...currentChat, currentSession: extObs};
  const extResolved = resolveBoundConversationSession({
    chatId: 'chat-current',
    chats: [extChat],
    detail: {conversation: extChat, steerTurnId: 'turn-7'},
    requireDetail: true,
    sendMode: 'immediate',
  });
  assert.equal(extResolved.isExternalRun, true);
  assert.equal(extResolved.stopAction, 'pauseQueue');
  assert.equal(extResolved.sendCapKey, 'steer');
  assert.equal(extResolved.sendCapability.allowed, false);
  assert.equal(extResolved.sendCapabilityFor('after_step').allowed, true);
});

test('SEQ 117 Wave B: UI module decomposition keeps split-pane < 450 lines and use-chat-composer thin', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const lineCount = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8').split(/\r?\n/).length;

  assert.ok(lineCount('ui/split-pane.tsx') < 450, `ui/split-pane.tsx must stay < 450 lines (got ${lineCount('ui/split-pane.tsx')})`);
  assert.ok(
    lineCount('ui/use-chat-composer.ts') < 280,
    `ui/use-chat-composer.ts should be a thin orchestrator < 280 lines (got ${lineCount('ui/use-chat-composer.ts')})`,
  );
  for (const rel of [
    'ui/use-bound-conversation-session.ts',
    'ui/use-chat-draft-and-files.ts',
    'ui/use-pending-intents.ts',
    'ui/use-composer-actions.ts',
    'ui/use-workspace-panels.ts',
  ]) {
    assert.ok(fs.existsSync(path.join(root, rel)), `Expected extracted module ${rel}`);
  }
});

test('Composer "+" keeps only file attachment, SplitPane drops "1 step" and mounts WorkElapsed', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const css = fs.readFileSync(path.join(root, 'ui/theme.css'), 'utf8');
  const splitSrc = fs.readFileSync(path.join(root, 'ui/split-pane.tsx'), 'utf8');

  const baseToolsIdx = css.indexOf('.conversation-column .composer-tools {');
  const splitToolsMatch = /\.conversation-column\.split-pane \.composer-tools\s*\{[^}]*width:\s*auto;/m.exec(css);
  assert.ok(baseToolsIdx >= 0, 'Expected base desktop .conversation-column .composer-tools rule');
  assert.ok(splitToolsMatch, 'Expected .conversation-column.split-pane .composer-tools { width: auto; } override');
  assert.ok(splitToolsMatch.index > baseToolsIdx, 'Split composer-tools override must appear after base rule');
  assert.match(splitSrc, /<WorkElapsed\b/, 'SplitPane must mount WorkElapsed above ChatComposer');

  const baseProps = {
    chatId: 'chat-test',
    chatTitle: 'Worker-Alpha',
    subscribeDraft: () => () => {},
    getDraft: () => '',
    files: [],
    uploading: false,
    sending: false,
    sendMode: 'immediate',
    sendAllowed: true,
    limits: {attachmentMiB: 100},
    entities: [{project: 'p1', entity: 'E1'}],
    projects: [{id: 'p1', name: 'P1'}],
    onEditDraft: () => {},
    onEditFiles: () => {},
    onRemoveFile: () => {},
    onUpload: () => {},
    onRecipientChange: () => {},
    onSendModeChange: () => {},
    onContinuationModeChange: () => {},
    onSend: () => {},
  };

  // Compact (SplitPane): only "+" file button, no single-step button (verified in default en and explicit ru)
  const compactHtml = renderToStaticMarkup(React.createElement(ChatComposer, {...baseProps, compact: true}));
  assert.match(compactHtml, /class="split-attach-btn"[^>]*aria-label="Attach file"/);
  assert.doesNotMatch(compactHtml, new RegExp(`${escapeRe(ruCore['composer.singleStepChip'])}|1 step only|split-step-btn`));

  const compactHtmlRu = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      {initial: {choice: 'ru', locale: 'ru', catalog: ruCore, pseudo: false, loadWarning: null}},
      React.createElement(ChatComposer, {...baseProps, compact: true}),
    ),
  );
  assert.match(compactHtmlRu, new RegExp(`class="split-attach-btn"[^>]*aria-label="${escapeRe(ruCore['composer.attachAria'])}"`));

  // P1-1: Running Claude/Gemini immediate mode explicitly warns about interrupting the active turn
  const interruptHtmlEn = renderToStaticMarkup(
    React.createElement(ChatComposer, {...baseProps, compact: false, interruptsActiveTurn: true}),
  );
  assert.match(interruptHtmlEn, /data-interrupts="true"[^>]*><span>Interrupt<\/span>/);
  assert.match(interruptHtmlEn, /class="send"[^>]*aria-label="Interrupt and send"/);
  assert.match(interruptHtmlEn, /class="send"[^>]*title="Interrupt and send \(Alt\+↓\)"/);

  const interruptHtmlRu = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      {initial: {choice: 'ru', locale: 'ru', catalog: ruCore, pseudo: false, loadWarning: null}},
      React.createElement(ChatComposer, {...baseProps, compact: true, interruptsActiveTurn: true}),
    ),
  );
  assert.match(interruptHtmlRu, new RegExp(`data-interrupts="true"[^>]*><span>${escapeRe(ruCore['delivery.interruptShort'])}<\\/span>`));
  assert.match(interruptHtmlRu, new RegExp(`class="send"[^>]*aria-label="${escapeRe(ruCore['delivery.interruptSend'])}"`));

  // Running Codex immediate mode distinguishes current-turn steering cleanly from interrupt
  const steerHtmlEn = renderToStaticMarkup(
    React.createElement(ChatComposer, {...baseProps, compact: false, steersActiveTurn: true}),
  );
  assert.match(steerHtmlEn, /class="send"[^>]*aria-label="Send: Send into current turn"/);

  // Primary: desktop direct "+" attach button + mobile-only menu with 2 options (images & files), no camera/paste/extra items
  const primaryHtml = renderToStaticMarkup(React.createElement(ChatComposer, {...baseProps, compact: false}));
  assert.match(primaryHtml, /class="composer-desktop-attach"[^>]*aria-label="Attach file"/);
  assert.match(primaryHtml, /File up to 100 MiB/);
  assert.match(primaryHtml, /data-attachment-action="images"/);
  assert.match(primaryHtml, /data-attachment-action="files"/);
  assert.doesNotMatch(primaryHtml, /data-attachment-action="camera"|data-attachment-action="paste"/);
  assert.doesNotMatch(primaryHtml, /mobile-delivery-setting|1 step only|split-step-btn/);

  const primaryHtmlRu = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      {initial: {choice: 'ru', locale: 'ru', catalog: ruCore, pseudo: false, loadWarning: null}},
      React.createElement(ChatComposer, {...baseProps, compact: false, files: [{id: 'f1', name: 'note.txt'}]}),
    ),
  );
  assert.match(primaryHtmlRu, new RegExp(`class="composer-desktop-attach"[^>]*aria-label="${escapeRe(ruCore['composer.attachAria'])}"`));
  assert.match(primaryHtmlRu, new RegExp(escapeRe(ruCore['composer.attachLimitNote'].replace('{mib}', '100'))));
  assert.match(primaryHtmlRu, /class="send"(?![^>]*aria-disabled="true")/);
  assert.match(css, /\.conversation-column \.composer-tools \.composer-options\s*\{\s*display:\s*none;/);
  assert.match(css, /\.workspace \.conversation-column \.composer-entry \.composer-tools \.composer-desktop-attach\s*\{\s*display:\s*none;/);
  assert.match(css, /\.workspace \.conversation-column \.composer-entry \.composer-tools \.composer-options\s*\{\s*display:\s*inline-flex;/);

  // WorkElapsed renders active running indicator cleanly
  const elapsedHtml = renderToStaticMarkup(
    React.createElement(WorkElapsed, {
      chat: {id: 'chat-split', status: 'running', engine: 'codex'},
      phase: 'ready',
      execution: {conversationId: 'chat-split', phase: 'running', turnId: 't1', startedAt: new Date(Date.now() - 5000).toISOString()},
      serverNow: new Date().toISOString(),
      onProgress: () => {},
    }),
  );
  assert.match(elapsedHtml, /class="work-elapsed"/);
  assert.match(elapsedHtml, /Working/);
});

test('ChatComposer blocking bar explains empty-input prerequisite when resume override is allowed', () => {
  const baseProps = {
    chatId: 'chat-blocking',
    chatTitle: 'Worker-Codex',
    subscribeDraft: () => () => {},
    getDraft: () => '',
    files: [],
    uploading: false,
    sending: false,
    sendMode: 'immediate',
    sendAllowed: false,
    limits: {attachmentMiB: 100},
    entities: [{project: 'p1', entity: 'Worker-Codex'}],
    projects: [{id: 'p1', name: 'DemoProject'}],
    onEditDraft: () => {},
    onEditFiles: () => {},
    onRemoveFile: () => {},
    onUpload: () => {},
    onRecipientChange: () => {},
    onSendModeChange: () => {},
    onContinuationModeChange: () => {},
    onSend: () => {},
    onResumeBlockingWork: () => {},
    onCancelBlockingWork: () => {},
    onCancelAndSendBlockingWork: () => {},
  };

  const makeBlocking = (overrides: Record<string, unknown>) =>
    ({
      id: 'w-uncertain',
      status: 'uncertain' as const,
      fromEntity: 'Worker-Dev',
      fromConversationId: 'chat-parent',
      parentWorkId: 'w-parent',
      parentStatus: 'waiting_children',
      parentOwned: false,
      reason: 'Turn interrupted',
      updatedAt: 1797349369947,
      key: 'audit-r2',
      root: 'w-parent',
      reportStatus: '',
      reportMessageId: '',
      nextStep: '',
      overrideActions: {canResume: true, canCancel: true, canCancelAndSend: true},
      ...overrides,
    }) as any;

  const uncertainEmpty = renderToStaticMarkup(
    React.createElement(ChatComposer, {
      ...baseProps,
      blockingIncomingWork: makeBlocking({id: 'w-uncertain', status: 'uncertain'}),
    }),
  );
  assert.match(uncertainEmpty, /data-testid="blocking-resume-input-hint"/);
  assert.match(uncertainEmpty, /Write a follow-up instruction below to enable resuming the assignment/);
  assert.match(uncertainEmpty, /placeholder="Enter an instruction to resume this assignment…"/);
  assert.match(uncertainEmpty, /<button[^>]*class="primary-override"[^>]*disabled=""[^>]*>After check: resume assignment<\/button>/);

  const uncertainEmptyRu = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      {initial: {choice: 'ru', locale: 'ru', catalog: ruCore, pseudo: false, loadWarning: null}},
      React.createElement(ChatComposer, {
        ...baseProps,
        blockingIncomingWork: makeBlocking({id: 'w-uncertain', status: 'uncertain'}),
      }),
    ),
  );
  assert.match(uncertainEmptyRu, new RegExp(escapeRe(ruCore['composer.blockingEmptyHint'])));
  assert.match(uncertainEmptyRu, new RegExp(`placeholder="${escapeRe(ruCore['composer.placeholderResume'])}"`));
  assert.match(uncertainEmptyRu, new RegExp(`<button[^>]*class="primary-override"[^>]*disabled=""[^>]*>${escapeRe(ruCore['composer.blockingResume'])}<\\/button>`));

  const uncertainFilled = renderToStaticMarkup(
    React.createElement(ChatComposer, {
      ...baseProps,
      getDraft: () => 'Continue the audit in neutral phrasing',
      blockingIncomingWork: makeBlocking({id: 'w-uncertain', status: 'uncertain'}),
    }),
  );
  assert.doesNotMatch(uncertainFilled, /data-testid="blocking-resume-input-hint"/);
  assert.match(uncertainFilled, /<button[^>]*class="primary-override"(?![^>]*disabled)[^>]*>After check: resume assignment<\/button>/);

  const waitingEmpty = renderToStaticMarkup(
    React.createElement(ChatComposer, {
      ...baseProps,
      blockingIncomingWork: makeBlocking({id: 'w-waiting', status: 'waiting_owner'}),
    }),
  );
  assert.match(waitingEmpty, /data-testid="blocking-resume-input-hint"/);
  assert.match(waitingEmpty, /Type your reply below and press Enter/);
  const filled = (extra: object) => renderToStaticMarkup(React.createElement(ChatComposer, {
    ...baseProps, getDraft: () => 'Approved', hasCurrentSession: true, onOpenParentChat: () => {},
    blockingIncomingWork: makeBlocking({status: 'waiting_owner', parentOwned: true}), ...extra,
  }));
  for (const compact of [false, true]) {
    const html = filled({compact});
    assert.match(html, /class="send"(?![^>]*aria-disabled="true")[^>]*aria-label="Reply &amp; resume assignment"/);
    assert.match(html, /Open Worker-Dev/);
    assert.match(html, /Cancel assignment and send/);
    assert.doesNotMatch(html, /Move draft|After check/);
    for (const props of [
      {currentExternalRun: true},
      {blockingIncomingWork: makeBlocking({status: 'uncertain'})},
      {blockingIncomingWork: makeBlocking({status: 'waiting_owner', overrideActions: {canResume:false}})},
    ]) assert.match(filled({compact, ...props}), /class="send"[^>]*aria-disabled="true"/);
  }
  assert.doesNotMatch(filled({recipient: 'other'}), /Reply &amp; resume assignment/);

  const deniedEmpty = renderToStaticMarkup(
    React.createElement(ChatComposer, {
      ...baseProps,
      blockingIncomingWork: makeBlocking({
        id: 'w-denied',
        status: 'uncertain',
        overrideActions: {
          canResume: false,
          canCancel: true,
          canCancelAndSend: false,
          resumeReason: 'Lane is busy with an external process.',
        },
      }),
    }),
  );
  assert.match(deniedEmpty, /data-testid="blocking-override-reason"/);
  assert.match(deniedEmpty, /Lane is busy with an external process\./);
  assert.doesNotMatch(deniedEmpty, /data-testid="blocking-resume-input-hint"/);
});
