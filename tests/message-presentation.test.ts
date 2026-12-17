import test from 'node:test';
import assert from 'node:assert/strict';
import {messagePresentation} from '../ui/message-author.ts';

test('G90-3: messagePresentation matches explicit project/entity aliases and rejects another project with the same entity leaf', () => {
  const projectId = '11111111-1111-4111-8111-111111111111';
  const sameProjectIdMsg = {
    role: 'system',
    sender: `${projectId}/History`,
    recipient: `${projectId}/Advisor`,
    text: 'Hello from history',
  };
  const sameProjectNameMsg = {
    role: 'system',
    sender: 'Cohavero/History',
    recipient: 'Cohavero/Advisor',
    text: 'Hello by project name',
  };
  const foreignProjectMsg = {
    role: 'system',
    sender: 'OtherProject/History',
    recipient: 'OtherProject/Advisor',
    text: 'Foreign project with the same entity name',
  };
  const shortRecipientMsg = {
    role: 'system',
    sender: 'History',
    recipient: 'Advisor',
    text: 'Short local address',
  };

  const aliases = [`${projectId}/Advisor`, 'Cohavero/Advisor'];
  assert.deepEqual(messagePresentation(sameProjectIdMsg, 'Advisor', 'Advisor', aliases), {author: 'History', kind: 'peer'});
  assert.deepEqual(messagePresentation(sameProjectNameMsg, 'Advisor', 'Advisor', aliases), {author: 'Cohavero/History', kind: 'peer'});
  assert.deepEqual(
    messagePresentation(foreignProjectMsg, 'Advisor', 'Advisor', aliases),
    {author: 'System', kind: 'system'},
    'Foreign project with same leaf name must NOT be classified as peer!',
  );
  assert.deepEqual(messagePresentation(shortRecipientMsg, 'Advisor', 'Advisor', aliases), {author: 'History', kind: 'peer'});
});

test('G91-P2-4, P2-5 & SEQ108: messagePresentation keeps system kind with service clarification and never labels service messages as owner', () => {
  const projectId = '11111111-1111-4111-8111-111111111111';
  const aliases = [`${projectId}/Advisor`, 'Cohavero/Advisor'];
  assert.deepEqual(
    messagePresentation(
      {role: 'system', sender: 'AgentWorkspace · continuation', text: 'Long service summary...'},
      'Advisor',
      'Advisor',
      aliases,
    ),
    {author: 'System · continuation', kind: 'system'},
  );
  assert.deepEqual(
    messagePresentation(
      {role: 'system', sender: 'AgentWorkspace · handover', selfContinue: {kind: 'handover_resume'}, text: 'Shift handover'},
      'Advisor',
      'Advisor',
      aliases,
    ),
    {author: 'System · handover', kind: 'system'},
  );
  assert.deepEqual(
    messagePresentation(
      {role: 'user', sender: 'AgentWorkspace · handover', selfContinue: {kind: 'handover_resume'}, text: 'Legacy role=user handover'},
      'Advisor',
      'Advisor',
      aliases,
    ),
    {author: 'System · handover', kind: 'system'},
    'Legacy role=user service handover must never render as owner ("You")',
  );
  assert.deepEqual(
    messagePresentation(
      {role: 'system', sender: 'AgentWorkspace · task', taskDispatch: {version: 1}, text: 'Auto step'},
      'Advisor',
      'Advisor',
      aliases,
    ),
    {author: 'System · task', kind: 'system'},
  );
  assert.deepEqual(
    messagePresentation(
      {role: 'user', sender: 'AgentWorkspace · task', taskDispatch: {version: 1}, text: 'Legacy role=user taskDispatch'},
      'Advisor',
      'Advisor',
      aliases,
    ),
    {author: 'System · task', kind: 'system'},
  );
  assert.deepEqual(
    messagePresentation(
      {role: 'system', sender: 'AgentWorkspace · update', text: 'After update'},
      'Advisor',
      'Advisor',
      aliases,
    ),
    {author: 'System · update', kind: 'system'},
  );
  assert.deepEqual(
    messagePresentation(
      {role: 'system', sender: 'AgentWorkspace · continuation', recipient: 'Cohavero/Advisor', text: 'Service notice with recipient'},
      'Advisor',
      'Advisor',
      aliases,
    ),
    {author: 'System · continuation', kind: 'system'},
    'AgentWorkspace service messages stay system even when a legacy recipient is populated',
  );
  assert.deepEqual(
    messagePresentation({role: 'system', text: 'Regular system notification'}, 'Advisor', 'Advisor', aliases),
    {author: 'System', kind: 'system'},
  );
  assert.deepEqual(
    messagePresentation({role: 'user', text: 'Direct owner message'}, 'Advisor', 'Advisor', aliases),
    {author: 'You', kind: 'user'},
  );

  const envelope = (from: string, to: string) =>
    `[Cohavero mail 11111111-1111-1111-1111-111111111111]\nFrom: ${from}; to: ${to}; type: task;\nBody`;
  assert.deepEqual(
    messagePresentation({role: 'user', text: envelope(`${projectId}/History`, `${projectId}/Advisor`)}, 'Advisor', 'Advisor', aliases),
    {author: 'History', kind: 'peer'},
  );
  assert.deepEqual(
    messagePresentation({role: 'user', text: envelope('Cohavero/History', 'Cohavero/Advisor')}, 'Advisor', 'Advisor', aliases),
    {author: 'Cohavero/History', kind: 'peer'},
  );
  assert.deepEqual(
    messagePresentation({role: 'user', text: envelope('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/History', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/Advisor')}, 'Advisor', 'Advisor', aliases),
    {author: 'You', kind: 'user'},
  );
  assert.deepEqual(
    messagePresentation({role: 'system', text: envelope('OtherProj/History', 'OtherProj/Advisor')}, 'Advisor', 'Advisor', aliases),
    {author: 'System', kind: 'system'},
  );
});
