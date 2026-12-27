import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BlockedChildDecisionsBar } from "./blocked-child-decisions-bar";
import { ChatComposer } from "./chat-composer";
import { ChatMessageItem } from "./chat-message-item";
import { deferredTurnAnchors } from "./chat-reading-helpers";
import { useChatComposer } from "./use-chat-composer";
import { messagePresentation } from "./message-author";
import { resolveLanePresentation, resolvePeerDisplayName } from "./lane-presentation";
import { engineLabel } from "./gemini-state";
import { laneActivity } from "./activity-state";
import { ResourceRefresh } from "./resource-refresh";
import { mergeChatDelta } from "./chat-delta";
import { adjacentMessageWindow, messageWindowKey, messageWindowRoute, tailWindow, type ChatWindow } from "./message-window";
import { acceptWorkspaceDetail } from "./attention-state";
import { useBoundConversationSession } from "./use-bound-conversation-session";
import { PendingInputsSection } from "./pending-input";
import { useChatReadReceipts } from "./chat-read-receipt";
import { AuditCard } from "./audit-card";
import { WorkerBatchCard, jumpToWorkerBatch } from "./worker-pool-card";
import { WorkElapsed } from "./work-elapsed";
import { ExecutionClock } from "./execution-clock";
import { ScrollToBottomButton, scrollElementToBottom } from "./scroll-to-bottom";
import { SplitPaneToolbar } from "./split-pane-toolbar";
import { captureServerError, renderStoredUiError, useI18n, type StoredUiError } from "./i18n/index.ts";

