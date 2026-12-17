import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  CUSTOM_MODEL_SENTINEL,
  buildModelPickerOptions,
  resolveModelSelectValue,
} from '../ui/model-picker-options.ts';
import {handleManagerReadRoute} from '../src/manager-read-routes.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import {LiveModelCatalogService} from '../src/live-model-catalog.ts';
import {GeminiCliCatalogReader} from '../src/gemini-cli-catalog.ts';

test('G121-1: buildModelPickerOptions prioritizes live models, isolates local profiles from cloud fallbacks, and resolves select value cleanly', () => {
  const liveCodex = buildModelPickerOptions({
    engine: 'codex',
    local: false,
    liveModels: [
      {id: 'gpt-5.4', displayName: 'GPT-5.4'},
      {id: 'gpt-5.4-mini', displayName: 'gpt-5.4-mini'},
    ],
    profileModel: 'gpt-5.4',
  });
  assert.deepEqual(
    liveCodex.map((o) => [o.id, o.label]),
    [
      ['gpt-5.4', 'GPT-5.4'],
      ['gpt-5.4-mini', 'gpt-5.4-mini'],
    ],
  );
  assert.equal(liveCodex.some((o) => o.id === 'gpt-6.2-astra'), false);

  const collidingLabels = buildModelPickerOptions({
    engine: 'codex',
    local: false,
    liveModels: [
      {id: 'gpt-5.4', displayName: 'GPT-5.4'},
      {id: 'gpt-5.4-preview', displayName: 'GPT-5.4'},
      {id: 'gpt-6-astra', displayName: 'GPT-6 Astra'},
    ],
  });
  assert.deepEqual(
    collidingLabels.map((o) => [o.id, o.label]),
    [
      ['gpt-5.4', 'GPT-5.4'],
      ['gpt-5.4-preview', 'GPT-5.4 (gpt-5.4-preview)'],
      ['gpt-6-astra', 'GPT-6 Astra'],
    ],
  );

  const localOnly = buildModelPickerOptions({
    engine: 'codex',
    local: true,
    liveModels: [],
    profileModel: 'qwen2.5-coder:32b',
  });
  assert.deepEqual(localOnly.map((o) => o.id), ['qwen2.5-coder:32b']);
  assert.equal(localOnly.some((o) => o.id.startsWith('gpt-')), false);

  const cloudFallback = buildModelPickerOptions({
    engine: 'claude',
    local: false,
    liveModels: [],
    profileModel: 'claude-sonnet-4-6',
  });
  assert.ok(cloudFallback.some((o) => o.id === 'claude-opus-4-6'));
  assert.ok(cloudFallback.some((o) => o.id === 'claude-sonnet-4-6'));

  assert.equal(
    resolveModelSelectValue({model: '', options: liveCodex, customMode: false, allowProfileDefault: true}),
    '',
  );
  assert.equal(
    resolveModelSelectValue({model: 'gpt-5.4', options: liveCodex, customMode: false, allowProfileDefault: true}),
    'gpt-5.4',
  );
  assert.equal(
    resolveModelSelectValue({model: 'custom-model-x', options: liveCodex, customMode: false, allowProfileDefault: true}),
    CUSTOM_MODEL_SENTINEL,
  );
  assert.equal(
    resolveModelSelectValue({model: 'gpt-5.4', options: liveCodex, customMode: true, allowProfileDefault: true}),
    CUSTOM_MODEL_SENTINEL,
  );
});

