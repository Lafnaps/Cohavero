export interface WorkerContextInput {
  skills?: string[];
  kbRefs?: string[];
}

export function rejectContext(reason: string): never {
  throw Object.assign(Error('Worker context rejected: ' + reason), {status: 400, code: 'INVALID_WORKER_CONTEXT'});
}

const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?:\s*\.|$)/i;
const blocked = /^(?:\.env(?:\..*)?|auth\.json|\.credentials\.json|(?:options|base|cryptokeys)\.xml|.*\.(?:pem|key)|id_(?:rsa|ed25519).*)$/i;
export function checkContextPath(relative: string) {
  const segments = relative.split('/');
  if (relative.length > 512 || segments.length > 16 || segments.some(p =>
    !p || p.length > 255 || p.includes('..') || /[\\\x00-\x1f<>:"|?*]|[. ]$/.test(p) || reserved.test(p) || blocked.test(p))) {
    rejectContext('unsafe or restricted path');
  }
}

export function normalizeWorkerContext(raw: WorkerContextInput): WorkerContextInput {
  const result: WorkerContextInput = {};
  for (const key of ['skills', 'kbRefs'] as const) {
    const list = raw[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > (key === 'skills' ? 8 : 5) || (key === 'kbRefs' && !list.length))
      rejectContext('expected up to 8 skill names or 1 to 5 KB files');
    for (const name of list) {
      if (typeof name !== 'string') rejectContext('expected a string');
      if (key === 'kbRefs' && name.startsWith('@shared/') && name.split('/').length < 3)
        rejectContext('expected @shared/<topic>/<path>.md');
      checkContextPath(name);
      if (key === 'skills' ? name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) : !/\.md$/i.test(name))
        rejectContext('expected a skill name or a relative Markdown path');
    }
    if (new Set(list.map(s => s.toLowerCase())).size !== list.length) rejectContext('duplicate selection');
    if (list.length) result[key] = [...list];
  }
  return result;
}

// Match credentials, not the names of credential formats used in documentation.
const credential = /AKIA[0-9A-Z]{16}|BEGIN [A-Z0-9 ]*PRIVATE KEY|ghp_[A-Za-z0-9]{20,}|(?:^|[^a-z0-9])sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|\bBearer[ \t]+[A-Za-z0-9._-]{16,}/i;
const assignment = /(signature|secret|token|password|api[_-]?key|private[_-]?key)["']?[ \t]*([:=])[ \t]*["']?([^\s"'<>[\]`]+)/gi;
const placeholder = /^(?:\$\{|process\.env(?:\.|$)|os\.environ(?:\.|$)|(?:required|placeholder|redacted|null|undefined)[,;]?$)/i;

export function containsSensitiveText(text: string) {
  if (credential.test(text)) return true;
  for (const [, name, separator, value] of text.matchAll(assignment)) {
    if (placeholder.test(value)) continue;
    const signed = separator === '=' && /^(signature|apikey)$/i.test(name);
    if (value.length >= (signed ? 6 : 16)) return true;
  }
  return false;
}
