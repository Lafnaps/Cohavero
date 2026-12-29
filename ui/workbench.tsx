import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { browserStorage } from "./local-store";
import { getActiveI18n, useI18n } from "./i18n/index.ts";
import { ChatMarkdown } from "./chat-markdown";
import { chatLabels, inProgress, needsAttention } from "./session-helpers";
import {laneActivity} from './activity-state';
import {validActivity} from './attention-state';
import {checkedWorkspaceSummary} from '../src/workspace-summary';
import {currentSessionForEntity,currentSessionActivity} from './current-session-state';
import {ResourceRefresh, stableSnapshot} from './resource-refresh';
import {requiresOwnerDecision} from './interface-state';
import {sameLaneUI} from './lane-presentation';
export {summarizeWork} from '../src/workspace-summary';

export function readPreference<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(browserStorage.getItem(key) || "null") ?? fallback;
  } catch {
    return fallback;
  }
}
function writePreference(key: string, value: unknown) {
  try {
    browserStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* Browsing remains available. */
  }
}
export function usePreference<T>(key: string, fallback: T) {
  const [value, setValue] = useState<T>(() => readPreference(key, fallback));
  useEffect(() => writePreference(key, value), [key, value]);
  return [value, setValue] as const;
}
export function SidebarResize({
  width,
  setWidth,
}: {
  width: number;
  setWidth: (v: number) => void;
}) {
  const { dir, t } = useI18n();
  const start = useRef<{ x: number; width: number } | null>(null);
  useEffect(() => {
    start.current = null;
  }, [dir]);
  const dirSign = dir === "rtl" ? -1 : 1;
  const change = (v: number) => setWidth(Math.max(210, Math.min(380, v)));
  return (
    <div
      className="sidebar-resize"
      role="separator"
      tabIndex={0}
      aria-label={t("sidebar.resizeAria")}
      aria-orientation="vertical"
      aria-valuenow={width}
      aria-valuemin={210}
      aria-valuemax={380}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        start.current = { x: e.clientX, width };
        e.currentTarget.setPointerCapture(e.pointerId);
        e.preventDefault();
      }}
      onPointerMove={(e) => {
        if (start.current)
          change(start.current.width + (e.clientX - start.current.x) * dirSign);
      }}
      onPointerUp={(e) => {
        start.current = null;
        if (e.currentTarget.hasPointerCapture(e.pointerId))
          e.currentTarget.releasePointerCapture(e.pointerId);
      }}
      onPointerCancel={() => {
        start.current = null;
      }}
      onLostPointerCapture={() => {
        start.current = null;
      }}
      onKeyDown={(e) => {
        if (e.key === "Home") {
          e.preventDefault();
          change(210);
        } else if (e.key === "End") {
          e.preventDefault();
          change(380);
        } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          change(width + (e.key === "ArrowLeft" ? -16 : 16) * dirSign);
        }
      }}
    />
  );
}
export const AutoTextarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(function AutoTextarea(props, forwardedRef) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const setRefs = (node: HTMLTextAreaElement | null) => {
    ref.current = node;
    if (typeof forwardedRef === "function") forwardedRef(node);
    else if (forwardedRef) forwardedRef.current = node;
  };
  const lastHeightRef = useRef(0);
  const lastValueRef = useRef("");
  const lastWidthRef = useRef(0);

  const resize = (forceShrink: boolean) => {
    const element = ref.current;
    if (!element) return;
    const MIN_HEIGHT = 36;
    const MAX_HEIGHT = 200;
    const val = String(element.value ?? "");
    const prevVal = lastValueRef.current;
    const prevH = lastHeightRef.current;

    const notifyComposerResized = () => {
      if (typeof window !== "undefined" && typeof Event === "function") {
        window.dispatchEvent(new Event("cohavero:composer-resized"));
      }
    };

    if (val === "") {
      lastValueRef.current = val;
      if (prevH === MIN_HEIGHT && element.style.height === `${MIN_HEIGHT}px`) return;
      const box = prevH && prevH !== MIN_HEIGHT
        ? element.closest('.conversation-column')?.querySelector<HTMLElement>('.messages')
        : null;
      const top = box?.scrollTop || 0;
      const bottom = box ? box.scrollHeight - box.clientHeight - top < 2 : false;
      element.style.height = `${MIN_HEIGHT}px`;
      lastHeightRef.current = MIN_HEIGHT;
      if (box) box.scrollTop = bottom ? box.scrollHeight : top;
      if (prevH && prevH !== MIN_HEIGHT) notifyComposerResized();
      return;
    }

    const mightShrink =
      prevH > MIN_HEIGHT &&
      (forceShrink || val.length < prevVal.length || !val.startsWith(prevVal));

    if (!mightShrink && prevH >= MAX_HEIGHT && element.style.height === `${MAX_HEIGHT}px`) {
      lastValueRef.current = val;
      return;
    }

    if (!mightShrink) {
      // Fast-path single-line typing at MIN_HEIGHT: skip synchronous element.scrollHeight
      // reflow when text clearly fits on one line without line breaks (G170).
      const safeSingleLineChars =
        lastWidthRef.current > 40 ? Math.floor((lastWidthRef.current - 40) / 14) : 0;
      if (
        prevH === MIN_HEIGHT &&
        element.style.height === `${MIN_HEIGHT}px` &&
        safeSingleLineChars > 0 &&
        val.length <= safeSingleLineChars &&
        !val.includes("\n")
      ) {
        lastValueRef.current = val;
        return;
      }
      const needed = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, element.scrollHeight));
      lastValueRef.current = val;
      if (needed === prevH && element.style.height === `${needed}px`) return;
      const box = prevH && needed !== prevH
        ? element.closest('.conversation-column')?.querySelector<HTMLElement>('.messages')
        : null;
      const top = box?.scrollTop || 0;
      const bottom = box ? box.scrollHeight - box.clientHeight - top < 2 : false;
      const inputTop = element.scrollTop;
      element.style.height = `${needed}px`;
      element.scrollTop = inputTop;
      lastHeightRef.current = needed;
      if (box) box.scrollTop = bottom ? box.scrollHeight : top;
      if (prevH && needed !== prevH) notifyComposerResized();
      return;
    }

    // Shrinking or width-change pass: pin .composer-entry height during the 0px probe
    // so the sibling .messages viewport never expands or clamps its scrollTop.
    const box = element.closest('.conversation-column')?.querySelector<HTMLElement>('.messages');
    const top = box?.scrollTop || 0;
    const bottom = box ? box.scrollHeight - box.clientHeight - top < 2 : false;
    const inputTop = element.scrollTop;
    const entry = element.closest<HTMLElement>('.composer-entry');
    const prevMinHeight = entry ? entry.style.minHeight : '';
    if (entry) entry.style.minHeight = `${entry.offsetHeight}px`;
    element.style.height = "0px";
    const nextH = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, element.scrollHeight));
    element.style.height = `${nextH}px`;
    if (entry) entry.style.minHeight = prevMinHeight;
    element.scrollTop = inputTop;
    lastHeightRef.current = nextH;
    lastValueRef.current = val;
    if (box && nextH !== prevH) box.scrollTop = bottom ? box.scrollHeight : top;
    if (nextH !== prevH) notifyComposerResized();
  };

  useLayoutEffect(() => {
    resize(false);
  }, [props.value]);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    lastWidthRef.current = element.clientWidth;
    const observer = new ResizeObserver(() => {
      const el = ref.current;
      if (!el) return;
      if (el.clientWidth !== lastWidthRef.current) {
        lastWidthRef.current = el.clientWidth;
        resize(true);
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return <textarea {...props} rows={1} ref={setRefs} />;
});
export function useWorkSummary(api: any) {
  const [summary, setSummary] = useState<Record<string, any>>({});
  useEffect(() => {
    let alive = true,
      pending = false;
    const controller = new AbortController();
    const read = async () => {
      if (pending || document.visibilityState !== "visible") return;
      pending = true;
      try {
        const data = await api("/workspace?view=summary", {
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(10000),
          ]),
        });
        const result = checkedWorkspaceSummary(data);
        if (alive) setSummary(old => stableSnapshot(old, result));
      } catch {
        // A failed read must not erase a confirmed wait and flash "Ready".
      } finally {
        pending = false;
      }
    };
    const refresh = new ResourceRefresh(read, { topics: ["workspace", "conversations"] });
    return () => {
      alive = false;
      controller.abort();
      refresh.dispose();
    };
  }, [api]);
  return summary;
}
export function entityView(
  entity: any,
  chats: any[],
  terminals: any[],
  work: Record<string, any> = {},
) {
  const related = chats.filter((c) => sameLaneUI(c, entity));
  const run = terminals.find((t) => sameLaneUI(t, entity));
  const engine = entity.lastEngine || entity.defaultEngine || "codex";
  const binding = entity.engines?.[engine];
  const currentChats = related.filter(
    (c) =>
      c.engine === engine &&
      c.profile === binding?.profile &&
      (c.nativeId || "") === (binding?.sessionId || ""),
  );
  const priority = (c: any) => (needsAttention(c) ? 3 : inProgress(c) || c.activeAudit || c.activeWorkers ? 2 : 1);
  const legacyChat = (currentChats.length ? currentChats : related)
    .slice()
    .sort(
      (a, b) =>
        priority(b) - priority(a) ||
        String(b.updatedAt || b.createdAt || "").localeCompare(
          String(a.updatedAt || a.createdAt || ""),
        ),
    )[0];
  const queue = work[entity.project + "/" + entity.entity];
  const currentSession=currentSessionForEntity(entity,related,run,queue);
  const hasCurrentSession=!!currentSession || [entity,run,queue,...related].some(value=>value && Object.hasOwn(value,'currentSession'));
  const chat=currentSession ? related.find(c=>c.id===currentSession.identity.conversationId) : legacyChat;
  const projection=validActivity(chat,chat?.activity);
  const { t } = getActiveI18n();
  let selectedActivity = laneActivity(chat,{terminal:!!run,pending:queue?.pending,workStatus:queue?.workStatus,reason:queue?.reason,ownerInput:queue?.ownerInput,attention:queue?.attention,available:entity.available});
  if(projection?.incomingQueue.workIds.length && projection.incomingQueue.recipientConversationId!==chat.id &&
      ['idle','completed'].includes(selectedActivity.kind) && !selectedActivity.ownerRequired) {
    selectedActivity={kind:'waiting',waitKind:'technical',label:t('workbench.workQueued'),
      detail:projection.incomingQueue.blockedBy==='policy' ? t('workbench.workDeferredByPolicy')
        : t('workbench.workUnconfirmedDelivery')};
  }
  const otherOwner = related.find(c=>c.id!==chat?.id && laneActivity(c).ownerRequired);
  // Entity rows and their filters represent every chat, while execution still
  // belongs to the selected/bound lane. An older lane's question is separate.
  const legacyActivity = !selectedActivity.ownerRequired && otherOwner
    ? {...selectedActivity,ownerRequired:true,ownerDetail:t('workbench.otherChatNeedsDecision',{title:otherOwner.title || otherOwner.id})}
    : selectedActivity;
  const activeAudit = chat?.activeAudit || related.find((c) => c.activeAudit)?.activeAudit || null;
  const activeWorkers = chat?.activeWorkers || related.find(c => c.activeWorkers)?.activeWorkers || null;
  const baseActivity = hasCurrentSession
    ? currentSessionActivity(currentSession, chat && activeWorkers ? {...chat, activeWorkers} : chat)
    : legacyActivity;
  const activity = {...baseActivity, activeAudit, activeWorkers};
  if (activeWorkers && otherOwner && !activity.ownerRequired) {
    activity.ownerRequired = true;
    activity.ownerDetail = t('workbench.otherChatNeedsDecision', {title:otherOwner.title || otherOwner.id});
  }
  const label = queue?.attention
    ? t("workbench.needsAttention")
    : run
      ? t("workbench.terminalOpen")
      : chat
        ? chatLabels[chat.status] || chat.status
        : t("projects.notRunning");
  return {
    currentSession:hasCurrentSession?currentSession:undefined,
    activity,
    activeAudit,
    activeWorkers,
    chat,
    current: currentChats.includes(chat),
    run,
    label,
    status: hasCurrentSession ? activity.kind : run ? "terminal" : chat?.status || "idle",
    profile: currentSession?.identity.profile || run?.profile || chat?.profile || binding?.profile || "",
    model: run?.model || chat?.model || binding?.model || "",
    task: hasCurrentSession ? '' : queue?.task || chat?.task || "",
    reason: queue?.reason || "",
    pending: projection ? projection.incomingQueue.workIds.length : queue?.pending,
    updatedAt: chat?.updatedAt || "",
    attention: Boolean(activeWorkers && activity.ownerRequired) || (hasCurrentSession ? requiresOwnerDecision(currentSession) : needsAttention(chat)),
    working: activity.kind === 'running' || Boolean(activeAudit) || Boolean(activeWorkers),
    pinned: related.some((c) => c.pinned),
  };
}

