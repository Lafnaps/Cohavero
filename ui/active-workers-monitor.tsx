import React, {useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import type {ActiveWorker, ActiveWorkerBatch, ActiveWorkersSnapshot} from '../src/worker-pool-schema';
import {useI18n} from './i18n/index';
import {ResourceRefresh} from './resource-refresh';
import {workerHint} from './worker-activity';
import {
  formatElapsed, WorkerCheckBadges, WorkerConfigMeta, WorkerIdentityBadges, workerStatusLabel, WorkerTelemetryLine,
} from './worker-pool-card';
import './active-workers-monitor.css';

interface MonitorProps {
  api: (url: string, init?: RequestInit) => Promise<ActiveWorkersSnapshot>;
  post: (url: string, data: unknown) => Promise<unknown>;
  onClose: () => void;
  onOpenChat: (batch: ActiveWorkerBatch) => void;
}

export function BatchList({batches, busyId, cancel, onOpenChat}: {
  batches: ActiveWorkerBatch[];
  busyId: string | null;
  cancel: (batch: ActiveWorkerBatch, worker?: ActiveWorker) => void;
  onOpenChat: MonitorProps['onOpenChat'];
}) {
  const i18n = useI18n();
  const {t} = i18n;
  const [nowMs, setNowMs] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const groups = new Map<string, ActiveWorkerBatch[]>();
  for (const batch of batches) {
    const group = groups.get(batch.conversationId);
    if (group) group.push(batch);
    else groups.set(batch.conversationId, [batch]);
  }
  return <>{[...groups.values()].map(group => {
    const first = group[0];
    const project = first.projectName || (first.projectId.startsWith('personal:') ? t('workers.monitor.personal') : first.projectId);
    return <section key={first.conversationId} className="worker-monitor-chat">
      <h3><bdi>{project}</bdi> / <bdi>{first.entity || first.chatTitle}</bdi></h3>
      {first.entity && first.chatTitle !== first.entity && <small><bdi>{first.chatTitle}</bdi></small>}
      {group.map(batch => <article key={batch.batchId} className="worker-monitor-batch" data-monitor-batch={batch.batchId}>
        <div className="worker-monitor-line">
          <strong><bdi dir="ltr">{batch.counts.completed}/{batch.counts.total}</bdi> · {workerStatusLabel(batch.status,t)}</strong>
          <button type="button" className="worker-open-chat" onClick={()=>onOpenChat(batch)}>{t('workers.monitor.open')}</button>
          {batch.status === 'running' && <button type="button" className="worker-cancel" disabled={!!busyId} onClick={()=>cancel(batch)}>
            {busyId === batch.batchId ? t('workers.cancelling') : t('workers.cancelBatch')}
          </button>}
        </div>
        <progress value={batch.counts.completed} max={Math.max(1,batch.counts.total)} aria-label={workerHint(batch.counts,t)}/>
        <ul>{batch.workers.map(w => {
          const wLive = w.status === 'running' || w.status === 'stopping';
          const canCancel = batch.status === 'running' && (w.status === 'running' || w.status === 'queued');
          const metadata = [w.engine, w.profile, w.model, w.effort].filter(Boolean).join(' / ');
          return <li key={w.workerId}>
            <div className="worker-monitor-line">
              <strong><bdi>{w.label}</bdi></strong>
              <span className={'worker-pool-badge status-'+w.status}>{workerStatusLabel(w.status,t)}</span>
              <WorkerIdentityBadges worker={w} pending={wLive || w.status === 'queued'} />
              <WorkerCheckBadges worker={w} />
              <bdi className="worker-elapsed" dir="ltr">{formatElapsed(w.startedAt || w.createdAt,w.finishedAt,nowMs,i18n)}</bdi>
              {canCancel && <button type="button" disabled={!!busyId} className="worker-cancel" onClick={()=>cancel(batch,w)}>
                {busyId === w.workerId ? t('workers.cancelling') : t('workers.cancelOne')}
              </button>}
            </div>
            <div className="worker-monitor-meta">
              {metadata && <bdi className="bidi-ltr" dir="ltr">{metadata}</bdi>}
              {w.wslDistro && !w.resolvedConfig?.wslDistro && <bdi className="worker-wsl bidi-ltr" dir="ltr">WSL: {w.wslDistro}</bdi>}
              {w.errorMessage && <span>{t('workers.monitor.details')}</span>}
            </div>
            {w.resolvedConfig && <WorkerConfigMeta config={w.resolvedConfig} />}
            {wLive && w.telemetry && <WorkerTelemetryLine telemetry={w.telemetry} nowMs={nowMs} />}
          </li>;
        })}</ul>
      </article>)}
    </section>;
  })}</>;
}

export const activeWorkerRefreshOptions = {topics: ['conversations', 'workspace', 'workers'], poll: false, minGap: 1000};

export function ActiveWorkersModal({api, post, onClose, onOpenChat}: MonitorProps) {
  const {t} = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const refresh = useRef<ResourceRefresh | null>(null);
  const lock = useRef(false);
  const [snapshot, setSnapshot] = useState<ActiveWorkersSnapshot | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [cancelError, setCancelError] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    const controller = new AbortController();
    const read = async () => {
      try {
        const data = await api('/worker-pool/active', {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        });
        if (!controller.signal.aborted) {
          setSnapshot(data);
          setLoadError(false);
        }
      } catch {
        if (!controller.signal.aborted) setLoadError(true);
      }
    };
    const resource = new ResourceRefresh(read, activeWorkerRefreshOptions);
    refresh.current = resource;
    return () => {
      refresh.current = null;
      resource.dispose();
      controller.abort();
      el.close();
    };
  }, [api]);

  async function cancel(batch: ActiveWorkerBatch, worker?: ActiveWorker) {
    if (lock.current) return;
    const prompt = worker ? t('workers.monitor.confirmOne', {label:worker.label})
      : t('workers.monitor.confirmAll', {chat:batch.chatTitle || batch.entity});
    if (!window.confirm(prompt)) return;
    lock.current = true;
    setBusyId(worker?.workerId ?? batch.batchId);
    setCancelError(false);
    try {
      await post(`/conversations/${encodeURIComponent(batch.conversationId)}/workers/${encodeURIComponent(batch.batchId)}/cancel`,
        worker ? {workerId: worker.workerId} : {});
    } catch {
      setCancelError(true);
    } finally {
      lock.current = false;
      setBusyId(null);
      refresh.current?.request();
    }
  }

  const runtime = snapshot?.runtime;
  return createPortal(<dialog className="worker-monitor" ref={dialog} aria-labelledby="worker-monitor-title"
    onCancel={event=>{event.preventDefault();onClose();}} onClick={event=>{if(event.target===event.currentTarget)onClose();}}>
    <div className="worker-monitor-top">
      <div className="worker-monitor-line">
        <h2 id="worker-monitor-title">{t('workers.monitor.title')}</h2>
        <button type="button" aria-label={t('common.close')} onClick={onClose}>×</button>
      </div>
      {runtime && <div className="worker-monitor-stats">
        <strong>{t('workers.monitor.slots', {active:runtime.activeGlobalCount,max:runtime.maxConcurrentGlobal})}</strong>
        <span>{t('workers.monitor.queued', {count:runtime.queuedCount})}</span>
        {runtime.activeAudits > 0 && <span>{t('workers.monitor.audits',{count:runtime.activeAudits})}</span>}
      </div>}
      {loadError && <p role="alert">{t('workers.monitor.loadError')} <button type="button" onClick={()=>refresh.current?.request()}>{t('workers.monitor.retry')}</button></p>}
      {cancelError && <p role="alert">{t('workers.cancelFailed')}</p>}
    </div>
    <div className="worker-monitor-body">
      {!snapshot && !loadError && <p role="status">{t('workers.monitor.loading')}</p>}
      {snapshot && (snapshot.batches.length
        ? <BatchList batches={snapshot.batches} busyId={busyId} cancel={cancel} onOpenChat={onOpenChat}/>
        : <p role="status">{t('workers.monitor.empty')}</p>)}
    </div>
  </dialog>,document.body);
}
