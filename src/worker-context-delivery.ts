import fs from 'node:fs';
import path from 'node:path';
import type {Config} from './config.ts';
import type {Conversation, Engine} from './types.ts';
import {entities} from './catalog.ts';
import {ProjectManifestError} from './harness-runtime/project-manifest.ts';
import {findEntitySpec} from './lane-identity.ts';
import {assertNoReparseInChain} from './storage-routing.ts';
import {resolveWorkerHarness} from './harness-v2/resolver.ts';
import {contentHash} from './harness-v2/storage.ts';
import {checkContextPath, containsSensitiveText, normalizeWorkerContext, rejectContext, type WorkerContextInput} from './worker-context-input.ts';

function checked(root: string, relative: string) {
  checkContextPath(relative);
  if (containsSensitiveText(relative)) rejectContext('sensitive filename');
  const target = path.resolve(root, relative);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) rejectContext('path outside selection');
  assertNoReparseInChain(target);
  return target;
}

function readText(root: string, relative: string, limit: number, expectedHash?: string) {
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
  if (bytes.length > limit || (expectedHash && contentHash(bytes) !== expectedHash)) rejectContext('file changed during selection');
  const text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
  if (text.includes('\0') || containsSensitiveText(text)) rejectContext('binary data or potential secret in selected material');
  return text;
}

export function collectWorkerContext(cfg: Config, chat: Conversation, engine: Engine, input: WorkerContextInput, scratch?: string) {
  const {skills, kbRefs} = normalizeWorkerContext(input);
  const explicit = !!(skills || kbRefs);
  try {
    const spec = chat.project && chat.entity && cfg.projects && findEntitySpec(entities(cfg, undefined, chat.project), chat);
    if (!spec || spec.project !== chat.project) {
      if (explicit) rejectContext('no matching caller charter');
      return '';
    }
    const selected = resolveWorkerHarness(cfg, spec, engine, skills ?? []);
    const blocks: string[] = selected.rules ? [selected.rules] : [];
    let kbBytes = 16_384;
    for (const file of kbRefs ?? []) {
      const body = readText(path.join(selected.projectRoot, 'KB'), file, kbBytes);
      kbBytes -= Buffer.byteLength(body);
      blocks.push(`## KB/${file}\n${body}`);
    }

    const copies = new Map<string, string>();
    let skillBytes = 12_288;
    let companionBytes = 16_384;
    let entries = 0;
    for (const skill of selected.skills) {
      readText(skill.skillDir, 'SKILL.md', 256 * 1024, skill.hash);
      skillBytes -= Buffer.byteLength(skill.body);
      if (skillBytes < 0) rejectContext('skill bodies exceed 12288 bytes');
      blocks.push(`## Skill: ${skill.name}\n${skill.body}`);
      function visit(relative: string) {
        if (++entries > 128) rejectContext('too many companion entries');
        const target = checked(skill.skillDir, relative);
        const st = fs.lstatSync(target, {throwIfNoEntry: false});
        if (!st) return;
        if (st.isDirectory()) {
          for (const name of fs.readdirSync(target).sort()) visit(relative + '/' + name);
          return;
        }
        const body = readText(skill.skillDir, relative, companionBytes);
        companionBytes -= Buffer.byteLength(body);
        const dest = skill.name + '/' + relative;
        copies.set(dest, body);
        // Codex --add-dir grants write access. Use bounded text for read-only engines.
        blocks.push(`## Reference (read only): ${dest}\n${body}`);
      }
      visit('references');
      visit('scripts');
    }
    if (blocks.some(containsSensitiveText)) rejectContext('potential secret in context');
    // Validate the entire selection before creating any files. Never expose a Vault root.
    if (scratch && copies.size) {
      const stage = checked(scratch, 'staged-skills');
      fs.mkdirSync(stage);
      for (const [name, body] of copies) {
        const file = checked(stage, name);
        fs.mkdirSync(path.dirname(file), {recursive: true});
        assertNoReparseInChain(file);
        fs.writeFileSync(file, body, {flag: 'wx', mode: 0o400});
        fs.chmodSync(file, 0o400);
      }
    }
    return blocks.length ? '\n\n' + blocks.join('\n\n') : '';
  } catch (error: any) {
    if (!explicit && error instanceof ProjectManifestError &&
        (error.code === 'project_missing' || error.code === 'project_invalid')) return '';
    if (error?.code === 'INVALID_WORKER_CONTEXT') throw error;
    rejectContext('unavailable selection, unsafe link or invalid policy');
  }
}
