import {browserStorage} from './local-store';
import {conversationControlState, localizeLanePillLabel} from './lane-status-view';
import {getFormatter} from './i18n/format.ts';
import {getActiveI18n, type I18nContextValue} from './i18n/index.ts';
import type {SupportedLocale} from './i18n/types.ts';

export type StatusBannerTone = 'warning' | 'danger' | 'info' | 'muted';

export interface StatusBannerDescriptor {
  hasBanner: boolean;
  defaultExpanded: boolean;
  key: string;
  label: string;
  pillLabel: string;
  tone: StatusBannerTone;
  reason: string;
  isTransientToast: boolean;
  needsReconcile: boolean;
  historical: boolean;
  taskWait: ReturnType<typeof conversationControlState>['laneView'] extends infer LV
    ? LV extends {taskWait?: infer TW}
      ? TW
      : undefined
    : undefined;
  control: ReturnType<typeof conversationControlState>;
}

export type DismissedStatusBannerMap = Record<string, string>;

const STORAGE_KEY = 'aw-dismissed-status-banners';
const MAX_STORED_CHATS = 60;

export function describeStatusBanner(
  chat: any,
  current: any,
  localeOrI18n?: SupportedLocale | Pick<I18nContextValue, 't' | 'fmt' | 'locale'>,
): StatusBannerDescriptor {
  const active = getActiveI18n();
  const t = localeOrI18n && typeof localeOrI18n === 'object' ? localeOrI18n.t : active.t;
  const locale: SupportedLocale =
    localeOrI18n && typeof localeOrI18n === 'object'
      ? localeOrI18n.locale
      : typeof localeOrI18n === 'string'
        ? localeOrI18n
        : active.locale;
  const fmt =
    localeOrI18n && typeof localeOrI18n === 'object'
      ? localeOrI18n.fmt
      : typeof localeOrI18n === 'string'
        ? getFormatter(localeOrI18n)
        : active.fmt;
  const historical = !!current && (current.identity.conversationId !== chat.id || current.laneView?.historical === true);
  const control = conversationControlState({...chat, currentSession: current}, {t, locale});
  const taskWait = control.laneView?.taskWait;
  const scheduledTime =
    taskWait?.kind === 'scheduled' && taskWait.resumeAt
      ? fmt.time(taskWait.resumeAt, false, '')
      : '';
  const needsReconcile = chat?.status === 'reconciling' && !historical && control.kind !== 'terminal';
  const usedFallbackReconcile = !scheduledTime && !control.laneView && !historical && needsReconcile && control.kind !== 'stopped';
  const label = scheduledTime
    ? t('banner.scheduledCheck', { time: scheduledTime })
    : control.laneView
      ? control.label
      : historical
        ? t('banner.archivedChat')
        : usedFallbackReconcile
          ? t('banner.needsReconcileLong')
          : control.label;

  const isNormalInline =
    (control.workerOnly || control.kind === 'ready' || control.kind === 'running') &&
    !control.reason &&
    !taskWait &&
    !needsReconcile &&
    !historical &&
    !control.ownerRequired;

  const isTransientToast =
    ['running', 'syncing'].includes(control.kind) &&
    !control.stopRequested &&
    !control.ownerRequired &&
    !needsReconcile &&
    !historical;

  const waitingOn = control.laneView?.delegation?.waitingOn;
  const parentOwnedIncoming =
    control.laneView?.blockingIncomingWork?.status === 'waiting_owner' &&
    control.laneView.blockingIncomingWork.parentOwned === true;
  // Localize server-authoritative pillCode client-side (zero per-locale server caches).
  const workerHold = chat?.activeWorkers && control.laneView?.runState === 'waiting_children' &&
    (control.ownerRequired || control.uncertain || control.stopRequested);
  const pillLabel = control.workerOnly || workerHold ? label :
    !scheduledTime && control.laneView
      ? localizeLanePillLabel(control.laneView, {t, locale})
      : parentOwnedIncoming
        ? label
        : waitingOn?.active && control.laneView?.runState === 'waiting_children'
          ? t('banner.waitingColleagues', { completed: waitingOn.completed, total: waitingOn.total })
          : needsReconcile
            ? t('banner.needsReconcileShort')
            : label;

  let tone: StatusBannerTone = 'muted';
  if (needsReconcile || control.kind === 'help' || taskWait?.kind === 'missing_report') {
    tone = 'danger';
  } else if (control.ownerRequired || taskWait?.kind === 'owner_decision') {
    tone = 'warning';
  } else if (control.kind === 'waiting' || control.kind === 'running' || control.kind === 'syncing') {
    tone = 'info';
  } else {
    tone = 'muted';
  }

  // Note: `chat.error` also stores non-error wait summaries (e.g., waiting_owner/external,
  // waiting_quota, autocontinue_disabled). Auto-expand ONLY true error/danger states.
  const isErrorBanner = tone === 'danger' || chat?.status === 'failed';
  const defaultExpanded = !isNormalInline && isErrorBanner;

  const blockingIncoming = control.laneView?.blockingIncomingWork;
  const ownerReconcileConfirm = control.laneView?.ownerReconcileConfirm;
  // P1-2: Semantic disclosure key uses only language-independent IDs, codes, and raw timestamps
  // so switching UI language or copy never resets banner expand/dismiss state.
  const semanticBlockerCodes = (control.laneView?.blockers || []).map((b) => b.code).join(',');
  const key = isNormalInline
    ? ''
    : [
        String(chat?.id || ''),
        control.kind,
        control.laneView?.runState || '',
        control.laneView?.labelCode || '',
        control.laneView?.pillCode || '',
        tone,
        isErrorBanner ? 'err' : '',
        control.ownerRequired ? 'owner' : '',
        String(chat?.status || ''),
        semanticBlockerCodes,
        taskWait?.kind || '',
        taskWait?.taskId || '',
        taskWait?.apiError?.code || '',
        taskWait?.apiError?.resetIn || '',
        taskWait?.resumeAt || '',
        taskWait?.decisionKey || '',
        blockingIncoming
          ? `${blockingIncoming.id}:${blockingIncoming.status}:${blockingIncoming.parentOwned ? 'p' : 's'}:${blockingIncoming.failureKind || ''}:${blockingIncoming.failureDetail?.code || ''}:${blockingIncoming.failureDetail?.resetIn || ''}`
          : '',
        ownerReconcileConfirm?.allowed ? `orc:${ownerReconcileConfirm.messageIds.join(',')}` : '',
        needsReconcile ? 'reconcile' : '',
        historical ? 'historical' : '',
      ].join('|');

  return {
    hasBanner: !isNormalInline,
    defaultExpanded,
    key,
    label,
    pillLabel,
    tone,
    reason: control.reason || '',
    isTransientToast,
    needsReconcile,
    historical,
    taskWait,
    control,
  };
}