export const SplitPane = React.memo(function SplitPane({
  chatId,
  primaryChatId,
  chats,
  projects,
  directory = [],
  insightsItems = [],
  networkReady = true,
  networkPhase,
  readRecoveryEpoch = 0,
  paneVisible = true,
  api,
  post,
  newId,
  onSelectSecond,
  onPromoteToPrimary,
  onOpenProgress,
  onClose,
}: {
  chatId: string;
  primaryChatId: string;
  chats: any[];
  projects: any[];
  directory?: any[];
  insightsItems?: any[];
  networkReady?: boolean;
  networkPhase?: string;
  readRecoveryEpoch?: number;
  paneVisible?: boolean;
  api: (url: string, init?: RequestInit) => Promise<any>;
  post: (url: string, value?: unknown) => Promise<any>;
  newId: () => string;
  onSelectSecond: (id: string) => void;
  onPromoteToPrimary: (id: string) => void;
  onOpenProgress?: (id: string) => void;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const [detail, setDetail] = useState<any>(null);
  const detailRef = useRef<any>(null);
  detailRef.current = detail;
  const activeChatIdRef = useRef(chatId);
  activeChatIdRef.current = chatId;
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [errorState, setError] = useState<StoredUiError | string | null>(null);
  const error = useMemo(() => renderStoredUiError(errorState, locale, t), [errorState, locale, t]);
  const windowRef = useRef<ChatWindow>(tailWindow());
  const scrollerRef = useRef<HTMLDivElement>(null);
  const stickBottomRef = useRef(true);
  const batchJump = useRef<string | null>(null);

  const session = useBoundConversationSession({
    chatId,
    chats,
    detail,
    requireDetail: false,
  });
  const chat = session.chat ?? null;
  const currentSession = session.currentSession;
  const activity = laneActivity(chat);
  const projectName = useMemo(() => {
    if (!chat?.project) return "";
    return projects.find((p) => p.id === chat.project)?.name || chat.project;
  }, [projects, chat?.project]);

  const refreshDetailRef = useRef<() => void>(() => {});
  const composerContextRef = useRef({
    currentChat: chat as any,
    currentSession: currentSession as any,
    currentExternalRun: session.isExternalRun,
    primaryActionReason: "",
  });
  composerContextRef.current = {
    currentChat: chat,
    currentSession,
    currentExternalRun: session.isExternalRun,
    primaryActionReason: "",
  };

  const {
    subscribeDraft,
    getDraft,
    files,
    sendMode,
    setSendMode,
    uploading,
    sending,
    pendingInputs,
    hiddenPendingIds,
    hidePendingInput,
    revealHiddenPendingInputs,
    discardPendingInput,
    editDraft,
    editFiles,
    removeFile,
    composerError,
    upload,
    cancelUploads,
    send,
    blockingComposerProps,
    restoreForChat,
  } = useChatComposer({
    source: "split",
    selected: chatId,
    selectedRef: activeChatIdRef,
    detail,
    getContext: () => composerContextRef.current,
    historyWindow: windowRef,
    scrollFollow: stickBottomRef,
    api,
    post,
    idFactory: newId,
    setError,
    refresh: () => refreshDetailRef.current(),
  });

  const sendCapability = session.sendCapabilityFor(sendMode);
  const stopCapability = session.stopCapability;

  useEffect(() => {
    restoreForChat(chatId);
    setError("");
    setDetail(null);
    setLoading(true);
    windowRef.current = tailWindow();
    batchJump.current = null;
    stickBottomRef.current = true;
  }, [chatId, restoreForChat]);

  useEffect(() => {
    if (!chatId) return;
    let alive = true;
    const controller = new AbortController();
    let forceFullRead = readRecoveryEpoch > 0;
    const read = async () => {
      try {
        const win = windowRef.current;
        const base = !forceFullRead && detailRef.current?.conversation?.id === chatId ? detailRef.current : null;
        const route = messageWindowRoute(chatId, win);
        const since = base?.messageWindow === messageWindowKey(win) ? base.messageRevision : "";
        let incoming: any;
        try {
          incoming = await api(route + (since ? "&since=" + encodeURIComponent(since) : ""), {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
          });
        } catch (err: any) {
          if (err?.staleEpoch === true) {
            forceFullRead = true;
            incoming = await api(route, {
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
            });
          } else {
            throw err;
          }
        }
        let merged = mergeChatDelta(forceFullRead ? null : base, incoming);
        if (!merged) {
          const full = await api(route, {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
          });
          merged = mergeChatDelta(null, full);
        }
        forceFullRead = false;
        if (alive && activeChatIdRef.current === chatId && merged) {
          setDetail((old: any) => acceptWorkspaceDetail(old, merged, performance.now()));
          setError("");
          setLoading(false);
        }
      } catch (e: any) {
        if (!alive || controller.signal.aborted || activeChatIdRef.current !== chatId) return;
        if (e?.staleEpoch === true) return;
        setError(captureServerError(e, 'proxy', {key: 'split.loadFailed'}));
        setLoading(false);
      }
    };
    const refresh = new ResourceRefresh(read, { chat: chatId, detail: true, topics: [`chat:${chatId}`] });
    refreshDetailRef.current = () => refresh.request();
    return () => {
      alive = false;
      refreshDetailRef.current = () => {};
      controller.abort();
      refresh.dispose();
    };
  }, [chatId, api, readRecoveryEpoch]);

  const loadedThrough = useMemo(() => {
    if (detail?.conversation?.id !== chatId) return "";
    return (detail.messages || []).reduce(
      (latest: string, m: any) => (Date.parse(m.createdAt) > Date.parse(latest || "1970-01-01") ? m.createdAt : latest),
      "",
    );
  }, [detail, chatId]);

  const splitReadReceipts = useChatReadReceipts({
    chatId,
    items: insightsItems,
    loadedThrough,
    scroller: scrollerRef,
    post,
    recoveryEpoch: readRecoveryEpoch,
    enabled: paneVisible && detail?.conversation?.id === chatId && networkReady,
  });

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el || !stickBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [detail?.messageRevision, detail?.messages?.length, Object.keys(pendingInputs).length]);

  useEffect(() => {
    if (batchJump.current && jumpToWorkerBatch(scrollerRef.current, batchJump.current)) batchJump.current = null;
  }, [detail]);

  function jumpToBatch(id: string) {
    stickBottomRef.current = false;
    if (jumpToWorkerBatch(scrollerRef.current, id)) return;
    batchJump.current = id;
    const anchorId = activity.activeWorkers?.cardMessageId;
    windowRef.current = anchorId ? {direction:'around', anchorId} : tailWindow();
    refreshDetailRef.current();
  }

  async function loadOlder() {
    if (loadingOlder || !detail?.hasMore) return;
    const targetId = chatId;
    const nextWin = adjacentMessageWindow(detail.messages || [], "before");
    if (!nextWin) return;
    setLoadingOlder(true);
    try {
      const page = await api(messageWindowRoute(targetId, nextWin));
      const merged = mergeChatDelta(null, page);
      if (merged && activeChatIdRef.current === targetId) {
        windowRef.current = nextWin;
        stickBottomRef.current = false;
        setDetail((old: any) => acceptWorkspaceDetail(old, merged, performance.now()));
      }
    } catch (e: any) {
      if (activeChatIdRef.current === targetId) setError(captureServerError(e, 'proxy', {key: 'split.loadEarlierFailed'}));
    } finally {
      if (activeChatIdRef.current === targetId) setLoadingOlder(false);
    }
  }

  async function stopChat() {
    if (!chatId || !stopCapability.allowed) return;
    const targetId = chatId;
    try {
      await post("/conversations/" + targetId + "/stop", {});
    } catch (e: any) {
      if (activeChatIdRef.current === targetId) setError(captureServerError(e, 'command', {key: 'split.stopFailed'}));
    }
  }

  const messages = useMemo(
    () => (detail?.messages || []).filter((m: any) => m.status !== "commentary" || chat?.status === "running"),
    [detail?.messages, chat?.status],
  );

  const renderedMessages = useMemo(() => {
    const lanePres = resolveLanePresentation(chat, projects, directory, engineLabel(chat?.engine || "codex"));
    const assistantLabel = lanePres.displayName || engineLabel(chat?.engine || "codex");
    const recipientSlug = lanePres.slug || chat?.entity || "";
    const recipientAliases = lanePres.recipientAliases;
    const resolveAuthor = (raw: string, eid?: string) => resolvePeerDisplayName(raw, eid, projects, directory);
    const allMessages = detail?.messages || [];
    const turnAnchors = deferredTurnAnchors(messages);
    return messages.map((m: any) => {
      if (m.role === "system" && m.sidecarAudit?.auditId) {
        return <article key={m.id} data-message-id={m.id}><AuditCard value={m.sidecarAudit} chatId={chatId} post={post} /></article>;
      }
      if (m.role === "system" && m.workerBatch?.batchId) {
        return <article key={m.id} data-message-id={m.id}><WorkerBatchCard value={m.workerBatch} chatId={chatId} post={post} /></article>;
      }
      const presentation = messagePresentation(m, assistantLabel, recipientSlug, recipientAliases, { recipientEntityId: lanePres.entityId, resolveAuthor });
      return (
        <ChatMessageItem
          key={m.id}
          message={m}
          allMessages={allMessages}
          attachmentsMap={detail?.attachments}
          presentation={presentation}
          recipientSlug={recipientSlug}
          recipientAliases={recipientAliases}
          chatId={chatId}
          chatStatus={chat?.status}
          isSystem={presentation.kind === "system"}
          systemSource={"split:" + chatId}
          turnAnchor={turnAnchors.get(m.id)}
        />
      );
    });
  }, [messages, chat?.project, chat?.entity, chat?.entityId, chat?.engine, chat?.title, chat?.status, projects, directory, detail?.attachments, detail?.messages]);

  const switcherOptions = useMemo(
    () =>
      chats
        .filter((c) => c.id !== primaryChatId)
        .slice()
        .sort((a, b) => {
          const pa = projects.find((p) => p.id === a.project)?.name || a.project || "\uffff";
          const pb = projects.find((p) => p.id === b.project)?.name || b.project || "\uffff";
          return pa.localeCompare(pb) || (a.title || "").localeCompare(b.title || "");
        }),
    [chats, primaryChatId, projects],
  );

  const executionClock = useMemo(() => new ExecutionClock(detail?.clockSample), [detail?.clockSample]);
  const displayError = error;

  return (
    <section className="conversation-column split-pane" aria-label={`${t("header.splitView")}: ${chat?.title || t("app.title")}`}>
      <SplitPaneToolbar
        chatId={chatId}
        chat={chat}
        projects={projects}
        switcherOptions={switcherOptions}
        activity={activity}
        onWorkerJump={jumpToBatch}
        canStop={chat?.status === "running" && stopCapability.allowed}
        onSelectSecond={onSelectSecond}
        onStopChat={() => void stopChat()}
        onPromoteToPrimary={onPromoteToPrimary}
        onClose={onClose}
      />

      {displayError && (
        <div role="alert" className="alert split-pane-alert">
          <span>{displayError}</span>
          <button
            type="button"
            aria-label={t("split.dismissError")}
            onClick={() => {
              setError("");
              composerError(chatId, "");
            }}
          >
            ×
          </button>
        </div>
      )}

      <div
        className="messages"
        ref={scrollerRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickBottomRef.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
        }}
      >
        <div className="message-inner">
          {loading && !detail && <p className="muted">{t("split.loadingChat", { name: `${projectName ? `${projectName} / ` : ""}${chat?.title || t("app.title")}` })}</p>}
          {detail?.hasMore && (
            <button
              type="button"
              className="older"
              disabled={loadingOlder}
              onClick={() => void loadOlder()}
            >
              {loadingOlder ? t("common.loading") : t("messages.loadOlder")}
            </button>
          )}
          {renderedMessages}
          <PendingInputsSection
            pendingInputs={pendingInputs}
            chatId={chatId}
            messages={detail?.messages || []}
            hiddenPendingIds={hiddenPendingIds}
            onHide={hidePendingInput}
            onDiscard={discardPendingInput}
            onRevealHidden={revealHiddenPendingInputs}
          />
        </div>
      </div>
      <ScrollToBottomButton key={"stb:" + chatId} scrollerRef={scrollerRef} compact hasNewer={Boolean(detail?.hasNewer)} unreadCount={splitReadReceipts.unreadCount} onScrollToBottom={() => { stickBottomRef.current = true; if (detail?.hasNewer || windowRef.current.direction !== "tail") { windowRef.current = tailWindow(); refreshDetailRef.current(); } else scrollElementToBottom(scrollerRef.current); }} />
      {chat && (
        <WorkElapsed key={chatId} chat={chat} activity={activity} phase={networkPhase || (networkReady ? "ready" : "paused")}
          messages={detail?.messages || []} execution={detail?.execution} serverNow={detail?.serverNow} clock={executionClock}
          onProgress={() => (onOpenProgress ? onOpenProgress(chatId) : onPromoteToPrimary(chatId))} />
      )}
      <div className="composer-aux-stack">
        <BlockedChildDecisionsBar lane={session.boundCurrentSession?.laneView}
          project={chat?.project} post={post} onOpen={onSelectSecond} onRefresh={() => refreshDetailRef.current()} />
      </div>
      <ChatComposer
        currentExternalRun={session.isExternalRun}
        compact
        chatId={chatId}
        chatTitle={chat?.title}
        subscribeDraft={subscribeDraft}
        getDraft={getDraft}
        files={files}
        uploading={uploading}
        sending={sending}
        sendMode={sendMode}
        interruptsActiveTurn={chat?.status === "running" && chat?.engine !== "codex"}
        steersActiveTurn={chat?.status === "running" && chat?.engine === "codex"}
        sendAllowed={sendCapability.allowed}
        sendDeniedReason={sendCapability.reason}
        {...blockingComposerProps(session.blockingIncomingWork, onSelectSecond)}
        onEditDraft={editDraft}
        onEditFiles={editFiles}
        onRemoveFile={removeFile}
        onUpload={upload}
        onCancelUploads={() => cancelUploads(chatId)}
        onSendModeChange={setSendMode}
        onSend={send}
      />
    </section>
  );
});
