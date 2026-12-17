import React, {useEffect, useRef, useState} from 'react';
import {isImeComposing, useI18n, translateServerError} from './i18n/index.ts';

export function isUncertainAnswerError(e: any): boolean {
  if (!e) return false;
  if (
    e.code === 'ANSWER_DELIVERY_UNKNOWN' ||
    e.errorKey === 'control.ANSWER_DELIVERY_UNKNOWN' ||
    e.errorKey === 'proxy.writeUnknown' ||
    e.uncertain === true ||
    !!e.requestFailure
  ) {
    return true;
  }
  if ([502, 503, 504].includes(Number(e.status))) return true;
  return /outcome.*unknown|result unconfirmed|automatic retry is not allowed|confirmation not received|action confirmation was not received/i.test(
    String(e.message || ''),
  );
}

function GeminiPermissionQuestion({q, conversationId, post, onDone}: any) {
  const {locale, t} = useI18n();
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<unknown>(null);
  const [uncertain, setUncertain] = useState(false);
  const sending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, [conversationId, q.requestId]);
  const supplied = q.params?.options;
  const options: {optionId: string; name: string; kind: string}[] =
    Array.isArray(supplied) &&
    supplied.every(
      (o: any) =>
        o &&
        typeof o.optionId === 'string' &&
        o.optionId &&
        typeof o.name === 'string' &&
        o.name &&
        typeof o.kind === 'string' &&
        o.kind,
    ) &&
    new Set(supplied.map((o: any) => o.optionId)).size === supplied.length
      ? supplied
      : [];
  const kinds: Record<string, string> = {
    allow_once: t('question.allowOnce'),
    allow_always: t('question.allowAlways'),
    reject_once: t('question.rejectOnce'),
    reject_always: t('question.rejectAlways'),
  };
  const tool = q.params?.toolCall;
  async function choose(optionId: string) {
    if (sending.current || uncertain || !options.some((o) => o.optionId === optionId)) return;
    sending.current = true;
    setBusy(true);
    setLocalError(null);
    try {
      await post('/conversations/' + conversationId + '/answer', {
        requestId: q.requestId,
        result: {optionId},
      });
      if (mounted.current) onDone();
    } catch (e: any) {
      if (!mounted.current) return;
      setLocalError(e);
      if (isUncertainAnswerError(e)) {
        setUncertain(true);
        setBusy(false);
      } else {
        sending.current = false;
        setBusy(false);
      }
    }
  }
  const locked = busy || uncertain;
  const errorText = localError ? translateServerError(localError, 'answer', locale, String(localError)) : '';
  return (
    <section className="question" aria-label={t('question.geminiAria')} aria-busy={busy}>
      <h3>{t('question.geminiTitle')}</h3>
      <p style={{overflowWrap: 'anywhere'}}>{tool?.title || tool?.name || t('question.toolFallback')}</p>
      {(tool?.rawInput !== undefined || tool?.args !== undefined) && (
        <details>
          <summary>{t('question.toolParams')}</summary>
          <pre style={{whiteSpace: 'pre-wrap', overflowWrap: 'anywhere'}}>
            {JSON.stringify(tool.rawInput ?? tool.args, null, 2)}
          </pre>
        </details>
      )}
      {errorText && (
        <p className="alert" role="alert">
          {errorText}
        </p>
      )}
      {options.length ? (
        <div className="answer-options">
          {options.map((o) => (
            <button key={o.optionId} type="button" disabled={locked} onClick={() => void choose(o.optionId)}>
              {o.name} - {kinds[o.kind] || o.kind}
            </button>
          ))}
        </div>
      ) : (
        <p role="alert">{t('question.noOptions')}</p>
      )}
      {(!options.length || uncertain) && (
        <button type="button" onClick={onDone}>
          {t('question.checkState')}
        </button>
      )}
    </section>
  );
}

export function Question({activity, conversationId, post, onDone, onError}: any) {
  const {locale, t} = useI18n();
  const q = activity.body;
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<unknown>(null);
  const [uncertain, setUncertain] = useState(false);
  const sending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, [conversationId, q.requestId]);
  const questions = q.params?.questions || [];
  if (q.method === 'gemini/session/request_permission') {
    return (
      <GeminiPermissionQuestion
        key={q.requestId}
        q={q}
        conversationId={conversationId}
        post={post}
        onDone={onDone}
        onError={onError}
      />
    );
  }
  async function submit() {
    if (sending.current || uncertain) return;
    sending.current = true;
    setBusy(true);
    setLocalError(null);
    try {
      const result = questions.length
        ? {
            answers: Object.fromEntries(questions.map((x: any) => [x.id, {answers: [answers[x.id] || '']}])),
          }
        : {decision: 'decline'};
      await post('/conversations/' + conversationId + '/answer', {
        requestId: q.requestId,
        result,
      });
      if (mounted.current) onDone();
    } catch (e: any) {
      // Never leak a late rejection from a previous chat into a newly selected chat.
      if (!mounted.current) return;
      setLocalError(e);
      if (isUncertainAnswerError(e)) {
        setUncertain(true);
        setBusy(false);
      } else {
        sending.current = false;
        setBusy(false);
      }
    }
  }
  const locked = busy || uncertain;
  const errorText = localError ? translateServerError(localError, 'answer', locale, String(localError)) : '';
  return (
    <section className="question" aria-busy={busy}>
      <h3>{t('question.needAnswer')}</h3>
      {questions.length ? (
        questions.map((x: any) => (
          <div className="question-field" role="group" aria-label={x.question} key={x.id}>
            {x.question}
            {x.options?.length > 0 && (
              <div className="answer-options">
                {x.options.map((o: any) => (
                  <button
                    key={o.label}
                    type="button"
                    disabled={locked}
                    className={answers[x.id] === o.label ? 'chosen' : ''}
                    onClick={() => setAnswers({...answers, [x.id]: o.label})}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            )}
            <input
              aria-label={x.question}
              disabled={locked}
              value={answers[x.id] || ''}
              onChange={(e) => setAnswers({...answers, [x.id]: e.target.value})}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !isImeComposing(e)) {
                  e.preventDefault();
                  void submit();
                }
              }}
              placeholder={t('question.answerPlaceholder')}
            />
          </div>
        ))
      ) : (
        <p>{t('question.engineAction', {method: q.method})}</p>
      )}
      {errorText && (
        <p className="alert" role="alert">
          {errorText}
        </p>
      )}
      <div className="question-actions">
        <button type="button" disabled={locked} onClick={() => void submit()}>
          {busy ? t('question.sending') : uncertain ? t('question.unconfirmed') : questions.length ? t('question.reply') : t('question.decline')}
        </button>
        {uncertain && (
          <button type="button" onClick={() => onDone()}>
            {t('question.checkState')}
          </button>
        )}
      </div>
    </section>
  );
}