export function isStatusBannerVisible(
  banner: (Pick<StatusBannerDescriptor, 'hasBanner' | 'key'> & {defaultExpanded?: boolean}) | null | undefined,
  dismissed: DismissedStatusBannerMap,
  chatId: string,
): boolean {
  if (!banner?.hasBanner || !chatId || !banner.key) return false;
  const stored = dismissed[chatId];
  if (stored === `open:${banner.key}`) return true;
  if (stored === banner.key || stored === `closed:${banner.key}`) return false;
  return banner.defaultExpanded === true;
}

function pruneDismissedMap(map: DismissedStatusBannerMap): DismissedStatusBannerMap {
  const keys = Object.keys(map);
  if (keys.length <= MAX_STORED_CHATS) return map;
  const next: DismissedStatusBannerMap = {};
  for (const k of keys.slice(keys.length - MAX_STORED_CHATS)) next[k] = map[k];
  return next;
}

export function dismissStatusBannerMap(
  dismissed: DismissedStatusBannerMap,
  chatId: string,
  bannerKey: string,
): DismissedStatusBannerMap {
  if (!chatId || !bannerKey) return dismissed;
  if (dismissed[chatId] === bannerKey) return dismissed;
  return pruneDismissedMap({...dismissed, [chatId]: bannerKey});
}

export function toggleStatusBannerMap(
  dismissed: DismissedStatusBannerMap,
  chatId: string,
  bannerKey: string,
  defaultExpanded = false,
): DismissedStatusBannerMap {
  if (!chatId || !bannerKey) return dismissed;
  const stored = dismissed[chatId];
  const currentlyVisible =
    stored === `open:${bannerKey}`
      ? true
      : stored === bannerKey || stored === `closed:${bannerKey}`
        ? false
        : defaultExpanded;
  if (currentlyVisible) {
    if (!defaultExpanded) {
      if (!(chatId in dismissed)) return dismissed;
      const next = {...dismissed};
      delete next[chatId];
      return next;
    }
    return dismissStatusBannerMap(dismissed, chatId, bannerKey);
  }
  if (defaultExpanded) {
    const next = {...dismissed};
    delete next[chatId];
    return next;
  }
  return pruneDismissedMap({...dismissed, [chatId]: `open:${bannerKey}`});
}

export function loadDismissedStatusBanners(): DismissedStatusBannerMap {
  try {
    const raw = browserStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: DismissedStatusBannerMap = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof k === 'string' && k && typeof v === 'string' && v) out[k] = v;
    }
    return pruneDismissedMap(out);
  } catch {
    return {};
  }
}

export function saveDismissedStatusBanners(map: DismissedStatusBannerMap): void {
  try {
    browserStorage.setItem(STORAGE_KEY, JSON.stringify(pruneDismissedMap(map)));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}
