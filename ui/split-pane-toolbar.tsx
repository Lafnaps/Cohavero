import {WorkerChip} from './worker-pool-card';
import type {ActivityState} from './activity-state';
import React from 'react';
import { useI18n } from './i18n/index.ts';

export interface SplitPaneToolbarProps {
  chatId: string;
  chat: any;
  projects: any[];
  switcherOptions: any[];
  activity: ActivityState;
  onWorkerJump: (batchId: string) => void;
  canStop: boolean;
  onSelectSecond: (id: string) => void;
  onStopChat: () => void;
  onPromoteToPrimary: (id: string) => void;
  onClose: () => void;
}

export const SplitPaneToolbar = React.memo(function SplitPaneToolbar({
  chatId,
  chat,
  projects,
  switcherOptions,
  activity,
  onWorkerJump,
  canStop,
  onSelectSecond,
  onStopChat,
  onPromoteToPrimary,
  onClose,
}: SplitPaneToolbarProps) {
  const { t } = useI18n();
  return (
    <div className="split-pane-header">
      <div className="split-pane-identity">
        <select
          className="split-pane-picker"
          aria-label={t('split.selectChat')}
          value={chatId}
          onChange={(e) => onSelectSecond(e.target.value)}
        >
          {switcherOptions.map((item) => {
            const pName = projects.find((p) => p.id === item.project)?.name || item.project;
            return (
              <option key={item.id} value={item.id}>
                {pName ? `${pName} / ` : ''}
                {item.title}
              </option>
            );
          })}
        </select>
        {activity.activeWorkers && (
          <button type="button" className="split-worker-jump" onClick={()=>onWorkerJump(activity.activeWorkers!.batchId)}
            aria-label={t('workers.jumpTitle',{completed:activity.activeWorkers.completed,total:activity.activeWorkers.total})}>
            <WorkerChip value={activity.activeWorkers} compact/>
          </button>
        )}
        {activity.waitKind !== 'workers' && <span className={'split-pane-status ' + activity.kind} title={activity.detail || activity.label}>
          {activity.kind === 'running' && <span className="header-inline-dot" aria-hidden="true" />}
          <span>{activity.label}</span>
        </span>}
        {canStop && (
          <button
            type="button"
            className="split-pane-stop"
            aria-label={`${t('header.stopLane')} \u2068${chat?.title || ''}\u2069`}
            title={`${t('header.stopLane')} \u2068${chat?.title || ''}\u2069`}
            onClick={onStopChat}
          >
            {t('header.stopLane')}
          </button>
        )}
      </div>
      <div className="split-pane-actions">
        <button
          type="button"
          className="split-pane-btn"
          title={t('split.swap')}
          aria-label={t('split.swap')}
          onClick={() => onPromoteToPrimary(chatId)}
        >
          ⇄
        </button>
        <button
          type="button"
          className="split-pane-btn"
          title={t('split.close')}
          aria-label={t('split.close')}
          onClick={onClose}
        >
          ×
        </button>
      </div>
    </div>
  );
});
