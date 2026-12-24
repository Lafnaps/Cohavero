import fs from 'node:fs';
import path from 'node:path';
import {assertNoReparseInChain} from './storage-routing.ts';
import {checkContextPath, containsSensitiveText, rejectContext} from './worker-context-input.ts';

export function checked(root: string, relative: string) {
  checkContextPath(relative);
  if (containsSensitiveText(relative)) rejectContext('sensitive filename');
  const target = path.resolve(root, relative);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) rejectContext('path outside selection');
  assertNoReparseInChain(target);
  return target;
}

export function readText(root: string, relative: string, limit: number) {
  const file = checked(root, relative);
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || st.size > limit) rejectContext('expected a regular file within the byte limit');
  const real = fs.realpathSync.native(file);
  const canonical = path.relative(fs.realpathSync.native(root), real);
  const requested = path.relative(root, file);
  if (!canonical || canonical === '..' || canonical.startsWith('..' + path.sep) || path.isAbsolute(canonical))
    rejectContext('path outside selection');
  const same = process.platform === 'win32' ? canonical.toLowerCase() === requested.toLowerCase() : canonical === requested;
  if (!same) rejectContext('noncanonical path');
  const bytes = fs.readFileSync(file);
  if (bytes.length > limit) rejectContext('file changed during selection');
  const text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
  if (text.includes('\0') || containsSensitiveText(text)) rejectContext('binary data or potential secret in selected material');
  return text;
}
