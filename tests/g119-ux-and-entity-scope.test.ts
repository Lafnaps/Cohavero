import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createEntity} from '../src/entity-create.ts';
import {classifyLaneStop, validLaneEligibility} from '../src/lane-availability.ts';
import {projectLaneView} from '../src/lane-view.ts';
import {currentResumeFeedback, resumeFailureFeedback} from '../ui/activity-state.ts';
import {validActivity} from '../ui/attention-state.ts';
import {
  buildEntityTree,
  filterEntityTree,
  formatEntityValueLabel,
} from '../ui/entity-tree-picker.tsx';

test('G119-1: EntityTreePicker groups projects, collapses multi-lane by default, and auto-expands on search', () => {
  const projects = [
    {id: 'uuid-cohavero', name: 'Cohavero'},
    {id: 'uuid-net', name: 'Network'},
    {id: 'uuid-android', name: 'Android'},
  ];
  const entities = [
    {project: 'uuid-cohavero', entity: 'Advisor', title: 'Advisor'},
    {project: 'uuid-cohavero', entity: 'Dev', title: 'Dev'},
    {project: 'uuid-net', entity: 'Dev', title: 'Dev'},
    {project: 'uuid-net', entity: 'Router', title: 'Router'},
    {project: 'uuid-android', entity: 'Android', title: 'Android'},
  ];

  const groups = buildEntityTree(projects, entities);
  assert.deepEqual(
    groups.map((g) => ({name: g.projectLabel, single: g.single, count: g.items.length})),
    [
      {name: 'Android', single: true, count: 1},
      {name: 'Cohavero', single: false, count: 2},
      {name: 'Network', single: false, count: 2},
    ],
  );

  const unfiltered = filterEntityTree(groups, '');
  assert.equal(unfiltered.autoExpand, false);
  assert.equal(unfiltered.groups.length, 3);

  const byEntity = filterEntityTree(groups, 'router');
  assert.equal(byEntity.autoExpand, true);
  assert.equal(byEntity.groups.length, 1);
  assert.equal(byEntity.groups[0].projectLabel, 'Network');
  assert.deepEqual(
    byEntity.groups[0].items.map((i) => i.entity),
    ['Router'],
  );

  const byDupEntity = filterEntityTree(groups, 'dev');
  assert.equal(byDupEntity.autoExpand, true);
  assert.deepEqual(
    byDupEntity.groups.map((g) => g.projectLabel),
    ['Cohavero', 'Network'],
  );

  assert.equal(formatEntityValueLabel(groups, '', 'Personal chat'), 'Personal chat');
  assert.equal(formatEntityValueLabel(groups, 'uuid-android/Android', 'Personal chat'), 'Android');
  assert.equal(formatEntityValueLabel(groups, 'uuid-net/Dev', 'Personal chat'), 'Network · Dev');
});

