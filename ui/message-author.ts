import { getActiveI18n, type I18nContextValue } from './i18n/index.ts';

type DisplayMessage = {
  role: string;
  text: string;
  sender?: string;
  recipient?: string;
  senderEntityId?: string;
  recipientEntityId?: string;
  originCode?: string;
  selfContinue?: { kind?: string } | null;
  taskDispatch?: unknown;
};

export interface MessagePresentationOptions {
  recipientEntityId?: string | null;
  resolveAuthor?: (rawAddress: string, entityId?: string) => string | null;
  t?: I18nContextValue['t'];
}

const UUID_PREFIX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/(.+)$/i;

const SERVICE_SENDER_PREFIX = /^AgentWorkspace(?:\s*·\s*(.+))?$/i;

function serviceAuthorFromCode(code: string, t: I18nContextValue['t']): string | null {
  switch (code) {
    case 'owner_continuation':
      return t('author.systemContinue');
    case 'task_continuation':
      return t('author.systemTask');
    case 'handover_continuation':
      return t('author.systemHandover');
    case 'update_continuation':
      return t('author.systemDetail', { detail: 'update' });
    case 'audit_continuation':
      return t('author.systemDetail', { detail: 'audit' });
    case 'worker_continuation':
      return t('author.systemDetail', { detail: t('workers.label') });
    case 'acceptance_continuation':
      return t('author.systemDetail', { detail: 'acceptance' });
    default:
      return null;
  }
}

export function serviceAuthorLabel(message: DisplayMessage, t: I18nContextValue['t']): string | null {
  if (typeof message.originCode === 'string' && message.originCode) {
    const byCode = serviceAuthorFromCode(message.originCode, t);
    if (byCode) return byCode;
  }
  if (message.selfContinue) {
    return message.selfContinue.kind === 'handover_resume'
      ? t('author.systemHandover')
      : message.selfContinue.kind === 'audit_resume'
        ? t('author.systemDetail', { detail: 'audit' })
        : message.selfContinue.kind === 'worker_resume'
          ? t('author.systemDetail', { detail: t('workers.label') })
          : t('author.systemContinue');
  }
  if (message.taskDispatch) {
    return t('author.systemTask');
  }
  const sender = typeof message.sender === 'string' ? message.sender.trim() : '';
  if (sender) {
    const match = sender.match(SERVICE_SENDER_PREFIX);
    if (match) {
      const detail = (match[1] || '').trim();
      const low = detail.toLowerCase();
      if (low === 'continuation') return t('author.systemContinue');
      if (low === 'task') return t('author.systemTask');
      if (low === 'handover') return t('author.systemHandover');
      return detail ? t('author.systemDetail', { detail }) : t('author.system');
    }
  }
  return null;
}

function cleanEntityAddress(value?: string) {
  if (!value) return '';
  const match = value.match(UUID_PREFIX);
  return match ? match[1] : value;
}

function entityLeaf(value?: string) {
  if (!value) return '';
  const slash = value.lastIndexOf('/');
  return slash >= 0 ? value.slice(slash + 1) : value;
}

// Presentation only: transport roles and the original message stay unchanged.
export function messagePresentation(
  message: DisplayMessage,
  assistant: string,
  recipient = '',
  recipientAliases: string[] = [],
  options?: MessagePresentationOptions,
) {
  const t = options?.t ?? getActiveI18n().t;
  if (message.role === 'assistant')
    return { author: assistant, kind: 'assistant' };
  if (message.role === 'user' || message.role === 'system') {
    const serviceAuthor = serviceAuthorLabel(message, t);
    if (serviceAuthor) {
      return { author: serviceAuthor, kind: 'system' };
    }
    const envelope = message.text.match(
      /^\[[^\]\r\n]{1,80} mail [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\]\r?\nFrom: ([^;\r\n]{1,120}); to: ([^;\r\n]{1,120}); type: (?:task|reply|note);/i,
    );
    const rawSender = message.sender || envelope?.[1];
    const to = (message.recipient || envelope?.[2] || '').trim();
    const cleanRecipient = recipient.trim();
    const fullAliases = new Set(
      [
        ...(cleanRecipient.includes('/') ? [cleanRecipient] : []),
        ...recipientAliases.map((a) => a.trim()).filter((a) => a.includes('/')),
      ].map((a) => a.toLowerCase()),
    );
    const leafAliases = new Set(
      [
        ...(cleanRecipient ? [entityLeaf(cleanRecipient)] : []),
        ...recipientAliases.map((a) => a.trim()).filter((a) => a && !a.includes('/')),
      ]
        .filter(Boolean)
        .map((a) => a.toLowerCase()),
    );
    const toHasProject = to.includes('/');
    let recipientMatches = false;
    const expectedRecipientId = options?.recipientEntityId?.trim().toLowerCase() || '';
    const msgRecipientId = message.recipientEntityId?.trim().toLowerCase() || '';
    if (expectedRecipientId && msgRecipientId) {
      recipientMatches = expectedRecipientId === msgRecipientId;
    } else if (!cleanRecipient && fullAliases.size === 0 && leafAliases.size === 0) {
      recipientMatches = true;
    } else if (!to) {
      // System notices without an explicit recipient must keep kind="system" so long collapsible cards stay intact.
      recipientMatches = false;
    } else if (toHasProject) {
      if (fullAliases.size > 0) {
        // When the current pane has known project context, require exact project/entity match
        // (by project ID or project display name) so another project's same-named entity never matches.
        recipientMatches = fullAliases.has(to.toLowerCase());
      } else {
        // Legacy caller with only entity name (no project context): allow exact or UUID-prefix match only.
        recipientMatches =
          to.toLowerCase() === cleanRecipient.toLowerCase() ||
          cleanEntityAddress(to).toLowerCase() === cleanRecipient.toLowerCase();
      }
    } else {
      // Short recipient address without project prefix: match against entity leaf or preserved slug aliases.
      recipientMatches = leafAliases.has(to.toLowerCase());
    }
    if (rawSender && recipientMatches) {
      const resolved = options?.resolveAuthor?.(rawSender, message.senderEntityId);
      return { author: resolved || cleanEntityAddress(rawSender), kind: 'peer' };
    }
  }
  return {
    author: message.role === 'user' ? t('author.you') : t('author.system'),
    kind: message.role,
  };
}