test('G121-2: real HTTP GET /api/model-catalog enforces Cache-Control: no-store (even on conditional GET), isolates broken Gemini config from Codex, and returns explicit fallback+warning on source failure', async () => {
  const tmpUserRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'g121-http-catalog-'));
  const codexDir = path.join(tmpUserRoot, '.codex-work');
  const gemDir = path.join(tmpUserRoot, '.gemini');
  fs.mkdirSync(codexDir, {recursive: true});
  fs.mkdirSync(gemDir, {recursive: true});
  fs.writeFileSync(path.join(codexDir, 'auth.json'), JSON.stringify({tokens: {access_token: 'fake'}}));
  fs.writeFileSync(path.join(codexDir, 'config.toml'), 'model = "gpt-5.4"\n');

  // Intentionally broken Gemini executable path (P2-3: must NOT break Codex!)
  const cfg: any = {
    userRoot: tmpUserRoot,
    runtime: path.join(tmpUserRoot, 'state'),
    cache: path.join(tmpUserRoot, 'cache'),
    work: tmpUserRoot,
    codex: 'codex',
    claude: '',
    gemini: path.join(tmpUserRoot, 'missing-agy.exe'),
    geminiProfiles: [{id: '.gemini', path: gemDir, appDataDir: 'antigravity-cli', model: 'gemini-4-neon', effort: 'low'}],
    testMode: false,
  };
  fs.mkdirSync(cfg.runtime, {recursive: true});
  fs.mkdirSync(cfg.cache, {recursive: true});

  let failNext = false;
  const fakeCatalogService: any = {
    async readForEngineProfile(engine: string, profileId: string) {
      if (failNext) throw new Error('Codex CLI timeout');
      return {
        version: 1,
        engine,
        profile: profileId,
        local: false,
        observedAt: '2026-11-25T13:00:00.000Z',
        source: 'codex_app_server',
        models: [
          {id: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', speedTiers: []},
          {id: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', speedTiers: []},
        ],
        supportsSpeed: false,
      };
    },
  };
  const deps = createTestManagerContext({
    cfg,
    store: {conversations: () => []} as any,
    liveModelCatalog: fakeCatalogService as any,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const parts = url.pathname.split('/').filter(Boolean);
    const handled = await handleManagerReadRoute(req, res, url, parts, deps);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    // 1. Invalid engine -> 400 + Cache-Control: no-store
    const r400 = await fetch(`${base}/api/model-catalog?engine=unknown`);
    assert.equal(r400.status, 400);
    assert.equal(r400.headers.get('cache-control'), 'no-store');

    // 2. Missing profile -> 404 + Cache-Control: no-store
    const r404 = await fetch(`${base}/api/model-catalog?engine=codex&profile=.codex-missing`);
    assert.equal(r404.status, 404);
    assert.equal(r404.headers.get('cache-control'), 'no-store');

    // 3. P2-3 + P2-1: Broken Gemini EXE does NOT break Codex; 200 has Cache-Control: no-store and no ETag
    const r200 = await fetch(`${base}/api/model-catalog?engine=codex&profile=.codex-work`);
    assert.equal(r200.status, 200);
    assert.equal(r200.headers.get('cache-control'), 'no-store');
    assert.equal(r200.headers.get('etag'), null);
    const b200: any = await r200.json();
    assert.equal(b200.catalog.source, 'codex_app_server');
    assert.deepEqual(b200.catalog.models.map((m: any) => m.id), ['gpt-5.4', 'gpt-5.3-codex']);

    // 4. P2-1: Conditional GET with If-None-Match: "*" still gets 200 + Cache-Control: no-store (never 304 private, no-cache!)
    const rCond = await fetch(`${base}/api/model-catalog?engine=codex&profile=.codex-work`, {
      headers: {'If-None-Match': '*'},
    });
    assert.equal(rCond.status, 200);
    assert.equal(rCond.headers.get('cache-control'), 'no-store');
    assert.equal(rCond.headers.get('etag'), null);

    // 5. P2-3: Requesting registered Gemini when Gemini EXE is missing -> 200 fallback + warning (not uncaught 400)
    const rGemBroken = await fetch(`${base}/api/model-catalog?engine=gemini&profile=.gemini`);
    assert.equal(rGemBroken.status, 200);
    assert.equal(rGemBroken.headers.get('cache-control'), 'no-store');
    const bGem: any = await rGemBroken.json();
    assert.equal(bGem.catalog.source, 'fallback');
    assert.equal(bGem.catalog.profile, '.gemini');
    assert.ok(typeof bGem.warning === 'string' && bGem.warning.length > 0);

    // 5b. P2-3: Unregistered Gemini profile ID MUST still return 404 when Gemini EXE is missing or unset
    const rGemUnknown = await fetch(`${base}/api/model-catalog?engine=gemini&profile=.gemini-not-enrolled`);
    assert.equal(rGemUnknown.status, 404);
    assert.equal(rGemUnknown.headers.get('cache-control'), 'no-store');
    cfg.gemini = '';
    const rGemUnsetUnknown = await fetch(`${base}/api/model-catalog?engine=gemini&profile=.gemini-not-enrolled`);
    assert.equal(rGemUnsetUnknown.status, 404);
    assert.equal(rGemUnsetUnknown.headers.get('cache-control'), 'no-store');
    const rGemUnsetRegistered = await fetch(`${base}/api/model-catalog?engine=gemini&profile=.gemini`);
    assert.equal(rGemUnsetRegistered.status, 200);
    assert.equal((await rGemUnsetRegistered.json() as any).catalog.source, 'fallback');

    // 6. Probe failure -> 200 fallback + warning + Cache-Control: no-store
    failNext = true;
    const rFail = await fetch(`${base}/api/model-catalog?engine=codex&profile=.codex-work`);
    assert.equal(rFail.status, 200);
    assert.equal(rFail.headers.get('cache-control'), 'no-store');
    const bFail: any = await rFail.json();
    assert.equal(bFail.catalog.source, 'fallback');
    assert.equal(bFail.warning, 'Codex CLI timeout');
  } finally {
    server.close();
    fs.rmSync(tmpUserRoot, {recursive: true, force: true});
  }
});

test('G121-3: P2-2 & P1-1: LiveModelCatalogService marks HTTP 503 local, missing Claude CLI, and failed Gemini CLI as fallback+warning without caching; GeminiCliCatalogReader isolates HOME/USERPROFILE in disposable scratch dir', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'g121-live-svc-'));
  const runtimeDir = path.join(tmpRoot, 'state');
  const cacheDir = path.join(tmpRoot, 'cache');
  const localProfileDir = path.join(tmpRoot, '.codex-local-lm');
  const gemDir = path.join(tmpRoot, '.gemini');
  const fakeGemExe = path.join(tmpRoot, 'fake-agy.exe');
  fs.mkdirSync(runtimeDir, {recursive: true});
  fs.mkdirSync(cacheDir, {recursive: true});
  fs.mkdirSync(localProfileDir, {recursive: true});
  fs.mkdirSync(gemDir, {recursive: true});
  fs.writeFileSync(fakeGemExe, 'stub');

  // Local HTTP server that returns 503 on /models
  const failingLocal = http.createServer((_req, res) => {
    res.writeHead(503, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({error: 'model server down'}));
  });
  await new Promise<void>((r) => failingLocal.listen(0, '127.0.0.1', () => r()));
  const localPort = (failingLocal.address() as any).port;

  fs.writeFileSync(
    path.join(runtimeDir, 'model-connections.json'),
    JSON.stringify([
      {
        id: 'lm',
        label: 'Local LM',
        baseUrl: `http://127.0.0.1:${localPort}/v1`,
        model: 'qwen2.5-coder:32b',
        contextWindow: 32768,
        profile: '.codex-local-lm',
        configHash: 'h1',
      },
    ]),
  );

  const cfg: any = {
    userRoot: tmpRoot,
    runtime: runtimeDir,
    cache: cacheDir,
    work: tmpRoot,
    codex: '',
    claude: '',
    gemini: fakeGemExe,
    geminiProfiles: [{id: '.gemini', path: gemDir, appDataDir: 'antigravity-cli', model: 'gemini-4-neon', effort: 'low'}],
    testMode: false,
  };

  try {
    // 1. P2-2: Local Codex HTTP 503 -> source: 'fallback' + warning (NOT codex_local_http!)
    const svc = new LiveModelCatalogService(cfg, {
      async read() { throw new Error('Gemini CLI crashed'); },
    } as any);
    const localCat = await svc.readForEngineProfile('codex', '.codex-local-lm', []);
    assert.equal(localCat.source, 'fallback');
    assert.ok(localCat.warning && localCat.warning.length > 0);
    assert.deepEqual(localCat.models.map((m) => m.id), ['qwen2.5-coder:32b']);

    // 2. P2-2: Missing Claude CLI -> source: 'fallback' + warning
    const claudeCat = await svc.readForEngineProfile('claude', '.claude-work', []);
    assert.equal(claudeCat.source, 'fallback');
    assert.ok(claudeCat.warning && claudeCat.warning.length > 0);

    // 3. P2-2: Failed Gemini CLI -> source: 'fallback' + warning (NOT gemini_cli_and_acp!) and NOT cached
    const gemCat = await svc.readForEngineProfile('gemini', '.gemini', []);
    assert.equal(gemCat.source, 'fallback');
    assert.equal(gemCat.warning, 'Gemini CLI crashed');

    // 4. P1-1 & P2-2: GeminiCliCatalogReader isolates scratch HOME, clears failure/cache on refresh=1, and evicts stale cache on refresh failure
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    let scratchExistedDuringRun = false;
    let gemCalls = 0;
    let gemMode: 'fail' | 'empty' | 'modelA' | 'modelB' = 'fail';
    const reader = new GeminiCliCatalogReader(
      cfg,
      {
        now: Date.now,
        spawn: ((_cmd: string, _args: string[], opts: any) => {
          gemCalls++;
          capturedEnv = opts?.env;
          scratchExistedDuringRun = !!(capturedEnv?.USERPROFILE && fs.existsSync(capturedEnv.USERPROFILE));
          const listeners: Record<string, Array<(...a: any[]) => void>> = {};
          const stdoutListeners: Record<string, Array<(...a: any[]) => void>> = {};
          const child: any = {
            stdout: {on: (ev: string, fn: any) => { (stdoutListeners[ev] ||= []).push(fn); }},
            stderr: {on: () => {}},
            once: (ev: string, fn: any) => { (listeners[ev] ||= []).push(fn); },
            kill: () => {},
          };
          setTimeout(() => {
            if (gemMode === 'fail') {
              for (const fn of listeners.close || []) fn(1);
            } else if (gemMode === 'empty') {
              for (const fn of stdoutListeners.data || []) fn(Buffer.from('Fetching available models...\n'));
              for (const fn of listeners.close || []) fn(0);
            } else if (gemMode === 'modelA') {
              for (const fn of stdoutListeners.data || []) fn(Buffer.from('gemini-4-neon-high\tGemini 4 Neon (High)\n'));
              for (const fn of listeners.close || []) fn(0);
            } else {
              for (const fn of stdoutListeners.data || []) fn(Buffer.from('gemini-4-carbon-high\tGemini 4 Carbon (High)\n'));
              for (const fn of listeners.close || []) fn(0);
            }
          }, 5);
          return child;
        }) as any,
      },
    );
    // Initial CLI failure -> error, normal retry stays in cooldown (calls=1)
    await assert.rejects(() => reader.read({id: '.gemini', path: gemDir, appDataDir: 'antigravity-cli'}));
    assert.equal(gemCalls, 1);
    await assert.rejects(() => reader.read({id: '.gemini', path: gemDir, appDataDir: 'antigravity-cli'}));
    assert.equal(gemCalls, 1);
    // CLI recovers -> refresh=1 bypasses failure cooldown and gets modelA (calls=2)
    gemMode = 'modelA';
    const snap = await reader.read({id: '.gemini', path: gemDir, appDataDir: 'antigravity-cli'}, {refresh: true});
    assert.equal(gemCalls, 2);
    assert.equal(snap.variants[0].id, 'gemini-4-neon-high');
    assert.equal(scratchExistedDuringRun, true);
    assert.ok(capturedEnv?.USERPROFILE && capturedEnv.USERPROFILE !== process.env.USERPROFILE);
    assert.ok(capturedEnv?.USERPROFILE && !capturedEnv.USERPROFILE.startsWith(gemDir));
    assert.equal(fs.existsSync(capturedEnv!.USERPROFILE!), false, 'Scratch HOME must be deleted after CLI close');
    assert.deepEqual(fs.readdirSync(gemDir), [], 'Persistent Gemini profile dir must stay completely untouched');
    // Source changes to modelB -> refresh=1 bypasses valid cache and gets modelB (calls=3)
    gemMode = 'modelB';
    const snapB = await reader.read({id: '.gemini', path: gemDir, appDataDir: 'antigravity-cli'}, {refresh: true});
    assert.equal(gemCalls, 3);
    assert.equal(snapB.variants[0].id, 'gemini-4-carbon-high');
    // Source fails with empty output on refresh=1 -> evicts stale cache so next normal read also fails (no stale modelB)
    gemMode = 'empty';
    await assert.rejects(() => reader.read({id: '.gemini', path: gemDir, appDataDir: 'antigravity-cli'}, {refresh: true}));
    assert.equal(gemCalls, 4);
    await assert.rejects(() => reader.read({id: '.gemini', path: gemDir, appDataDir: 'antigravity-cli'}));
    assert.equal(gemCalls, 4);

    // 5. P2-2: LiveModelCatalogService evicts stale cache when refresh throws (Codex/Claude)
    const svcEvict = new LiveModelCatalogService(cfg);
    let probeShouldFail = false;
    let probeCalls = 0;
    (svcEvict as any).readCodex = async (profileId: string) => {
      probeCalls++;
      if (probeShouldFail) throw new Error('Codex probe failed');
      return {
        version: 1, engine: 'codex', profile: profileId, local: false,
        observedAt: new Date().toISOString(), source: 'codex_app_server',
        models: [{id: 'gpt-5.4', displayName: 'GPT-5.4', efforts: ['medium'], defaultEffort: 'medium', speedTiers: []}],
        supportsSpeed: false,
      };
    };
    const ok1 = await svcEvict.readForEngineProfile('codex', '.codex-work', []);
    assert.equal(ok1.source, 'codex_app_server');
    assert.equal(probeCalls, 1);
    probeShouldFail = true;
    await assert.rejects(() => svcEvict.readForEngineProfile('codex', '.codex-work', [], {refresh: true}), /Codex probe failed/);
    assert.equal(probeCalls, 2);
    // Subsequent normal read MUST NOT return stale cached ok1 as live!
    await assert.rejects(() => svcEvict.readForEngineProfile('codex', '.codex-work', []), /Codex probe failed/);
    assert.equal(probeCalls, 3);

    // 6. P2-2 overlap race (fail + success): older in-flight GET returning A MUST NOT overwrite newer refresh=1 result (failure OR B)
    for (const mode of ['fail', 'success'] as const) {
      const svcRace = new LiveModelCatalogService(cfg);
      let calls = 0;
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r) => { releaseFirst = r; });
      (svcRace as any).readCodex = async (profileId: string) => {
        const idx = ++calls;
        if (idx === 1) {
          await firstGate;
          return {
            version: 1, engine: 'codex', profile: profileId, local: false,
            observedAt: new Date().toISOString(), source: 'codex_app_server',
            models: [{id: 'codex-held-A', displayName: 'codex-held-A', efforts: ['medium'], defaultEffort: 'medium', speedTiers: []}],
            supportsSpeed: false,
          };
        }
        if (mode === 'fail') throw new Error('Codex offline after refresh');
        return {
          version: 1, engine: 'codex', profile: profileId, local: false,
          observedAt: new Date().toISOString(), source: 'codex_app_server',
          models: [{id: 'codex-good-b', displayName: 'codex-good-b', efforts: ['medium'], defaultEffort: 'medium', speedTiers: []}],
          supportsSpeed: false,
        };
      };
      // Start older normal GET (held on gate)
      const pOld = svcRace.readForEngineProfile('codex', '.codex-work', []);
      // While pOld is still inflight, run refresh=1 which completes first
      if (mode === 'fail') {
        await assert.rejects(() => svcRace.readForEngineProfile('codex', '.codex-work', [], {refresh: true}), /Codex offline/);
      } else {
        const b = await svcRace.readForEngineProfile('codex', '.codex-work', [], {refresh: true});
        assert.equal(b.models[0].id, 'codex-good-b');
      }
      assert.equal(calls, 2);
      // Now release older GET returning codex-held-A
      releaseFirst();
      const oldRes = await pOld;
      assert.equal(oldRes.models[0].id, 'codex-held-A');
      // Next normal GET MUST reflect refresh=1 outcome (offline error OR cached codex-good-b), NEVER stale codex-held-A!
      if (mode === 'fail') {
        await assert.rejects(() => svcRace.readForEngineProfile('codex', '.codex-work', []), /Codex offline/);
        assert.equal(calls, 3);
      } else {
        const nextNormal = await svcRace.readForEngineProfile('codex', '.codex-work', []);
        assert.equal(nextNormal.models[0].id, 'codex-good-b');
        assert.equal(calls, 2);
      }
    }

    // 7. P2-2 Gemini overlapping reads (early A while refresh=1 B is still in flight):
    // First reader MUST get valid A (never false "catalog expired" 409/fallback!), while refresh=1 and next normal GET return B.
    let gemOverlapCalls = 0;
    const gemGates: Array<() => void> = [];
    const gemOverlapReader = new GeminiCliCatalogReader(
      cfg,
      {
        now: Date.now,
        spawn: (() => {
          const idx = ++gemOverlapCalls;
          const listeners: Record<string, Array<(...a: any[]) => void>> = {};
          const stdoutListeners: Record<string, Array<(...a: any[]) => void>> = {};
          const child: any = {
            stdout: {on: (ev: string, fn: any) => { (stdoutListeners[ev] ||= []).push(fn); }},
            stderr: {on: () => {}},
            once: (ev: string, fn: any) => { (listeners[ev] ||= []).push(fn); },
            kill: () => {},
          };
          gemGates[idx - 1] = () => {
            const line = idx === 1
              ? 'gemini-overlap-a\tGemini Overlap A\n'
              : 'gemini-overlap-b\tGemini Overlap B\n';
            for (const fn of stdoutListeners.data || []) fn(Buffer.from(line));
            for (const fn of listeners.close || []) fn(0);
          };
          return child;
        }) as any,
      },
    );
    const gemOverlapSvc = new LiveModelCatalogService(cfg, gemOverlapReader);
    const binding = {id: '.gemini', path: gemDir, appDataDir: 'antigravity-cli'};
    // Start normal GET (CLI #1) and wait until spawn registered
    const pGemA = gemOverlapSvc.readForEngineProfile('gemini', '.gemini', []);
    while (!gemGates[0]) await new Promise((r) => setTimeout(r, 2));
    // Start overlapping refresh=1 (CLI #2) before CLI #1 finishes
    const pGemB = gemOverlapSvc.readForEngineProfile('gemini', '.gemini', [], {refresh: true});
    while (!gemGates[1]) await new Promise((r) => setTimeout(r, 2));
    // Release CLI #1 FIRST while CLI #2 is still running!
    gemGates[0]();
    const resGemA = await pGemA;
    assert.equal(resGemA.source, 'gemini_cli_and_acp');
    assert.equal(resGemA.warning, undefined);
    assert.equal(resGemA.models[0].id, 'gemini-overlap-a');
    // Now release CLI #2 (B) -> refresh=1 and subsequent normal GET (via both LiveModelCatalogService and GeminiCliCatalogReader) return B
    gemGates[1]();
    const resGemB = await pGemB;
    assert.equal(resGemB.source, 'gemini_cli_and_acp');
    assert.equal(resGemB.models[0].id, 'gemini-overlap-b');
    const resGemAfter = await gemOverlapSvc.readForEngineProfile('gemini', '.gemini', []);
    assert.equal(resGemAfter.source, 'gemini_cli_and_acp');
    assert.equal(resGemAfter.models[0].id, 'gemini-overlap-b');
    const snapDirect = await gemOverlapReader.read(binding);
    assert.equal(snapDirect.variants[0].id, 'gemini-overlap-b');
    assert.equal(gemOverlapCalls, 2);

    // 8. P2-2 Gemini mixed-route overlap (general GET A + dedicated refresh=1 B) in BOTH completion orders:
    // Because LiveModelCatalogService delegates Gemini directly to the single shared GeminiCliCatalogReader,
    // both general and dedicated normal GETs MUST return B after refresh=1 completes (never stale A on general).
    for (const order of ['early-a', 'early-b'] as const) {
      let mixedCalls = 0;
      const mixedGates: Array<() => void> = [];
      const mixedReader = new GeminiCliCatalogReader(
        cfg,
        {
          now: Date.now,
          spawn: (() => {
            const idx = ++mixedCalls;
            const listeners: Record<string, Array<(...a: any[]) => void>> = {};
            const stdoutListeners: Record<string, Array<(...a: any[]) => void>> = {};
            const child: any = {
              stdout: {on: (ev: string, fn: any) => { (stdoutListeners[ev] ||= []).push(fn); }},
              stderr: {on: () => {}},
              once: (ev: string, fn: any) => { (listeners[ev] ||= []).push(fn); },
              kill: () => {},
            };
            mixedGates[idx - 1] = () => {
              const line = idx === 1
                ? 'gemini-mixed-a\tGemini Mixed A\n'
                : 'gemini-mixed-b\tGemini Mixed B\n';
              for (const fn of stdoutListeners.data || []) fn(Buffer.from(line));
              for (const fn of listeners.close || []) fn(0);
            };
            return child;
          }) as any,
        },
      );
      const mixedSvc = new LiveModelCatalogService(cfg, mixedReader);
      // General route starts normal GET (CLI #1)
      const pGeneralA = mixedSvc.readForEngineProfile('gemini', '.gemini', []);
      while (!mixedGates[0]) await new Promise((r) => setTimeout(r, 2));
      // Dedicated route sends refresh=1 (CLI #2) directly to shared GeminiCliCatalogReader
      const pDedicatedB = mixedReader.read(binding, {refresh: true});
      while (!mixedGates[1]) await new Promise((r) => setTimeout(r, 2));
      if (order === 'early-a') {
        mixedGates[0]();
        const rA = await pGeneralA;
        assert.equal(rA.source, 'gemini_cli_and_acp');
        assert.equal(rA.models[0].id, 'gemini-mixed-a');
        mixedGates[1]();
        const rB = await pDedicatedB;
        assert.equal(rB.variants[0].id, 'gemini-mixed-b');
      } else {
        mixedGates[1]();
        const rB = await pDedicatedB;
        assert.equal(rB.variants[0].id, 'gemini-mixed-b');
        mixedGates[0]();
        const rA = await pGeneralA;
        assert.equal(rA.source, 'gemini_cli_and_acp');
        assert.equal(rA.models[0].id, 'gemini-mixed-a');
      }
      // Subsequent normal GET on BOTH general and dedicated routes MUST return B without a 3rd CLI launch!
      const nextGeneral = await mixedSvc.readForEngineProfile('gemini', '.gemini', []);
      const nextDedicated = await mixedReader.read(binding);
      assert.equal(nextGeneral.source, 'gemini_cli_and_acp');
      assert.equal(nextGeneral.models[0].id, 'gemini-mixed-b');
      assert.equal(nextDedicated.variants[0].id, 'gemini-mixed-b');
      assert.equal(mixedCalls, 2);
    }
  } finally {
    failingLocal.close();
    fs.rmSync(tmpRoot, {recursive: true, force: true});
  }
});
