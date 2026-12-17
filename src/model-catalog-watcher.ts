/**
 * Lightweight debounced filesystem watcher for fast model-catalog invalidation:
 * - Watches `.codex/models_cache.json` (updated when Codex Desktop or external CLI refreshes models)
 * - Watches `engines/<engine>/current.json` pointer changes
 * - Watches default CLI binary parent dirs (e.g. `agy.exe`, `claude.exe`, `codex.exe`)
 *
 * Strictly best-effort and read-only: missing paths or OS watcher limits never throw,
 * all debounce timers are unref'd, and `dispose()` closes every handle cleanly on shutdown.
 */
import fs from 'node:fs';
import path from 'node:path';
import type {Config} from './config.ts';
import {defaultEngineExecutable, engineBaseDir, MANAGED_ENGINES} from './engine-versions.ts';
import {EngineAutoUpdater} from './engine-auto-update.ts';
import type {ManagerContext} from './manager-context.ts';
import type {Engine} from './types.ts';

export interface ModelCatalogWatcherOptions {
  cfg: Config;
  debounceMs?: number;
  isBlocked?: () => boolean;
  onEngineSignal: (engine: Engine, reason: string) => void;
}

export class ModelCatalogWatcher {
  private watchers: fs.FSWatcher[] = [];
  private debounceTimers = new Map<Engine, ReturnType<typeof setTimeout>>();
  private disposed = false;

  constructor(private opts: ModelCatalogWatcherOptions) {}

  start(): void {
    if (this.disposed || this.opts.cfg.testMode) return;
    const seen = new Set<string>();
    const watchFileInDir = (dir: string, engine: Engine, fileMatches: (name: string) => boolean, reason: string) => {
      if (!dir) return;
      const resolved = path.resolve(dir);
      const watchKey = `${engine}|${resolved.toLowerCase()}|${reason}`;
      if (seen.has(watchKey)) return;
      try {
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return;
        const w = fs.watch(resolved, {persistent: false}, (_eventType, filename) => {
          if (this.disposed) return;
          const name = typeof filename === 'string' ? filename : '';
          if (name && !fileMatches(name.toLowerCase())) return;
          this.schedule(engine, reason);
        });
        w.on('error', () => {});
        this.watchers.push(w);
        seen.add(watchKey);
      } catch {}
    };

    // 1. Codex desktop / external CLI models_cache.json in default ~/.codex
    if (this.opts.cfg.userRoot) {
      watchFileInDir(
        path.join(this.opts.cfg.userRoot, '.codex'),
        'codex',
        (name) => name === 'models_cache.json',
        'codex_models_cache',
      );
    }

    // 2. Versioned engine pointer directories (`engines/<engine>/current.json`)
    for (const engine of MANAGED_ENGINES) {
      watchFileInDir(
        engineBaseDir(this.opts.cfg, engine),
        engine,
        (name) => name === 'current.json',
        'engine_pointer',
      );
    }

    // 3. Default system executable parent directories (catches external auto-updates like `agy.exe`)
    for (const engine of MANAGED_ENGINES) {
      const exe = defaultEngineExecutable(this.opts.cfg, engine);
      if (!exe) continue;
      const exeName = path.basename(exe).toLowerCase();
      watchFileInDir(
        path.dirname(exe),
        engine,
        (name) => name === exeName,
        'system_executable',
      );
    }
  }

  private schedule(engine: Engine, reason: string): void {
    if (this.disposed || this.opts.isBlocked?.()) return;
    const prev = this.debounceTimers.get(engine);
    if (prev) clearTimeout(prev);
    const ms = Math.max(250, this.opts.debounceMs ?? 2500);
    const timer = setTimeout(() => {
      this.debounceTimers.delete(engine);
      if (this.disposed || this.opts.isBlocked?.()) return;
      try {
        this.opts.onEngineSignal(engine, reason);
      } catch {}
    }, ms);
    timer.unref?.();
    this.debounceTimers.set(engine, timer);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {}
    }
    this.watchers = [];
  }
}

export function attachManagerEngineAutomation(ctx: ManagerContext): {dispose: () => void} {
  const {cfg, store, lanes, state, liveModelCatalog, notify} = ctx;
  const updater = new EngineAutoUpdater({
    cfg,
    liveModelCatalog,
    allConversations: () => store.conversations(),
    inUseVersionsForEngine: (engine) => {
      const inUse = new Set<string>();
      for (const cid of lanes.agentIds()) {
        try {
          const conv = store.get(cid);
          if (conv.engine === engine && conv.engineReleaseId) inUse.add(conv.engineReleaseId);
        } catch {}
      }
      return inUse;
    },
    closeIdleAgentsForEngine: (engine) => ctx.pool.closeIdleAgentsForEngine(engine),
    isBlocked: () => state.shuttingDown || state.handoverFrozen || state.backupRunning,
    onStateChanged: () => notify('', false, true),
  });
  ctx.engineAutoUpdater = updater;

  const watcher = new ModelCatalogWatcher({
    cfg,
    isBlocked: () => state.shuttingDown || state.handoverFrozen,
    onEngineSignal: (engine, reason) => {
      liveModelCatalog.invalidateEngine(engine, {emit: false});
      if (reason === 'system_executable') {
        void updater.checkEngine(engine, {manual: false, skipNativeUpdate: true}).catch(() => {});
      }
      void liveModelCatalog.refreshEngineRepresentative(engine, () => store.conversations(), {force: true}).catch(() => {});
    },
  });

  const pollMs = cfg.modelCatalogPollIntervalMs ?? 15 * 60 * 1000;
  const pollTimer = setInterval(() => {
    if (state.shuttingDown || state.handoverFrozen) return;
    void liveModelCatalog.refreshAllRepresentatives(() => store.conversations(), {force: false}).catch(() => {});
  }, pollMs);
  pollTimer.unref();

  let warmupTimer: ReturnType<typeof setTimeout> | undefined;
  if (!cfg.testMode) {
    updater.start();
    watcher.start();
    warmupTimer = setTimeout(() => {
      warmupTimer = undefined;
      if (!state.shuttingDown && !state.handoverFrozen) {
        void liveModelCatalog.refreshAllRepresentatives(() => store.conversations(), {force: false}).catch(() => {});
      }
    }, 8000);
    warmupTimer.unref();
  }

  return {
    dispose: () => {
      clearInterval(pollTimer);
      if (warmupTimer) clearTimeout(warmupTimer);
      updater.dispose();
      watcher.dispose();
    },
  };
}
