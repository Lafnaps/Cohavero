import React from 'react';
import {type ExecutionClock} from './execution-clock';
import {useExecutionClock} from './use-execution-clock';
import {elapsedClock} from './work-elapsed-state';
import type {ActivityState} from './activity-state';
import {useI18n} from './i18n/index.ts';

export function GeminiLiveTurnClock({since, clock}: {since?: string | null; clock?: ExecutionClock}) {
  const { t } = useI18n();
  const {now} = useExecutionClock(clock, Boolean(since && clock));
  const elapsed = since ? elapsedClock(since, now) : '';
  if (!elapsed) return null;
  return (
    <time
      dir="ltr"
      className="gemini-live-timer"
      title={t('gemini.clockTitle')}
      style={{marginInlineStart: '0.45rem', fontVariantNumeric: 'tabular-nums', opacity: 0.82}}
    >
      ⏱ {elapsed}
    </time>
  );
}

export function GeminiEphemeralProgress({
  chat,
  detail,
  timeline,
  currentActivity,
  clock,
}: {
  chat: any;
  detail: any;
  timeline: any[];
  currentActivity?: ActivityState;
  clock?: ExecutionClock;
}) {
  const { t } = useI18n();
  if (chat?.engine !== 'gemini' || detail?.hasNewer) return null;
  const activeInput = (detail?.messages || []).findLast(
    (m: any) => m.role !== 'assistant' && ['sending', 'accepted'].includes(m.status),
  );
  const hasLiveTurnOutput = timeline.some(
    (m: any) =>
      m.role === 'assistant' &&
      (m.status === 'streaming' || (activeInput && m.nativeTurnId === 'gemini-' + activeInput.id)),
  );
  if ((!activeInput && chat?.status !== 'running') || hasLiveTurnOutput) return null;
  const phaseHint =
    activeInput?.status === 'sending'
      ? t('gemini.sendingToSession')
      : currentActivity?.detail || t('gemini.analyzingContext');
  return (
    <article className="message assistant commentary" key="gemini-ephemeral-progress">
      <div className="message-author">
        <span>
          <bdi>{chat.entity || chat.title || 'Gemini'}</bdi>{t('msg.commentarySuffix')}
          <GeminiLiveTurnClock since={activeInput?.createdAt} clock={clock} />
        </span>
      </div>
      <div className="message-body">
        <p className="muted" style={{margin: 0}}>
          💭 {phaseHint}
        </p>
      </div>
    </article>
  );
}
