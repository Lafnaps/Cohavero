import type {Store} from './store.ts';
import type {Conversation} from './types.ts';
import type {Work} from './workspace-mail.ts';

type ProgressTaskState = Pick<Work, 'id' | 'status' | 'createdAt' | 'updatedAt' | 'stages'>;
const identity = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const timestamp = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const states = new Set(['queued', 'dispatched', 'running', 'waiting_children', 'waiting_owner', 'completed', 'cancelled', 'uncertain']);

// Presentation only. Incoming work never becomes an owner task or active pointer.
// Query only this recipient's journal; older pages need the same durable snapshot.
export function progressTaskStates(store: Store, chat: Pick<Conversation, 'id' | 'entityId'>, owners: readonly Work[]): ProgressTaskState[] {
  const result: ProgressTaskState[] = owners.map(({id, status, createdAt, updatedAt, stages}) => ({id, status, createdAt, updatedAt, stages}));
  if (!identity(chat.id) || !identity(chat.entityId)) return result;
  const ids = new Set(result.map(task => task.id));
  const rows = store.db.prepare('SELECT id, source, intent_key, target, status, data FROM workspace_work WHERE target=? ORDER BY rowid').all(chat.entityId);
  for (const row of rows) {
    let work: any;
    try { work = JSON.parse(String(row.data)); } catch { continue; }
    const workStatus = String(row.status || '');
    if (!work || typeof work !== 'object' || Array.isArray(work) ||
      !identity(work.id) || work.id !== row.id || ids.has(work.id) ||
      !identity(work.from) || work.from !== row.source || work.from.startsWith('chat:') ||
      !identity(work.key) || work.key !== row.intent_key ||
      work.to !== chat.entityId || work.to !== row.target || work.conversationId !== chat.id ||
      !identity(work.messageId) || work.origin !== undefined || work.kind !== 'task' ||
      !states.has(workStatus) || (work.status !== undefined && work.status !== workStatus) ||
      !timestamp(work.createdAt) || !timestamp(work.updatedAt) || work.updatedAt < work.createdAt) continue;
    ids.add(work.id);
    // A report is a pending proposal until the durable Work itself completes.
    // Incoming stages are not inferred from reports, parent tasks or turn timing.
    result.push({id: work.id, status: workStatus as Work['status'], createdAt: work.createdAt, updatedAt: work.updatedAt});
  }
  return result;
}
