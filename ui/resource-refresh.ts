import {TaskRefresh} from './task-refresh';

export type ResourceChange = {
  seq?: number;
  topics?: string[];
  ids?: string[];
  list?: boolean;
  catalog?: boolean;
  insights?: boolean;
  workspace?: boolean;
  workers?: boolean;
  modelCatalog?: boolean;
  modelCatalogVersion?: number;
  taskIds?: string[];
};

export type InsightsReadEvent = {
  items: {topic: string; seq: number}[];
  unread?: boolean;
  automatic?: boolean;
};

let streamOnline = false;
const topicSubscribers = new Set<{topics: string[]; listener: () => void}>();
const insightsReadSubscribers = new Set<(detail: InsightsReadEvent) => void>();

export function publishResourceChange(change: ResourceChange) {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('aw-resource', {detail: change}));
  }
  for (const sub of [...topicSubscribers]) {
    if (resourceChanged(change, '', false, sub.topics)) {
      try { sub.listener(); } catch {}
    }
  }
}

export function publishResourceStream(online: boolean, catchUp = true) {
  streamOnline = online;
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('aw-resource-stream', {detail: {online, catchUp}}));
  }
  if (online && catchUp) {
    for (const sub of [...topicSubscribers]) {
      try { sub.listener(); } catch {}
    }
  }
}

export function publishInsightsChange() {
  publishResourceChange({topics: ['insights'], insights: true, list: false});
}

export function publishInsightsRead(detail: InsightsReadEvent) {
  for (const listener of [...insightsReadSubscribers]) {
    try { listener(detail); } catch {}
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('aw-insights-read', {detail}));
  }
}

export function subscribeInsightsRead(listener: (detail: InsightsReadEvent) => void): () => void {
  insightsReadSubscribers.add(listener);
  return () => {
    insightsReadSubscribers.delete(listener);
  };
}

export function subscribeTopic(topics: string[], listener: () => void): () => void {
  const entry = {topics, listener};
  topicSubscribers.add(entry);
  return () => {
    topicSubscribers.delete(entry);
  };
}

export function resourceChanged(
  change: ResourceChange,
  chat = '',
  detail = false,
  topics?: string[],
): boolean {
  if (topics && topics.length) {
    if (Array.isArray(change.topics) && change.topics.some((t) => topics.includes(t))) {
      return true;
    }
    for (const topic of topics) {
      if (topic === 'catalog' && change.catalog) return true;
      if (topic === 'conversations' && (change.list || change.catalog)) return true;
      if (topic === 'insights' && (change.insights || change.list || change.catalog)) return true;
      if (topic === 'workspace' && (change.workspace || change.list || change.catalog)) return true;
      if (topic === 'workers' && change.workers) return true;
      if (topic === 'model_catalog' && change.modelCatalog) return true;
      if (topic.startsWith('chat:')) {
        const target = topic.slice(5);
        if (Array.isArray(change.ids) && change.ids.includes(target)) return true;
        if (change.catalog) return true;
        if (change.list && (!change.ids?.length || change.ids.includes(target))) return true;
      }
      if (topic.startsWith('tasks:')) {
        const target = topic.slice(6);
        if (Array.isArray(change.taskIds) && change.taskIds.includes(target)) return true;
      }
    }
    return false;
  }
  if (detail && chat && Array.isArray(change.ids) && change.ids.includes(chat)) return true;
  if (!change.list && !change.catalog) return false;
  return !chat || !!change.catalog || !change.ids?.length || change.ids.includes(chat);
}

/** One subscription/scheduler per mounted resource, driven by unified SSE topics. */
export class ResourceRefresh {
  private queue: TaskRefresh;
  private target: EventTarget;
  private visibility: EventTarget;
  private online: boolean;
  constructor(read: () => Promise<void>, private options: {
    chat?: string; detail?: boolean; topics?: string[]; poll?: boolean; target?: EventTarget; visibility?: EventTarget;
    visible?: () => boolean; online?: boolean; minGap?: number;
  } = {}) {
    this.target = options.target || window;
    this.visibility = options.visibility || document;
    this.online = options.online ?? streamOnline;
    this.queue = new TaskRefresh(read, options.visible || (() => document.visibilityState === 'visible'),
      () => options.poll === false ? 0 : this.online ? 30000 : 5000, options.minGap);
    this.target.addEventListener('aw-resource', this.changed);
    this.target.addEventListener('aw-resource-stream', this.stream);
    this.target.addEventListener('focus', this.request);
    this.target.addEventListener('online', this.request);
    this.visibility.addEventListener('visibilitychange', this.request);
    this.request();
  }
  request = () => this.queue.request();
  private changed = (event: Event) => {
    if (resourceChanged((event as CustomEvent<ResourceChange>).detail || {}, this.options.chat, !!this.options.detail, this.options.topics)) {
      this.request();
    }
  };
  private stream = (event: Event) => {
    this.online = !!(event as CustomEvent).detail?.online;
    if ((event as CustomEvent).detail?.catchUp !== false) this.request();
  };
  dispose() {
    this.queue.dispose();
    this.target.removeEventListener('aw-resource', this.changed);
    this.target.removeEventListener('aw-resource-stream', this.stream);
    this.target.removeEventListener('focus', this.request);
    this.target.removeEventListener('online', this.request);
    this.visibility.removeEventListener('visibilitychange', this.request);
  }
}

/** JSON response structural sharing; changed values never inherit stale fields. */
export function stableSnapshot<T>(previous: T, next: T): T {
  if (Object.is(previous, next)) return previous;
  if (!previous || !next || typeof previous !== 'object' || typeof next !== 'object' ||
    Array.isArray(previous) !== Array.isArray(next)) return next;
  const keys = Object.keys(next), before = Object.keys(previous);
  let same = keys.length === before.length, reused = false;
  const value: any = Array.isArray(next) ? [] : {...next};
  for (const key of keys) {
    const after = (next as any)[key];
    const shared = Object.hasOwn(previous, key) ? stableSnapshot((previous as any)[key], after) : after;
    value[key] = shared;
    if (!Object.hasOwn(previous, key) || shared !== (previous as any)[key]) same = false;
    if (shared !== after) reused = true;
  }
  return same ? previous : reused ? value : next;
}
