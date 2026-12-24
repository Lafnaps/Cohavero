import React, {useRef, useState} from 'react';
import type {BlockedChildDecisionView, LaneView} from '../src/lane-view';
import {captureServerError, isImeComposing, renderStoredUiError, useI18n, type StoredUiError} from './i18n/index.ts';
import {validLaneView} from './lane-status-view';
import {STALE_STATE_REFRESH_CODES} from './use-composer-actions';
import './blocked-child-decisions-bar.css';

interface Actions {
  project?: string;
  post: (url: string, value: unknown) => Promise<unknown>;
  onOpen: (conversationId: string) => void;
  onRefresh: () => void;
}

function ChildDecision({child, project, post, onOpen, onRefresh}: Actions & {child: BlockedChildDecisionView}) {
  const {t, locale} = useI18n();
  const [text, setText] = useState('');
  const [error, setError] = useState<StoredUiError | null>(null);
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const {workId, conversationId, targetEntity: entity, targetProject, targetProjectName} = child;
  const disabled = sending || !child.overrideActions.canResume;
  const prompt = t('decision.input', {entity});

  async function submit() {
    const resolution = text.trim();
    if (!resolution || disabled || inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setError(null);
    const {updatedAt, key, root, reportStatus, reportMessageId, nextStep} = child;
    try {
      await post('/workspace/work/' + encodeURIComponent(workId) + '/resume', {
        resolution, attachments: [], rearmParent: true,
        expectedConversationId: conversationId ?? undefined,
        expected: {updatedAt, key, root, reportStatus, reportMessageId, nextStep},
      });
    } catch (e: any) {
      setError(captureServerError(e, 'command', {key: 'composerAct.resumeFailed'}));
      if (STALE_STATE_REFRESH_CODES.has(e?.code) || e?.status === 409) onRefresh();
      return;
    } finally {
      inFlight.current = false;
      setSending(false);
    }
    setText('');
    onRefresh();
  }

  return <section className="child-decision" data-child-work-id={workId}>
    <div className="child-decision-head">
      <strong>
        {targetProject && targetProject !== project && <><bdi>{targetProjectName || targetProject}</bdi> / </>}
        <bdi>{entity}</bdi>
      </strong>
      <span>{t('decision.status')}</span>
      {conversationId && <button type="button" onClick={() => onOpen(conversationId)}>
        {t('decision.open', {entity})}
      </button>}
    </div>
    {child.summary && <p dir="auto" title={child.summary}>{child.summary}</p>}
    <div className="child-decision-reply">
      <input dir="auto" value={text} placeholder={prompt} aria-label={prompt}
        readOnly={sending} onChange={(e) => setText(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || isImeComposing(e)) return;
          e.preventDefault();
          void submit();
        }} />
      <button type="button" disabled={disabled || !text.trim()} onClick={() => void submit()}>
        {t('decision.send')}
      </button>
    </div>
    {error ? <div role="alert">{renderStoredUiError(error, locale, t)}</div> :
      !child.overrideActions.canResume && <div role="note">{t('composerAct.resumeUnavailable')}</div>}
  </section>;
}

export function BlockedChildDecisionsBar({lane, ...actions}: Actions & {lane?: LaneView}) {
  if (!lane?.blockedChildDecisions?.length || lane.historical || lane.externalTerminal ||
      lane.blockingIncomingWork || !validLaneView(lane)) return null;
  return <div className="child-decisions">
    {lane.blockedChildDecisions.map((child) =>
      <ChildDecision key={child.workId} child={child} {...actions} />)}
  </div>;
}
