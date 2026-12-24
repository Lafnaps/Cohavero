import fs from 'node:fs';
import path from 'node:path';
import type {Config} from './config.ts';
import type {Conversation, Engine} from './types.ts';
import {entities} from './catalog.ts';
import {ProjectManifestError} from './harness-runtime/project-manifest.ts';
import {findEntitySpec} from './lane-identity.ts';
import {assertNoReparseInChain} from './storage-routing.ts';
import {resolveWorkerHarness} from './harness-v2/resolver.ts';
import {checked, readText} from './context-file.ts';
import {contentHash, validateSharedKbTopic, vaultSharedKbRoot} from './harness-v2/storage.ts';
import {containsSensitiveText, normalizeWorkerContext, rejectContext, type WorkerContextInput} from './worker-context-input.ts';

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
      let root = path.join(selected.projectRoot, 'KB');
      let relative = file;
      let title = `KB/${file}`;
      if (file.startsWith('@shared/')) {
        const [, topic, ...rest] = file.split('/');
        if (validateSharedKbTopic(topic) !== topic || !rest.length) rejectContext('invalid shared KB reference');
        const subscribed = selected.sharedKbTopics.some(t => process.platform === 'win32'
          ? t.toLowerCase() === topic.toLowerCase() : t === topic);
        if (!subscribed) rejectContext('shared KB topic is not enabled for this project');
        root = path.join(vaultSharedKbRoot(cfg), topic);
        assertNoReparseInChain(root);
        relative = rest.join('/');
        title = `Shared KB (${file})`;
      }
      const body = readText(root, relative, kbBytes);
      kbBytes -= Buffer.byteLength(body);
      blocks.push(`## ${title}\n${body}`);
    }

    const copies = new Map<string, string>();
    let skillBytes = 12_288;
    let companionBytes = 16_384;
    let entries = 0;
    for (const skill of selected.skills) {
      if (contentHash(readText(skill.skillDir, 'SKILL.md', 256 * 1024)) !== skill.hash) rejectContext('skill changed during selection');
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
