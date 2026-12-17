import type {LaneView} from '../src/lane-view';

export type ResultBucket = 'unread' | 'colleague' | 'deferred' | 'history';

// A manual reminder and an unlinked Terminal result are not new answers in
// the opened web chat. Keep their receipts intact and expose them separately.
export function resultBucket(item: any): ResultBucket | null {
  if (item?.kind !== 'result' || !item.unread) return null;
  if (item.held) return 'deferred';
  if (item.audience === 'colleague') return 'colleague';
  if (item.audience === 'owner') return 'unread';
  return !item.chat && (item.status === 'history' || String(item.topic || '').startsWith('native:')) ? 'history' : 'unread';
}

export function readyForOwner(ownerUnread: number, lane: LaneView | undefined, activityKind: string, paused: boolean) {
  if (!ownerUnread || activityKind !== 'idle') return false;
  return lane ? lane.runState === 'idle' && lane.paused === false && lane.externalTerminal === false && lane.historical === false : !paused;
}

export function matchesUnreadFilter(item: any, filter: string) {
  return resultBucket(item) === filter;
}

export function groupUnread(items: any[]) {
  const groups: Record<ResultBucket, any[]> = {unread: [], colleague: [], deferred: [], history: []};
  for (const item of items) {
    const bucket = resultBucket(item);
    if (bucket) groups[bucket].push(item);
  }
  return groups;
}
