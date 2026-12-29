import type { DatabaseSync } from "node:sqlite";
import type { Store } from "./store.ts";
import type { WorkspaceMail } from "./workspace-mail.ts";
import type { EntitySpec, Profile } from "./types.ts";
import { SearchIndex } from "./search-index.ts";
import { UnreadTracker } from "./unread-tracker.ts";

export { publicMessage, transcriptMessage } from "./message-transcript-format.ts";
export { SearchIndex, UnreadTracker };

/**
 * Facade pairing two decoupled subsystems:
 * - `UnreadTracker`: durable result read/hold receipts in `ux_attention` updated immediately
 *   on write hooks, plus synchronous read-time projection of live `work`/`question`/`blocked`
 *   state (zero 30-second lag, zero hot-path `ux_insights_changes` triggers).
 * - `SearchIndex`: independent FTS5 projection (`ux_documents` / `ux_search`) synchronized
 *   incrementally on its own `searchDb` transaction without write-locking `workspace.sqlite`.
 */
export class WorkspaceInsights {
  readonly searchIndex: SearchIndex;
  readonly unreadTracker: UnreadTracker;
  onReceiptChanged?: () => void;
  private dirtyMessages = new Set<string>();
  private dirtyChats = new Set<string>();
  private dirtyWorks = new Set<string>();
  private unsubs: Array<() => void> = [];

  constructor(
    readonly store: Store,
    readonly mail: WorkspaceMail,
    readonly searchDatabasePath = "",
  ) {
    this.unreadTracker = new UnreadTracker(store, mail);
    this.searchIndex = new SearchIndex(store, searchDatabasePath);

    this.unsubs.push(
      store.onMutation((ev) => {
        if (ev.kind === "message") {
          this.dirtyMessages.add(ev.id);
          if (this.unreadTracker.syncMessageById(ev.id)) {
            this.onReceiptChanged?.();
          }
        } else {
          this.dirtyChats.add(ev.id);
        }
      }),
    );

    this.unsubs.push(
      mail.addWorkChangeListener((_chatIds, workId) => {
        if (!workId) return;
        this.dirtyWorks.add(workId);
        if (this.unreadTracker.syncWorkById(workId)) {
          this.onReceiptChanged?.();
        }
      }),
    );
  }

  get searchDb(): DatabaseSync {
    return this.searchIndex.searchDb;
  }

  get externalContentFts(): boolean {
    return this.searchIndex.externalContentFts;
  }

  get indexing(): boolean {
    return this.searchIndex.indexing;
  }

  set indexing(v: boolean) {
    this.searchIndex.indexing = v;
  }

  get indexErrors(): Record<string, string> {
    return this.searchIndex.indexErrors;
  }

  get indexWarnings(): Record<string, string> {
    return this.searchIndex.indexWarnings;
  }

  get canonicalSearch() {
    return this.searchIndex.canonicalSearch;
  }

  set canonicalSearch(v) {
    this.searchIndex.canonicalSearch = v;
  }

  setPendingRequestsProvider(provider: () => Map<string, any>) {
    this.unreadTracker.setPendingRequestsProvider(provider);
  }

  close() {
    for (const unsub of this.unsubs.splice(0)) unsub();
    this.searchIndex.close();
  }

  notice(topic: string, data: any, revision: unknown) {
    this.unreadTracker.notice(topic, data, revision);
  }

  acknowledge(
    items: { topic: string; seq: number }[],
    unread = false,
    automatic = false,
    clearReminders = false,
  ): number {
    return this.unreadTracker.acknowledge(items, unread, automatic, clearReminders);
  }

  document(id: string, data: any) {
    this.searchIndex.document(id, data);
  }

  /**
   * Synchronize only the FTS5 search index (`search-index.sqlite`), completely decoupled from
   * `ux_attention`. Never write-locks `workspace.sqlite` when using a separate search database.
   */
  syncSearch() {
    const hint = {
      messages: new Set(this.dirtyMessages),
      chats: new Set(this.dirtyChats),
      works: new Set(this.dirtyWorks),
    };
    this.dirtyMessages.clear();
    this.dirtyChats.clear();
    this.dirtyWorks.clear();
    try {
      this.searchIndex.syncFromStore(this.mail, hint);
    } catch (error) {
      for (const id of hint.messages) this.dirtyMessages.add(id);
      for (const id of hint.chats) this.dirtyChats.add(id);
      for (const id of hint.works) this.dirtyWorks.add(id);
      throw error;
    }
  }

  /**
   * Synchronizes durable result receipts (for callers/tests that mutated SQLite before hooks
   * or outside `Store`) and runs decoupled FTS5 synchronization.
   */
  sync(pendingRequests: Map<string, any>) {
    this.unreadTracker.setLastPendingRequests(pendingRequests);
    this.store.transaction(() => {
      for (const c of this.store.conversations()) {
        for (const m of this.store.messages(c.id)) {
          if (m.role === "assistant" && m.status === "completed" && m.authorKind === "primary") {
            this.unreadTracker.syncMessageAttention(m, c);
          }
        }
        this.unreadTracker.syncLegacyChatResult(c);
      }
      for (const w of this.mail.list()) {
        if (w.status === "completed" && !w.parent) {
          this.unreadTracker.syncWorkResultReceipt(w);
        }
      }
      this.unreadTracker.pruneStaleNotices();
    }, true);
    this.syncSearch();
  }

  captureLiveSnapshot(isConversationRuntimeBusy?: (cid: string) => boolean) {
    return this.unreadTracker.captureLiveSnapshot(isConversationRuntimeBusy);
  }

  liveStateSignature(isConversationRuntimeBusy?: (cid: string) => boolean) {
    return this.unreadTracker.liveStateSignature(isConversationRuntimeBusy);
  }

  attentionSummary(chat = "", from?: number, precomputedLive?: any[]) {
    return this.unreadTracker.attentionSummary(chat, from, undefined, precomputedLive);
  }

  attention(project = "") {
    return this.unreadTracker.attention(project);
  }

  attentionPage(options: { project?: string; kind?: string; limit?: number; beforeSeq?: number; cursor?: string } = {}) {
    return this.unreadTracker.attentionPage(options);
  }

  search(query: string, filters: Record<string, string> = {}) {
    return this.searchIndex
      ? this.searchIndex.search(query, filters)
      : SearchIndex.prototype.search.call(this, query, filters);
  }

  searchPage(query: string, filters: Record<string, string> = {}) {
    return this.searchIndex
      ? this.searchIndex.searchPage(query, filters)
      : SearchIndex.prototype.searchPage.call(this, query, filters);
  }

  context(id: string, radius = 5) {
    return this.searchIndex
      ? this.searchIndex.context(id, radius)
      : SearchIndex.prototype.context.call(this, id, radius);
  }

  entry(id: string) {
    return this.searchIndex
      ? this.searchIndex.entry(id)
      : SearchIndex.prototype.entry.call(this, id);
  }

  searchProjectionStatus() {
    return this.searchIndex.searchProjectionStatus();
  }

  async indexNative(specs: EntitySpec[], allProfiles?: Profile[] | (() => Profile[])) {
    return this.searchIndex.indexNative(specs, allProfiles);
  }
}
