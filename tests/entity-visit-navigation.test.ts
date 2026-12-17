import test from 'node:test';
import assert from 'node:assert/strict';
import {entityView, entityVisitTarget} from '../ui/workbench.tsx';

test('switching model in an active web chat keeps entityView.current=true and opens chat even without currentSession', () => {
  const spec = {
    id: 'entity-advisor',
    project: 'proj-orch',
    entity: 'Advisor',
    defaultEngine: 'gemini',
    lastEngine: 'gemini',
    engines: {
      gemini: {
        sessionId: '09b136f3-4f79-4018-8986-0ec112dabea9',
        profile: '.gemini',
        model: 'gemini-4-carbon',
      },
    },
  };
  const chat = {
    id: 'chat-advisor',
    project: 'proj-orch',
    entity: 'Advisor',
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon', // switched via 1-click popover
    nativeId: '09b136f3-4f79-4018-8986-0ec112dabea9',
    status: 'completed',
    updatedAt: '2026-11-19T17:00:00Z',
  };

  // Before chat list finishes loading -> pending (must not open archive)
  assert.deepEqual(entityVisitTarget(spec, [], false), {kind: 'pending'});

  // Even if currentSession is absent (e.g., epoch mismatch right after manager restart),
  // switching model inside the same native session must still open the live web chat.
  const view = entityView(spec, [chat], []);
  assert.equal(view.current, true);
  assert.equal(view.chat?.id, 'chat-advisor');
  assert.deepEqual(entityVisitTarget(spec, [chat], true), {kind: 'chat', id: 'chat-advisor'});
});