test('G119-2: createEntity allows identical entity names across different projects while still rejecting duplicates in the same project', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g119-dup-'));
  try {
    const cfg: any = Object.fromEntries(
      ['runtime', 'work', 'cache', 'projects', 'userRoot'].map((k) => [k, path.join(root, k)]),
    );
    cfg.kit = path.join(root, 'missing-legacy-kit');
    for (const dir of Object.values(cfg) as string[]) {
      if (dir !== cfg.kit) fs.mkdirSync(dir, {recursive: true});
    }
    const alphaId = randomUUID();
    const betaId = randomUUID();
    for (const [name, id] of [
      ['Alpha', alphaId],
      ['Beta', betaId],
    ] as const) {
      const pRoot = path.join(cfg.projects, name);
      fs.mkdirSync(path.join(pRoot, '.cohavero'), {recursive: true});
      fs.mkdirSync(path.join(pRoot, 'Entities'), {recursive: true});
      fs.writeFileSync(
        path.join(pRoot, '.cohavero', 'project.json'),
        JSON.stringify({schemaVersion: 1, projectId: id, name, description: name, revision: 1}),
      );
      fs.writeFileSync(path.join(pRoot, 'Handoff.md'), `# ${name}\n`, 'utf8');
      fs.writeFileSync(path.join(pRoot, 'Inbox.md'), `# Inbox ${name}\n`, 'utf8');
    }
    fs.writeFileSync(
      path.join(cfg.projects, 'PROJECT-MAP.md'),
      [
        '| [[Projects/Alpha/Handoff\\|Alpha]] | active | Alpha |',
        '| [[Projects/Beta/Handoff\\|Beta]] | active | Beta |',
      ].join('\n') + '\n',
      'utf8',
    );

    const first = createEntity(cfg, {
      id: randomUUID(),
      project: alphaId,
      entity: 'Dev',
      title: 'Alpha Developer',
      purpose: 'Alpha dev lane',
      engine: 'codex',
    });
    const second = createEntity(cfg, {
      id: randomUUID(),
      project: betaId,
      entity: 'Dev',
      title: 'Beta Developer',
      purpose: 'Beta dev lane',
      engine: 'gemini',
    });

    assert.ok(first.entity);
    assert.ok(second.entity);
    assert.equal(first.entity.project, alphaId);
    assert.equal(second.entity.project, betaId);
    assert.equal(first.entity.entity, 'Dev');
    assert.equal(second.entity.entity, 'Dev');
    assert.notEqual(first.entity.id, second.entity.id);
    assert.notEqual(first.entity.cwd, second.entity.cwd);
    assert.equal(fs.existsSync(first.entity.charter), true);
    assert.equal(fs.existsSync(second.entity.charter), true);

    assert.throws(
      () =>
        createEntity(cfg, {
          id: randomUUID(),
          project: alphaId,
          entity: 'dev',
          title: 'Dup',
          purpose: 'Dup in same project',
          engine: 'codex',
        }),
      (err: any) => err?.status === 409,
    );
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('G119-4: OWNER_PROJECT_STOP / OWNER_LANE_STOP keep v2 contract validation and reject forged strings/prototype keys', () => {
  const projStop = classifyLaneStop(
    {laneId: 'c1', projectId: 'p1', project: {version: 1, scope: 'project', targetId: 'p1', revision: 1, previousRevision: 0, stopped: true, operationId: 'op-proj-1', action: 'stop', at: '2026-11-25T10:00:00.000Z', source: 'owner_http'}, laneControl: 'open'},
    {status: 'idle'},
  );
  assert.ok(projStop);
  assert.equal(projStop.code, 'OWNER_PROJECT_STOP');
  assert.equal(validLaneEligibility(projStop), true);

  const g119Payload = projStop;
  assert.equal(
    validLaneEligibility({...g119Payload, title: 'Forged override'}),
    false,
  );
  // P2 #5 negative controls: malformed non-string reason or prototype property code must return false/null (never throw TypeError)
  for (const badEligibility of [
    {...g119Payload, reason: 123 as any},
    {...g119Payload, reason: null as any},
    {...g119Payload, reason: {} as any},
    {...g119Payload, code: 'toString' as any},
    {...g119Payload, code: 'constructor' as any},
    {...g119Payload, code: '__proto__' as any},
  ]) {
    assert.doesNotThrow(() => {
      assert.equal(validLaneEligibility(badEligibility), false);
      assert.equal(
        validActivity(
          {id: 'c1', nativeId: 'n1', engine: 'gemini', profile: '.gemini', executionHostId: null, updatedAt: '2026-11-25T10:00:00.000Z'},
          {
            version: 1,
            conversationId: 'c1',
            nativeSessionId: 'n1',
            engine: 'gemini',
            profile: '.gemini',
            executionHostId: null,
            revision: '2026-11-25T10:00:00.000Z',
            conversationUpdatedAt: '2026-11-25T10:00:00.000Z',
            status: 'completed',
            autoContinue: true,
            execution: {state: 'none', inputId: null, turnId: null},
            queue: [],
            openTasks: [],
            incomingQueue: {workIds: [], recipientConversationId: null, blockedBy: null},
            incomingEligibility: badEligibility,
          },
        ),
        null,
      );
    });
  }

  const feedback = {
    title: 'Pause lifted; launch is still blocked',
    error: projStop.reason,
    eligibility: projStop,
    review: true,
    controlAccepted: true,
    nativeSessionId: 'n1',
  };
  assert.equal(currentResumeFeedback({id: 'c1', nativeId: 'n1', status: 'running'}, feedback), undefined);

  const readyEligibility = {
    version: 2 as const,
    allowed: true,
    code: 'READY' as const,
    scope: 'lane' as const,
    title: 'Lane available',
    reason: 'No turn is running. The account, host and session ownership are checked before dispatch.',
    detail: null,
    detailKey: null,
    detailParams: null,
    action: {kind: 'none' as const, label: ''},
    stopRevision: projStop.stopRevision,
  };
  const completedReadyChat = {
    id: 'c1',
    nativeId: 'n1',
    engine: 'gemini',
    profile: '.gemini',
    executionHostId: null,
    status: 'completed',
    autoContinue: true,
    updatedAt: '2026-11-25T10:00:00.000Z',
    activity: {
      version: 1,
      conversationId: 'c1',
      nativeSessionId: 'n1',
      engine: 'gemini',
      profile: '.gemini',
      executionHostId: null,
      revision: '2026-11-25T10:00:00.000Z',
      conversationUpdatedAt: '2026-11-25T10:00:00.000Z',
      status: 'completed',
      autoContinue: true,
      execution: {state: 'none', inputId: null, turnId: null},
      queue: [],
      openTasks: [],
      incomingQueue: {workIds: [], recipientConversationId: null, blockedBy: null},
      incomingEligibility: readyEligibility,
    },
  };
  assert.equal(currentResumeFeedback(completedReadyChat, feedback), undefined);

  // P2 #6: fresh 409 RESULT_UNKNOWN or OWNER_PROJECT_STOP must survive stale READY snapshot
  for (const code of ['RESULT_UNKNOWN', 'OWNER_PROJECT_STOP'] as const) {
    const rejectedElig = {
      version: 2 as const,
      allowed: false,
      code,
      scope: code === 'RESULT_UNKNOWN' ? ('task' as const) : ('project' as const),
      title: code === 'RESULT_UNKNOWN' ? 'Result unconfirmed' : 'Project paused by you',
      reason:
        code === 'RESULT_UNKNOWN'
          ? 'Check the saved receipt for the previous run. Do not run it again before reconciliation.'
          : 'You stopped this project. Resuming a lane does not lift the project stop.',
      detail: null,
      detailKey: null,
      detailParams: null,
      action:
        code === 'RESULT_UNKNOWN'
          ? {kind: 'inspect' as const, label: 'Check result'}
          : {kind: 'resume_project' as const, label: 'Resume project'},
      stopRevision: code === 'OWNER_PROJECT_STOP' ? '["owner-stop-v1",["lane","c1","baseline",0],["project","p1",1,true,"op-stop"]]' : readyEligibility.stopRevision,
    };
    const rejectedFeedback = resumeFailureFeedback(
      Object.assign(new Error(rejectedElig.reason), {resumeRejected: true, eligibility: rejectedElig}) as any,
      completedReadyChat,
    );
    assert.equal(rejectedFeedback.review, true);
    assert.equal(rejectedFeedback.controlAccepted, undefined);
    // Stale READY (same rev-1) must NOT wipe the fresh 409 rejection!
    const kept = currentResumeFeedback(completedReadyChat, rejectedFeedback);
    assert.ok(kept?.review, `${code} must remain visible on stale READY`);
    assert.equal(
      kept?.error,
      code === 'RESULT_UNKNOWN'
        ? 'Check the saved receipt for the previous run. Do not run it again before reconciliation.'
        : 'You stopped this project. Resuming a lane does not lift the project stop.',
    );
    // Confirmed launch (running) hides/clears it
    assert.equal(currentResumeFeedback({...completedReadyChat, status: 'running'}, rejectedFeedback), undefined);
    // Brand-new post-rejection READY with a new stopRevision clears it
    const newerReadyChat = {
      ...completedReadyChat,
      activity: {
        ...completedReadyChat.activity,
        incomingEligibility: {
          ...readyEligibility,
          stopRevision: '["owner-stop-v1",["lane","c1","baseline",0],["project","p1",2,false,"op-resume"]]',
        },
      },
    };
    assert.equal(currentResumeFeedback(newerReadyChat, rejectedFeedback), undefined);

    // P2 #6: intermediate READY (rev 2) already shown while POST was in flight MUST NOT erase fresher 409 (rev 3/4)
    const intermediateReadyChat = {
      ...completedReadyChat,
      updatedAt: '2026-11-25T10:00:02.000Z',
      activity: {
        ...completedReadyChat.activity,
        revision: '2026-11-25T10:00:02.000Z',
        conversationUpdatedAt: '2026-11-25T10:00:02.000Z',
        incomingEligibility: {
          ...readyEligibility,
          stopRevision: '["owner-stop-v1",["lane","c1","baseline",0],["project","p1",2,false,"op-resume-2"]]',
        },
      },
    };
    const fresherRejectedElig = {
      ...rejectedElig,
      stopRevision: code === 'OWNER_PROJECT_STOP'
        ? '["owner-stop-v1",["lane","c1","baseline",0],["project","p1",3,true,"op-stop-3"]]'
        : '["owner-stop-v1",["lane","c1","baseline",0],["project","p1",4,false,"op-4"]]',
    };
    const inFlightFeedback = resumeFailureFeedback(
      Object.assign(new Error(fresherRejectedElig.reason), {resumeRejected: true, eligibility: fresherRejectedElig}) as any,
      intermediateReadyChat,
      completedReadyChat,
    );
    const keptAfterIntermediate = currentResumeFeedback(intermediateReadyChat, inFlightFeedback);
    assert.ok(keptAfterIntermediate?.review, `${code} must survive intermediate READY rev 2 already displayed before 409`);
    assert.equal(
      keptAfterIntermediate?.error,
      code === 'RESULT_UNKNOWN'
        ? 'Check the saved receipt for the previous run. Do not run it again before reconciliation.'
        : 'You stopped this project. Resuming a lane does not lift the project stop.',
    );
    const postRejectionReadyRev5 = {
      ...intermediateReadyChat,
      updatedAt: '2026-11-25T10:00:05.000Z',
      activity: {
        ...intermediateReadyChat.activity,
        revision: '2026-11-25T10:00:05.000Z',
        conversationUpdatedAt: '2026-11-25T10:00:05.000Z',
        incomingEligibility: {
          ...readyEligibility,
          stopRevision: '["owner-stop-v1",["lane","c1","baseline",0],["project","p1",5,false,"op-resume-5"]]',
        },
      },
    };
    assert.equal(currentResumeFeedback(postRejectionReadyRev5, inFlightFeedback), undefined);

    // G119-r5: if the same web chat switched native session (Codex -> Gemini) while POST /resume was in flight,
    // the late Codex 409 MUST preserve Codex session identity and NEVER display inside the new Gemini session.
    const switchedGeminiChat = {
      ...completedReadyChat,
      engine: 'gemini',
      profile: '.gemini',
      nativeId: 'native-gemini-saved',
      updatedAt: '2026-11-25T10:00:06.000Z',
      activity: {
        ...completedReadyChat.activity,
        engine: 'gemini',
        profile: '.gemini',
        nativeSessionId: 'native-gemini-saved',
        revision: '2026-11-25T10:00:06.000Z',
        conversationUpdatedAt: '2026-11-25T10:00:06.000Z',
      },
    };
    const codexOriginChat = {
      ...completedReadyChat,
      engine: 'codex',
      profile: '.codex',
      nativeId: 'native-codex-1',
    };
    const lateCodexFeedback = resumeFailureFeedback(
      Object.assign(new Error(fresherRejectedElig.reason), {resumeRejected: true, eligibility: fresherRejectedElig}) as any,
      switchedGeminiChat,
      codexOriginChat,
    );
    assert.equal(lateCodexFeedback.nativeSessionId, 'native-codex-1');
    assert.equal(lateCodexFeedback.engine, 'codex');
    assert.equal(currentResumeFeedback(switchedGeminiChat, lateCodexFeedback), undefined);
  }
});

test('G119-2b: projectLaneView disambiguates duplicate awaited entity names with project prefix', () => {
  const lanes = [
    {
      workId: 'w1',
      entityId: 'e1',
      entity: 'Dev',
      project: 'uuid-alpha',
      projectName: 'Alpha',
      duplicateEntity: true,
      conversationId: 'c2',
      status: 'running' as const,
      executionStatus: 'running',
      reason: '',
    },
    {
      workId: 'w2',
      entityId: 'e2',
      entity: 'Dev',
      project: 'uuid-beta',
      projectName: 'Beta',
      duplicateEntity: true,
      conversationId: 'c3',
      status: 'running' as const,
      executionStatus: 'running',
      reason: '',
    },
  ];
  const obs: any = {
    identity: {conversationId: 'c1', engine: 'gemini', profile: '.gemini', nativeSessionId: 'n1'},
    execution: {kind: 'web_chat', phase: 'waiting_children', reason: ''},
    policy: {
      control: {state: 'open', title: '', reason: ''},
      blockers: [],
      task: {activeTaskId: 't1', items: []},
    },
    attention: {
      waitKind: 'children',
      reason: '',
      waitingFor: {
        taskId: 't1',
        summary: {completedCount: 0, activeCount: 2, totalCount: 2, unknownCount: 0},
        lanes,
      },
    },
  };
  const view = projectLaneView(
    obs,
    {
      id: 'c1',
      status: 'waiting_children',
      autoContinue: true,
      activeTaskId: 't1',
    } as any,
    {
      waitingOn: {taskId: 't1', completed: 0, active: 2, total: 2, unknown: 0, lanes},
    },
  );
  assert.match(view.reason, /Alpha \/ Dev/);
  assert.match(view.reason, /Beta \/ Dev/);
});
