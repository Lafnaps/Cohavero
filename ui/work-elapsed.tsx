import React, {useEffect, useRef, useState} from 'react';
import {laneActivity, type ActivityState} from './activity-state';
import {executionDispatchedStart, executionStart, type ExecutionClock} from './execution-clock';
import {useExecutionClock} from './use-execution-clock';
import {workElapsedState} from './work-elapsed-state';
import {observeActivityIntersection} from './activity-intersection';
import {COMPOSER_RESIZED_EVENT} from './viewport';
import {useI18n} from './i18n/index.ts';
import './work-elapsed.css';

// Mount beside .messages, never inside its observed subtree. One small clock
// ticks without rerendering the transcript or postponing its read-receipt dwell.
export function WorkElapsed({chat, activity, phase, execution, serverNow, clock, messages = [], authors = {}, onProgress}: {
  chat: any; activity?: ActivityState; phase: string; execution?: any; serverNow?: unknown; clock?: ExecutionClock;
  messages?: any[]; authors?: Record<string, {kind?: string; turnId?: string}>; onProgress: () => void;
}) {
  const { t } = useI18n();
  const hasClock = !!executionStart(chat, execution, serverNow) || !!executionDispatchedStart(chat, execution, serverNow);
  const {now, visible} = useExecutionClock(clock, phase === 'ready' && (activity || laneActivity(chat)).kind === 'running' && hasClock);
  const state = workElapsedState({chat, activity, phase, execution, serverNow, messages, authors, now, t});
  const indicator = useRef<HTMLSpanElement>(null), [inViewport, setInViewport] = useState(true);
  const shown = Boolean(state);
  useEffect(() => {
    if (typeof window !== 'undefined' && typeof Event === 'function') {
      window.dispatchEvent(new Event(COMPOSER_RESIZED_EVENT));
    }
  }, [shown]);
  useEffect(() => {
    if (state?.kind !== 'running' || !indicator.current) return;
    return observeActivityIntersection(indicator.current, setInViewport);
  }, [state?.kind]);
  if (!state) return null;
  return <div className="work-elapsed" data-work-clock={state.kind}>
    <button type="button" onClick={onProgress} title={t('elapsed.openProgressHint', { detail: state.detail })}
      aria-label={state.kind === 'running' ? t('elapsed.runningAria') : t('elapsed.statusOpenAria', { label: state.label })}>
      {state.kind === 'running' ? <span ref={indicator} className={`activity-indicator activity-running${!visible || !inViewport ? ' activity-hidden' : ''}`} aria-hidden="true">
        <span className="activity-glyph"/>
      </span> : <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5"/><path d="M8 4.5V8l2.5 1.5"/>
      </svg>}
      <span className="work-elapsed-main">
        {state.label}
        {state.hasBothClocks
          ? <> · {t('elapsed.stepSegment')} <time dir="ltr">{state.elapsed}</time> · {t('elapsed.inEngineSegment')} <time dir="ltr">{state.dispatchedElapsed}</time></>
          : state.elapsed
            ? <> · <time dir="ltr">{state.elapsed}</time></>
            : null}
      </span>
      <span className="work-elapsed-detail">{state.messageAge ? t('elapsed.messageAgo', { age: `\u2066${state.messageAge}\u2069` })
        : state.kind !== 'running' ? t('elapsed.statusUnconfirmed') : state.hasBothClocks ? t('elapsed.currentStep') : state.elapsed ? t('elapsed.processing') : ''}</span>
    </button>
  </div>;
}
