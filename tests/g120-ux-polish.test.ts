import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isOpaqueGeminiNativeNotice,
  shouldHideNativeHistorySection,
} from '../ui/chat-history.tsx';

const geminiOpaquePage = {
  messages: [],
  hasMore: false,
  unavailable: 'A snapshot of this native session has not been imported into unified history yet.',
  detail: 'The native source is not included in the current snapshot; missing data is not treated as an empty conversation.',
  source: {state: 'unknown', reason: 'source_not_registered'},
  coverage: 'unknown',
  nativeFormat: 'sqlite',
  reason: 'opaque_native_replay_not_projected',
  warning:
    'Native Gemini history is stored as SQLite. Managed turn messages are available in chat; anonymous replay does not restore turn bindings.',
};

test('G120-2: regular Gemini web chat hides boilerplate SQLite native-history notice while preserving real errors, warnings, messages, and archives', () => {
  assert.equal(isOpaqueGeminiNativeNotice({engine: 'gemini'}, geminiOpaquePage), true);

  // 1. Brand-new/regular Gemini web chat with opaque SQLite notice -> hidden
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-gem-1',
      terminal: false,
      engine: 'gemini',
      loading: false,
      error: '',
      warning: geminiOpaquePage.warning,
      readAction: null,
      messagesLength: 0,
      hasMore: false,
      data: geminiOpaquePage,
    }),
    true,
  );

  // 2. Initial loading on regular Gemini web chat (0 messages, no error/ingestWarning) -> hidden (no layout flash)
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-gem-1',
      terminal: false,
      engine: 'gemini',
      loading: true,
      error: '',
      warning: '',
      readAction: null,
      messagesLength: 0,
      hasMore: false,
      data: {messages: []},
    }),
    true,
  );

  // 3. Real HTTP/network error on Gemini web chat -> SHOWN
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-gem-1',
      terminal: false,
      engine: 'gemini',
      loading: false,
      error: 'History read error',
      warning: geminiOpaquePage.warning,
      readAction: null,
      messagesLength: 0,
      hasMore: false,
      data: geminiOpaquePage,
    }),
    false,
  );

  // 4. Real nativeIngest warning on Gemini web chat -> SHOWN
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-gem-1',
      terminal: false,
      engine: 'gemini',
      loading: false,
      error: '',
      warning: 'Large record skipped during read',
      ingestWarning: 'Large record skipped during read',
      readAction: null,
      messagesLength: 0,
      hasMore: false,
      data: geminiOpaquePage,
    }),
    false,
  );

  // 5a. Non-opaque warning on Gemini web chat -> SHOWN
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-gem-1',
      terminal: false,
      engine: 'gemini',
      loading: false,
      error: '',
      warning: 'Part of the snapshot is corrupted',
      readAction: null,
      messagesLength: 0,
      hasMore: false,
      data: {messages: [], warning: 'Part of the snapshot is corrupted'},
    }),
    false,
  );

  // 5b. G120-r2 P2#1: Same opaque Gemini response with custom top-level warning text -> SHOWN
  const customOpaqueWarning =
    'An incomplete record remained at the snapshot boundary. It was not accepted; complete history prior to that boundary is not yet confirmed.';
  const opaqueWithCustomWarning = {...geminiOpaquePage, warning: customOpaqueWarning};
  assert.equal(isOpaqueGeminiNativeNotice({engine: 'gemini'}, opaqueWithCustomWarning), false);
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-gem-1',
      terminal: false,
      engine: 'gemini',
      loading: false,
      error: '',
      warning: customOpaqueWarning,
      readAction: null,
      messagesLength: 0,
      hasMore: false,
      data: opaqueWithCustomWarning,
    }),
    false,
  );

  // 5c. G120-r2 P2#1: Same opaque Gemini response with standard warning, but registered source has diagnostic reason (source_truncated) -> SHOWN
  const opaqueWithSourceTruncated = {
    ...geminiOpaquePage,
    source: {
      sourceId: 'src-gem-1',
      state: 'unknown',
      reason: 'source_truncated',
      coverage: {prefixBytes: 17, observedBytes: 350, hasGaps: true, complete: false},
    },
  };
  assert.equal(isOpaqueGeminiNativeNotice({engine: 'gemini'}, opaqueWithSourceTruncated), false);
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-gem-1',
      terminal: false,
      engine: 'gemini',
      loading: false,
      error: '',
      warning: opaqueWithSourceTruncated.warning,
      readAction: null,
      messagesLength: 0,
      hasMore: false,
      data: opaqueWithSourceTruncated,
    }),
    false,
  );

  // 5d. Same diagnostic registered source even with empty top-level warning -> SHOWN
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-gem-1',
      terminal: false,
      engine: 'gemini',
      loading: false,
      error: '',
      warning: '',
      readAction: null,
      messagesLength: 0,
      hasMore: false,
      data: {...opaqueWithSourceTruncated, warning: ''},
    }),
    false,
  );

  // 5e. Same opaque response with non-boilerplate unavailable text -> SHOWN
  const opaqueWithCustomUnavailable = {
    ...geminiOpaquePage,
    unavailable: 'The native source resides on another host.',
  };
  assert.equal(isOpaqueGeminiNativeNotice({engine: 'gemini'}, opaqueWithCustomUnavailable), false);
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-gem-1',
      terminal: false,
      engine: 'gemini',
      loading: false,
      error: '',
      warning: opaqueWithCustomUnavailable.warning,
      readAction: null,
      messagesLength: 0,
      hasMore: false,
      data: opaqueWithCustomUnavailable,
    }),
    false,
  );

  // 5f. G120-r3 P2#1: Re-fetch (loading: true) on the same Gemini session MUST keep already-shown diagnostics visible (1 -> 1 -> 1), while boilerplate opaque re-fetch stays hidden
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-gem-1',
      terminal: false,
      engine: 'gemini',
      loading: true,
      error: '',
      warning: geminiOpaquePage.warning,
      readAction: null,
      messagesLength: 0,
      hasMore: false,
      data: geminiOpaquePage,
    }),
    true,
  );
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-gem-1',
      terminal: false,
      engine: 'gemini',
      loading: true,
      error: '',
      warning: customOpaqueWarning,
      readAction: null,
      messagesLength: 0,
      hasMore: false,
      data: opaqueWithCustomWarning,
    }),
    false,
  );
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-gem-1',
      terminal: false,
      engine: 'gemini',
      loading: true,
      error: '',
      warning: opaqueWithSourceTruncated.warning,
      readAction: null,
      messagesLength: 0,
      hasMore: false,
      data: opaqueWithSourceTruncated,
    }),
    false,
  );
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-gem-1',
      terminal: false,
      engine: 'gemini',
      loading: true,
      error: '',
      warning: '',
      readAction: null,
      messagesLength: 0,
      hasMore: false,
      data: {...opaqueWithSourceTruncated, warning: ''},
    }),
    false,
  );
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-gem-1',
      terminal: false,
      engine: 'gemini',
      loading: true,
      error: '',
      warning: opaqueWithCustomUnavailable.warning,
      readAction: null,
      messagesLength: 0,
      hasMore: false,
      data: opaqueWithCustomUnavailable,
    }),
    false,
  );

  // 6. Imported messages or hasMore on Gemini web chat -> SHOWN
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-gem-1',
      terminal: false,
      engine: 'gemini',
      loading: false,
      error: '',
      warning: geminiOpaquePage.warning,
      readAction: null,
      messagesLength: 1,
      hasMore: false,
      data: {...geminiOpaquePage, messages: [{id: 'm1', role: 'user', text: 'hi'}]},
    }),
    false,
  );

  // 7. Large record readAction or indexing state -> SHOWN
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-gem-1',
      terminal: false,
      engine: 'gemini',
      loading: false,
      error: '',
      warning: geminiOpaquePage.warning,
      readAction: {method: 'POST', path: '/api/history/v1/native-refresh'},
      messagesLength: 0,
      hasMore: false,
      data: geminiOpaquePage,
    }),
    false,
  );
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-gem-1',
      terminal: false,
      engine: 'gemini',
      loading: false,
      error: '',
      warning: geminiOpaquePage.warning,
      readAction: null,
      indexingState: 'indexing',
      messagesLength: 0,
      hasMore: false,
      data: geminiOpaquePage,
    }),
    false,
  );

  // 8. Terminal/archive view (terminal: true) -> SHOWN (unchanged)
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-gem-1',
      terminal: true,
      engine: 'gemini',
      loading: false,
      error: '',
      warning: geminiOpaquePage.warning,
      readAction: null,
      messagesLength: 0,
      hasMore: false,
      data: geminiOpaquePage,
    }),
    false,
  );

  // 9. Codex chat with real warning -> SHOWN; Codex empty without warning -> HIDDEN
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-codex-1',
      terminal: false,
      engine: 'codex',
      loading: false,
      error: '',
      warning: 'Part of the history was truncated',
      readAction: null,
      messagesLength: 0,
      hasMore: false,
      data: {messages: [], warning: 'Part of the history was truncated'},
    }),
    false,
  );
  assert.equal(
    shouldHideNativeHistorySection({
      remote: false,
      nativeId: 'nat-codex-1',
      terminal: false,
      engine: 'codex',
      loading: false,
      error: '',
      warning: '',
      readAction: null,
      messagesLength: 0,
      hasMore: false,
      data: {messages: []},
    }),
    true,
  );
});
