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
      checkContextPath(name);
      if (key === 'skills' ? name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) : !/\.md$/i.test(name))
        rejectContext('expected a skill name or a relative Markdown path');
    }
    if (new Set(list.map(s => s.toLowerCase())).size !== list.length) rejectContext('duplicate selection');
    if (list.length) result[key] = [...list];
  }
  return result;
}

export function containsSensitiveText(text: string) {
  return /AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY|(?:signature|apikey)\s*=|ghp_|(?:^|[^a-z0-9])sk-|AIza|\bBearer\s+\S+|(?:secret|token|password|api[_-]?key|private[_-]?key)["']?\s*[:=]\s*["']?[^\s"']{8,}/i.test(text);
}