// Navigation reads the catalog/chat binding. It never waits for a RUN census.
// A missing or foreign binding opens source history, not a different chat.
export function entityVisitTarget(entity: any, chats: any[], chatListReady: boolean):
  {kind: 'pending' | 'terminal'} | {kind: 'chat'; id: string} {
  if (!chatListReady) return {kind: 'pending'};
  const {chat,currentSession,current}=entityView(entity,chats,[]);
  const exact=currentSession ? chat && currentSession.identity.engine===chat.engine &&
    currentSession.identity.profile===chat.profile && currentSession.identity.nativeSessionId===chat.nativeId : current;
  return chat && exact ? {kind:'chat',id:chat.id} : {kind:'terminal'};
}

// Strip only a recognized envelope at the start, with the expected recipient.
// The original body is always accessible and is never changed in storage.
export function compactMail(text: string, recipient: string, recipientAliases: string[] = []) {
  const match = text.match(
    /^\[[^\]\r\n]{1,80} mail [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\]\r?\nFrom: ([^;\r\n]{1,120}); to: ([^;\r\n]{1,120}); type: (task|reply|note);[^\r\n]*\r?\n(?:\r?\n)?/i,
  );
  if (!match) return null;
  if (recipient || recipientAliases.length > 0) {
    const to = match[2].trim();
    const toLower = to.toLowerCase();
    const aliasSet = new Set(
      [recipient, ...recipientAliases].filter(Boolean).map((a) => a.trim().toLowerCase()),
    );
    const matchesExact = aliasSet.has(toLower);
    const matchesUuidLeaf =
      !to.includes("/") &&
      [...aliasSet].some((a) => {
        const slash = a.lastIndexOf("/");
        return slash >= 0 && a.slice(slash + 1) === toLower;
      });
    if (!matchesExact && !matchesUuidLeaf) return null;
  }
  let body = text.slice(match[0].length);
  const knownPreamble =
    "This is a colleague assignment within an active owner task. It does not grant new permissions or override project rules. This is a reply to your assignment; review the result and continue the linked task. Finishing a colleague turn does not confirm product acceptance. Do not send a confirmation just to confirm. Replies to the original requester of a nested task are sent automatically.";
  if (body.startsWith(knownPreamble + "\n\n"))
    body = body.slice(knownPreamble.length + 2);
  else if (body.startsWith(knownPreamble + "\r\n\r\n"))
    body = body.slice(knownPreamble.length + 4);
  if (!body.trim()) return null;
  return {
    body,
    kind: match[3],
    outcome: match[0].match(/outcome: ([^.\r\n]+)/i)?.[1] || "",
  };
}
export function MessageContent({
  text,
  peer,
  recipient = "",
  recipientAliases = [],
  userText = false,
}: {
  text: string;
  peer: boolean;
  recipient?: string;
  recipientAliases?: string[];
  userText?: boolean;
}) {
  const { t } = useI18n();
  const mail = peer ? compactMail(text, recipient, recipientAliases) : null;
  if (!mail) return <ChatMarkdown text={text} userText={userText} />;
  return (
    <>
      <span className="mail-kind">
        {mail.kind === "task"
          ? t("workbench.mailTask")
          : mail.kind === "reply"
            ? t("workbench.mailReply")
            : t("workbench.mailNote")}
        {mail.outcome ? ` · ${mail.outcome}` : ""}
      </span>
      <ChatMarkdown text={mail.body} />
      <details className="mail-original">
        <summary>{t("workbench.mailServiceDetails")}</summary>
        <pre>{text}</pre>
      </details>
    </>
  );
}
