import path from 'node:path';
import {spawn} from 'node:child_process';
import {childEnv, type Config} from './config.ts';
import {guardPostExitPipeClose, killProcessTree} from './process-lifecycle.ts';
import type {Profile} from './types.ts';
import type {Capacity, QuotaWindow} from './capacity.ts';
import {accountRpc} from './account-rpc.ts';

export function parseGeminiUsagePayload(rawText: string, now = Date.now()): QuotaWindow[] {
  const trimmed = String(rawText || '').trim();
  const start = trimmed.indexOf('{');
  if (start < 0) throw Error('Gemini /usage returned non-JSON output');
  const payload = JSON.parse(trimmed.slice(start));
  if (payload?.status !== 'SUCCESS' || payload?.command?.name !== 'usage') {
    throw Error('Gemini /usage returned unexpected status or command');
  }
  if (payload.num_turns != null && Number(payload.num_turns) !== 0) {
    throw Error('Gemini /usage unexpectedly ran a model turn');
  }
  const groups = Array.isArray(payload?.command?.data?.groups) ? payload.command.data.groups : [];
  const windows: QuotaWindow[] = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue;
    const groupName = String(group.name || '');
    for (const b of Array.isArray(group.buckets) ? group.buckets : []) {
      if (!b || typeof b !== 'object') continue;
      const frac = Number(b.remaining_fraction);
      if (!Number.isFinite(frac)) continue;
      const clampedRem = Math.min(1, Math.max(0, frac));
      const used = Math.round((1 - clampedRem) * 10000) / 100;
      const rawId = String(b.id || '');
      const bucket = /^3p[-_]/i.test(rawId) || /Claude|GPT|3p/i.test(groupName)
        ? 'gemini_3p'
        : /^gemini[-_]/i.test(rawId) || /Gemini/i.test(groupName)
          ? 'gemini'
          : (rawId.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_|_$/g, '') || 'gemini');
      const rawWin = String(b.window || '').toLowerCase();
      const windowName = rawWin === '5h' || rawWin === 'five_hour'
        ? 'five_hour'
        : rawWin === 'weekly' || rawWin === 'seven_day'
          ? 'seven_day'
          : (rawWin.replace(/[^a-z0-9_]+/g, '_').replace(/^_|_$/g, '') || 'unknown');
      const duration = windowName === 'five_hour' ? 300 : windowName === 'seven_day' ? 10080 : null;
      const parsedReset = typeof b.reset_time === 'string' && b.reset_time ? Date.parse(b.reset_time) : NaN;
      const resetAt = Number.isFinite(parsedReset) && parsedReset > 0 ? parsedReset : null;
      windows.push({
        key: JSON.stringify([bucket, windowName, 'none', '']),
        bucket,
        window: windowName,
        scopeType: 'none',
        scope: '',
        used,
        duration,
        resetAt,
        observedAt: now,
        source: 'agy-cli',
        stale: false,
      });
    }
  }
  return windows;
}

function isDefaultGeminiProfilePath(cfg: Config, p: Profile): boolean {
  const userRoot = cfg.userRoot || process.env.USERPROFILE || '';
  if (!userRoot || !p.path) return false;
  const expected = path.resolve(userRoot, '.gemini');
  const actual = path.resolve(p.path);
  return process.platform === 'win32'
    ? expected.toLowerCase() === actual.toLowerCase()
    : expected === actual;
}

function readGeminiQuotaDefault(cfg: Config, p: Profile, timeoutMs = 18000): Promise<QuotaWindow[]> {
  if (!cfg.gemini || !isDefaultGeminiProfilePath(cfg, p)) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    const child = spawn(
      cfg.gemini!,
      ['--print', '/usage', '--output-format', 'json', '--print-timeout', '14s'],
      {env: childEnv(cfg), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']},
    );
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let problem: Error | undefined;
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pipeGuard.dispose();
      if (problem) return reject(problem);
      if (code !== 0) return reject(Error(`Gemini /usage exited ${code}: ${stderr.trim().slice(0, 160)}`));
      try {
        resolve(parseGeminiUsagePayload(stdout, Date.now()));
      } catch (err) {
        reject(err as Error);
      }
    };
    const pipeGuard = guardPostExitPipeClose(child, {
      graceMs: 500,
      onForcedClose: (code) => finish(code),
      onUnconfirmedExit: () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(problem ?? Error('Gemini quota process termination could not be confirmed'));
      },
    });
    const fail = (message: string) => {
      problem ??= Error(message);
      pipeGuard.onTeardown(killProcessTree(child));
    };
    const timer = setTimeout(() => fail('Gemini quota poll timed out'), timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > 256 * 1024) fail('Gemini quota output exceeded limit');
      else stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 2048) stderr += chunk.toString('utf8');
    });
    child.once('error', (err) => { problem = err; });
    child.once('close', (code) => finish(code));
  });
}

// Account-only reads; never create a model turn, refresh credentials, or consume a reset.
export class QuotaRefresh {
  accepting = true;
  busy = new Map<string, Promise<boolean>>();
  private attempts = new Map<string, number>();
  private customGeminiReader: boolean;
  private readGemini: (p: Profile) => Promise<QuotaWindow[]>;
  constructor(
    private cfg: Config,
    private capacity: Capacity,
    private connect = (p: Profile) => accountRpc(cfg, p),
    readGemini?: (p: Profile) => Promise<QuotaWindow[]>,
  ) {
    this.customGeminiReader = typeof readGemini === 'function';
    this.readGemini = readGemini || ((p: Profile) => readGeminiQuotaDefault(cfg, p));
  }
  refresh(p: Profile): Promise<boolean> {
    const pending = this.busy.get(p.id);
    if (pending) return pending;
    if (!this.accepting || this.cfg.testMode || p.local) return Promise.resolve(false);
    const canCodex = p.engine === 'codex' && p.hasLogin;
    const canGemini = p.engine === 'gemini' && (Boolean(this.cfg.gemini) || this.customGeminiReader);
    if (!canCodex && !canGemini) return Promise.resolve(false);
    if (Date.now() - (this.attempts.get(p.id) || 0) < 60000) return Promise.resolve(false);
    this.attempts.set(p.id, Date.now());
    const read = (async () => {
      if (p.engine === 'gemini') {
        const windows = await this.readGemini(p);
        if (!windows.length) return false;
        this.capacity.observeWindows(p.id, windows);
        return true;
      }
      let rpc: Awaited<ReturnType<typeof accountRpc>> | undefined;
      try {
        rpc = await this.connect(p);
        this.capacity.observe(p.id, await rpc.call('account/rateLimits/read'));
        return true;
      } finally {
        rpc?.close();
      }
    })().finally(() => this.busy.delete(p.id));
    this.busy.set(p.id, read);
    return read;
  }
}
