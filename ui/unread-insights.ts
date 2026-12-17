import { useEffect, useState } from "react";
import { getActiveI18n } from "./i18n/index.ts";
import { ResourceRefresh, stableSnapshot, subscribeInsightsRead, type InsightsReadEvent } from "./resource-refresh";

export type InsightsScope = {
  chat?: string;
  from?: number;
  full?: boolean;
  project?: string;
  kind?: string;
  limit?: number;
  cursor?: string;
  enabled?: boolean;
};

export function insightsRoute({
  chat = "",
  from,
  full = false,
  project = "",
  kind = "",
  limit,
  cursor = "",
}: InsightsScope = {}) {
  if (full) {
    const query = new URLSearchParams();
    query.set("limit", String(limit ?? 150));
    if (project) query.set("project", project);
    if (kind) query.set("kind", kind);
    if (cursor) query.set("cursor", cursor);
    return "/insights?" + query;
  }
  const query = new URLSearchParams({ view: "summary" });
  if (chat) {
    query.set("chat", chat);
    if (Number.isSafeInteger(from) && from! > 0) query.set("from", String(from));
  }
  return "/insights?" + query;
}

export function scopedInsights(state: any, route: string) {
  if (state.route === route) return state;
  const before = new URLSearchParams(String(state.route || "").split("?")[1]);
  const after = new URLSearchParams(route.split("?")[1]);
  const sameChat =
    before.get("view") === "summary" &&
    after.get("view") === "summary" &&
    before.get("chat") === after.get("chat");
  return {
    ...state,
    route,
    ready: false,
    error: "",
    items: sameChat
      ? state.items
      : state.items.filter(
          (item: any) =>
            item.unread || item.held || ["question", "blocked", "work"].includes(item.kind),
        ),
  };
}

export function acceptInsights(state: any, data: any, route: string) {
  return state.route === route
    ? stableSnapshot(state, { ...data, route, ready: true, error: "" })
    : state;
}

export function useInsights(api: any, scope: InsightsScope = {}) {
  const enabled = scope.enabled !== false;
  const route = insightsRoute(scope);
  const [state, setState] = useState<any>({
    route,
    ready: false,
    items: [],
    error: "",
    indexing: false,
    indexErrors: {},
  });
  useEffect(() => {
    if (!enabled) return;
    setState((old: any) => scopedInsights(old, route));
    let alive = true,
      pending = false,
      readRevision = 0;
    const controller = new AbortController();
    const read = async () => {
      if (!alive || pending || document.visibilityState !== "visible") return;
      pending = true;
      const startedAtRevision = readRevision;
      try {
        const data = await api(route, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        });
        if (!Array.isArray(data.items)) throw Error(getActiveI18n().t("receipts.invalidInsightsResponse"));
        if (alive && startedAtRevision === readRevision)
          setState((old: any) => acceptInsights(old, data, route));
      } catch (e: any) {
        if (alive && startedAtRevision === readRevision)
          setState((old: any) => ({ ...old, error: e.message }));
      } finally {
        pending = false;
        if (alive && startedAtRevision !== readRevision) refresh.request();
      }
    };
    const refresh = new ResourceRefresh(read, { topics: ["insights", "conversations"] });
    const detachRead = subscribeInsightsRead(({ items, unread, automatic }: InsightsReadEvent) => {
      if (!Array.isArray(items) || !items.length) return;
      readRevision++;
      const versions = new Map(items.map((item: any) => [item.topic, item.seq]));
      setState((old: any) => ({
        ...old,
        items: old.items.map((item: any) =>
          versions.get(item.topic) === item.seq && !(automatic && item.held)
            ? { ...item, unread: !!unread, held: !!unread }
            : item,
        ),
      }));
      refresh.request();
    });
    return () => {
      alive = false;
      controller.abort();
      refresh.dispose();
      detachRead();
    };
  }, [api, route, enabled]);
  return scopedInsights(state, route);
}
