import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import {createServer} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {DOCUMENT_DOWNLOAD_MAX_BYTES} from '../src/document-reader.ts';
import {existingEntityConversation} from '../src/web-only.ts';
import {selectCurrentConversation} from '../src/current-session.ts';
import {entities} from '../src/catalog.ts';
import {createWorkspaceDispatch} from '../src/manager-dispatch-loop.ts';
import {createTurnEngine} from '../src/manager-turn-engine.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import type {EntitySpec} from '../src/types.ts';

const testRoot=fs.mkdtempDisposableSync(path.join(fs.realpathSync(process.env.AW_TEST_ROOT || os.tmpdir()),'web-'));
after(()=>testRoot.remove());

test('live document downloads serve bounded binary GET and HEAD and deny protected files', async (t) => {
  const root = testRoot.path;
  const projects = path.join(root,'projects');
  const project = path.join(projects,'Example');
  const codeRepo = path.join(root,'code-repo');
  const cfgWrap = path.join(root,'cfg-wrap');
  const outsideDir = path.join(root,'outside-area');
  fs.mkdirSync(project,{recursive:true});
  fs.mkdirSync(codeRepo,{recursive:true});
  fs.mkdirSync(cfgWrap,{recursive:true});
  fs.mkdirSync(outsideDir,{recursive:true});
  const host = '127.0.0.1';
  const reservation = createServer().listen(0,host);
  await once(reservation,'listening');
  const address = reservation.address();
  assert.ok(address && typeof address==='object');
  const port = address.port;
  await new Promise<void>(resolve=>reservation.close(()=>resolve()));
  const config = path.join(cfgWrap,'web-config.json');
  const webDataDir = path.join(cfgWrap,'data');
  const webWorkDir = path.join(cfgWrap,'work');
  fs.mkdirSync(webDataDir,{recursive:true});
  fs.mkdirSync(path.join(webWorkDir,'attachments','att1'),{recursive:true});
  fs.writeFileSync(config,JSON.stringify({
    testMode:true,host,port,projects,work:webWorkDir,databasePath:path.join(webDataDir,'workspace.sqlite'),
    userRoot:path.join(root,'profiles'),assets:path.join(root,'assets'),
    auditAllowedWorkdirs:{'11111111-1111-4111-8111-111111111111':[codeRepo]},
    documentAllowedRoots:[cfgWrap],
  }));
  const web = spawn(process.execPath,['--experimental-transform-types','src/web.ts'],{
    env:{...process.env,AW_ROOT:root,AW_CONFIG:config},windowsHide:true,stdio:'ignore',
  });
  t.after(async()=>{
    if (web.exitCode===null && web.signalCode===null) {
      const exited = once(web,'exit');
      web.kill();
      await exited;
    }
  });
  const origin = `http://${host}:${port}`;
  for (let attempt=0; ; attempt++) {
    assert.equal(web.exitCode,null,'Web server exited before becoming ready');
    assert.ok(attempt<150,'Timed out waiting for the web server');
    const health = await fetch(origin+'/internal/health',{signal:AbortSignal.timeout(1000)}).catch(()=>null);
    if (health?.ok && (await health.json()).pid===web.pid) break;
    await delay(50);
  }
  const request = (file:string,method='GET',route='/api/document/download') =>
    fetch(origin+route+'?'+new URLSearchParams({path:pathToFileURL(file).href}),{method,signal:AbortSignal.timeout(5000)});
  const name='Quick Check.exe';
  const file=path.join(project,name);
  const bytes=Buffer.alloc(128*1024+1,0x80);
  bytes.set([0x4d,0x5a,0,0xff]);
  bytes[bytes.length-1]=0x42;
  fs.writeFileSync(file,bytes);
  const meta=await request(file,'GET','/api/document');
  assert.equal(meta.status,200);
  assert.deepEqual(await meta.json(),{kind:'download',name,path:file,size:bytes.length,text:'',markdown:false,fragment:'',line:0});
  const raw=await request(file,'GET','/api/document/raw');
  assert.equal(raw.status,400);
  assert.equal((await raw.json()).code,'DOCUMENT_UNSUPPORTED_RAW');
  for (const method of ['GET','HEAD']) {
    const response=await request(file,method);
    assert.equal(response.status,200);
    assert.equal(response.headers.get('content-type'),'application/octet-stream');
    assert.equal(response.headers.get('content-length'),String(bytes.length));
    assert.equal(response.headers.get('content-disposition'),`attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    assert.equal(response.headers.get('content-security-policy'),"default-src 'none'; sandbox");
    assert.equal(response.headers.get('x-content-type-options'),'nosniff');
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),method==='GET'?bytes:Buffer.alloc(0));
  }
  fs.truncateSync(file,0);
  const empty=await request(file);
  assert.equal(empty.status,200);
  assert.equal(empty.headers.get('content-length'),'0');
  assert.equal((await empty.arrayBuffer()).byteLength,0);
  fs.truncateSync(file,DOCUMENT_DOWNLOAD_MAX_BYTES+1);
  for (const route of ['/api/document','/api/document/download']) {
    const oversized=await request(file,'GET',route);
    assert.equal(oversized.status,400);
    assert.equal((await oversized.json()).errorKey,'document.DOCUMENT_DOWNLOAD_TOO_LARGE');
    const missing=await request(path.join(project,'missing.exe'),'GET',route);
    assert.equal(missing.status,404);
    assert.equal((await missing.json()).errorKey,'document.DOCUMENT_NOT_FOUND');
  }
  for(const dir of ['Private','Secrets']) {
    const protectedFile=path.join(project,dir,name);
    fs.mkdirSync(path.dirname(protectedFile));
    fs.writeFileSync(protectedFile,bytes);
    for (const method of ['GET','HEAD']) {
      const response=await request(protectedFile,method);
      assert.equal(response.status,403);
      assert.equal(response.headers.get('content-disposition'),null);
      const body=Buffer.from(await response.arrayBuffer());
      if (method==='HEAD') assert.equal(body.length,0);
      else {
        assert.match(response.headers.get('content-type') || '',/^application\/json/);
        assert.ok(!body.includes(bytes.subarray(0,4)));
        const error=JSON.parse(body.toString());
        assert.equal(error.code,'DOCUMENT_PROTECTED');
        assert.equal(error.errorKey,'document.DOCUMENT_PROTECTED');
        assert.equal(error.localPath,protectedFile);
      }
    }
  }
  const codeHeader = path.join(codeRepo,'scoped_no_alloc.hpp');
  const clangCfg = path.join(codeRepo,'.clang-format');
  const outsideFile = path.join(outsideDir,'not-allowed.hpp');
  fs.writeFileSync(codeHeader,'#pragma once\nint ok = 1;\n');
  fs.writeFileSync(clangCfg,'BasedOnStyle: LLVM\n');
  fs.writeFileSync(outsideFile,'int nope = 0;\n');

  const hppResp = await fetch(origin+'/api/document?'+new URLSearchParams({path:pathToFileURL(codeHeader).href+'#L35-L61'}),{signal:AbortSignal.timeout(5000)});
  assert.equal(hppResp.status,200);
  const hppJson = await hppResp.json();
  assert.equal(hppJson.kind,'text');
  assert.equal(hppJson.name,'scoped_no_alloc.hpp');
  assert.equal(hppJson.line,35);
  assert.equal(hppJson.fragment,'L35-L61');

  const dotResp = await request(clangCfg,'GET','/api/document');
  assert.equal(dotResp.status,200);
  assert.equal((await dotResp.json()).kind,'text');

  const outsideResp = await request(outsideFile,'GET','/api/document');
  assert.equal(outsideResp.status,400);
  const outsideJson = await outsideResp.json();
  assert.equal(outsideJson.code,'outsideProjects');
  assert.equal(outsideJson.errorKey,'document.outsideProjects');

  // R1-01: Oversized newly previewable .cc returns textSize with downloadable=true and streams via /api/document/download.
  const oversizedCc = path.join(codeRepo,'large.cc');
  const oversizedBytes = Buffer.alloc(1024*1024+1,0x78);
  fs.writeFileSync(oversizedCc,oversizedBytes);
  const oversizedDocResp = await request(oversizedCc,'GET','/api/document');
  assert.equal(oversizedDocResp.status,400);
  const oversizedDocJson = await oversizedDocResp.json();
  assert.equal(oversizedDocJson.code,'textSize');
  assert.equal(oversizedDocJson.errorKey,'document.textSize');
  assert.equal(oversizedDocJson.downloadable,true);
  const oversizedDlResp = await request(oversizedCc,'GET','/api/document/download');
  assert.equal(oversizedDlResp.status,200);
  assert.deepEqual(Buffer.from(await oversizedDlResp.arrayBuffer()),oversizedBytes);

  // R1-02: Non-UTF-8 newly previewable .cc without NUL falls back to download and preserves exact raw bytes.
  const latin1Cc = path.join(codeRepo,'latin1.cc');
  const latin1Bytes = Buffer.from([0x2f,0x2f,0x20,0x63,0x61,0x66,0xe9,0x0a]);
  fs.writeFileSync(latin1Cc,latin1Bytes);
  const latin1DocResp = await request(latin1Cc,'GET','/api/document');
  assert.equal(latin1DocResp.status,200);
  assert.equal((await latin1DocResp.json()).kind,'download');
  const latin1DlResp = await request(latin1Cc,'GET','/api/document/download');
  assert.equal(latin1DlResp.status,200);
  assert.deepEqual(Buffer.from(await latin1DlResp.arrayBuffer()),latin1Bytes);

  // R1-06, R2-01, R2-02 & R2-05: Live loaded config, staging lock, all app-owned SQLite stores + sidecars,
  // default attachment storage, and credential dotfiles (.npmrc) return 403 DOCUMENT_PROTECTED.
  const cfgSibling = path.join(cfgWrap,'sibling.hpp');
  const cfgLock = config + '.lock';
  const wsDb = path.join(webDataDir,'workspace.sqlite');
  const contentDb = path.join(webDataDir,'content.sqlite');
  const contentWal = contentDb + '-wal';
  const coldDb = path.join(webDataDir,'cold-history.sqlite');
  const searchDb = path.join(webDataDir,'search-index.sqlite');
  const defaultAtt = path.join(webWorkDir,'attachments','att1','secret.txt');
  const npmrc = path.join(codeRepo,'.npmrc');
  fs.writeFileSync(cfgSibling,'#pragma once\n');
  for (const p of [cfgLock, wsDb, contentDb, contentWal, coldDb, searchDb, defaultAtt, npmrc]) {
    fs.writeFileSync(p,'sensitive');
  }
  assert.equal((await request(cfgSibling,'GET','/api/document')).status,200);
  for (const sensitive of [config, cfgLock, wsDb, contentDb, contentWal, coldDb, searchDb, defaultAtt]) {
    for (const route of ['/api/document','/api/document/download']) {
      const resp = await request(sensitive,'GET',route);
      assert.equal(resp.status,403,`${route} ${sensitive}`);
      const errJson = await resp.json();
      assert.equal(errJson.code,'DOCUMENT_PROTECTED');
      assert.equal(errJson.errorKey,'document.DOCUMENT_PROTECTED');
      assert.equal(errJson.localPath,undefined);
    }
  }
  for (const route of ['/api/document','/api/document/download']) {
    const resp = await request(npmrc,'GET',route);
    assert.equal(resp.status,403,`${route} .npmrc`);
    const errJson = await resp.json();
    assert.equal(errJson.code,'DOCUMENT_PROTECTED');
    assert.equal(errJson.errorKey,'document.DOCUMENT_PROTECTED');
  }

  // Variant A + R1-01/R1-02: Oversized image returns DOCUMENT_TOO_LARGE with downloadable=true;
  // directory preview classifies oversized files, preserves literal sibling targets, and hides protected/internal items.
  const oversizedPng = path.join(codeRepo,'huge.png');
  const pngHeader = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
    'base64',
  );
  const oversizedPngBytes = Buffer.alloc(10*1024*1024+16);
  pngHeader.copy(oversizedPngBytes,0);
  fs.writeFileSync(oversizedPng,oversizedPngBytes);
  const oversizedPngResp = await request(oversizedPng,'GET','/api/document');
  assert.equal(oversizedPngResp.status,400);
  const oversizedPngJson = await oversizedPngResp.json();
  assert.equal(oversizedPngJson.code,'DOCUMENT_TOO_LARGE');
  assert.equal(oversizedPngJson.errorKey,'document.DOCUMENT_TOO_LARGE');
  assert.equal(oversizedPngJson.downloadable,true);
  const oversizedPngDlResp = await request(oversizedPng,'GET','/api/document/download');
  assert.equal(oversizedPngDlResp.status,200);
  assert.deepEqual(Buffer.from(await oversizedPngDlResp.arrayBuffer()),oversizedPngBytes);

  fs.writeFileSync(path.join(codeRepo,'Report.md'),'plain-sibling\n');
  fs.writeFileSync(path.join(codeRepo,'Report%E2%80%8B.md'),'encoded-sibling\n');
  fs.writeFileSync(path.join(codeRepo,'UI\uD83D\uDC69\u200D\uD83D\uDCBB.md'),'zwj-sibling\n');

  const codeDirResp = await request(codeRepo,'GET','/api/document');
  assert.equal(codeDirResp.status,200);
  const codeDirJson = await codeDirResp.json();
  assert.equal(codeDirJson.kind,'directory');
  assert.equal(codeDirJson.parentPath,null);
  assert.ok(codeDirJson.entries.some((e:any)=>e.name==='scoped_no_alloc.hpp' && e.previewKind==='text'));
  assert.ok(codeDirJson.entries.some((e:any)=>e.name==='.clang-format' && e.previewKind==='text'));
  assert.ok(codeDirJson.entries.some((e:any)=>e.name==='large.cc' && e.previewKind==='download'));
  assert.ok(codeDirJson.entries.some((e:any)=>e.name==='huge.png' && e.previewKind==='download'));
  assert.ok(codeDirJson.entries.some((e:any)=>e.name==='latin1.cc' && e.previewKind==='text'));
  assert.equal(codeDirJson.entries.some((e:any)=>e.name==='.npmrc'),false);
  for (const [name, expected] of [
    ['Report.md','plain-sibling\n'],
    ['Report%E2%80%8B.md','encoded-sibling\n'],
    ['UI\uD83D\uDC69\u200D\uD83D\uDCBB.md','zwj-sibling\n'],
  ] as const) {
    const entry = codeDirJson.entries.find((e:any)=>e.name===name);
    assert.ok(entry,name);
    const childResp = await fetch(origin+'/api/document?'+new URLSearchParams({path:entry.target}),{signal:AbortSignal.timeout(5000)});
    assert.equal(childResp.status,200,name);
    const childJson = await childResp.json();
    assert.equal(childJson.name,name);
    assert.equal(childJson.text,expected);
    const childDlResp = await fetch(origin+'/api/document/download?'+new URLSearchParams({path:entry.target}),{signal:AbortSignal.timeout(5000)});
    assert.equal(childDlResp.status,200,name);
    assert.equal(await childDlResp.text(),expected);
  }

  const cfgWrapDirResp = await request(cfgWrap,'GET','/api/document');
  assert.equal(cfgWrapDirResp.status,200);
  const cfgWrapDirJson = await cfgWrapDirResp.json();
  assert.equal(cfgWrapDirJson.kind,'directory');
  assert.ok(cfgWrapDirJson.entries.some((e:any)=>e.name==='sibling.hpp'));
  assert.equal(cfgWrapDirJson.entries.some((e:any)=>e.name==='web-config.json' || e.name==='web-config.json.lock'),false);

  const webDataDirResp = await request(webDataDir,'GET','/api/document');
  assert.equal(webDataDirResp.status,200);
  assert.deepEqual((await webDataDirResp.json()).entries,[]);

  for (const route of ['/api/document/download','/api/document/raw']) {
    const dirDenied = await request(codeRepo,'GET',route);
    assert.equal(dirDenied.status,400,`${route} directory`);
    const dirErr = await dirDenied.json();
    assert.equal(dirErr.code,'DOCUMENT_NOT_FILE');
    assert.equal(dirErr.errorKey,'document.DOCUMENT_NOT_FILE');
  }
});

const managerSource = fs.readFileSync(new URL('../src/manager.ts', import.meta.url), 'utf8');
const poolSource = fs.readFileSync(new URL('../src/manager-agent-pool.ts', import.meta.url), 'utf8');
const allManagerSources =
  managerSource +
  poolSource +
  fs.readFileSync(new URL('../src/manager-turn-engine.ts', import.meta.url), 'utf8') +
  fs.readFileSync(new URL('../src/manager-dispatch-loop.ts', import.meta.url), 'utf8') +
  fs.readFileSync(new URL('../src/manager-chat-routes.ts', import.meta.url), 'utf8') +
  fs.readFileSync(new URL('../src/manager-workspace-routes.ts', import.meta.url), 'utf8');

function privateStore(t: {after: (cb: () => void) => void}) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  return store;
}

test('manager has no active-run polling, RunBridge or waiting_run/roundtrip scheduler', () => {
  assert.doesNotMatch(
    allManagerSources,
    /new (?:ActiveRuns|TerminalSender|RunTransfers|RunRoundtrips|RunWaiter|ActiveRunBinding|EntityLease)\(/,
  );
  assert.doesNotMatch(allManagerSources, /activeRuns\.|runWaiter\.|advanceRoundtrip\(|scanRunProcesses\(/);
  assert.doesNotMatch(allManagerSources, /status:\s*['"]waiting_run['"]/);
  assert.match(poolSource, /prepareEntitySession\(cfg, c, spec\)/);
  assert.doesNotMatch(allManagerSources, /verifyOwnerApplicationReturn/);
  assert.doesNotMatch(allManagerSources, /verifyExternalDeliveryReturn/);
});

test('retired terminal/RUN roundtrip handlers are removed from manager routes', () => {
  assert.doesNotMatch(allManagerSources, /run-roundtrip/);
  const internalSource = fs.readFileSync(new URL('../src/manager-internal-routes.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(internalSource, /prepare_run_roundtrip/);
});

const lanes = [
  {entity: 'SampleNetwork', profile: '.codex-secondary', native: '11111111-2222-4333-8444-555555555555'},
  {entity: 'SampleRouter', profile: '.codex-work', native: '22222222-3333-4444-8555-666666666666'},
];

test('actual catalog reads per-engine charter identity instead of legacy session/profile fields', () => {
  const root = fs.mkdtempSync(path.join(testRoot.path, 'charters-')),
    projects = path.join(root, 'projects');
  fs.mkdirSync(projects);
  for (const lane of lanes) {
    const project = path.join(projects, lane.entity);
    fs.mkdirSync(path.join(project, 'Entities'), {recursive: true});
    fs.mkdirSync(path.join(project, '.cohavero'));
    fs.writeFileSync(
      path.join(project, '.cohavero', 'project.json'),
      JSON.stringify({schemaVersion: 1, projectId: randomUUID(), name: lane.entity, description: 'private', revision: 1}),
    );
    fs.writeFileSync(
      path.join(project, 'Entities', lane.entity + '.md'),
      `---\nentity: ${lane.entity}\nentity_id: ${randomUUID()}\nproject: ${lane.entity}\nworkdir: ${project}\nsession_id: 33333333-4444-4555-8666-777777777777\nhome_profile: .claude-test1\nlast_engine: codex\ncodex_home_profile: ${lane.profile}\ncodex_session_id: ${lane.native}\n---\n`,
    );
  }
  const actual = entities({projects, userRoot: root, runtime: root} as never);
  for (const lane of lanes) {
    const spec = actual.find((s) => s.entity === lane.entity)!;
    assert.ok(spec);
    assert.equal(spec.lastEngine, 'codex');
    assert.equal(spec.engines.codex.profile, lane.profile);
    assert.equal(spec.engines.codex.sessionId, lane.native);
  }
});

for (const lane of lanes)
  test(lane.entity + ': exact charter/profile reopens history without a new chat or historical rewrite', (t) => {
    const store = privateStore(t),
      project = randomUUID(),
      cwd = path.join(testRoot.path, lane.entity);
    const spec = {
      id: randomUUID(),
      project,
      entity: lane.entity,
      title: lane.entity,
      cwd,
      charter: 'private fixture',
      lastEngine: 'codex',
      defaultEngine: 'codex',
      engines: {
        codex: {profile: lane.profile, sessionId: lane.native, model: 'private'},
        claude: {profile: '.claude', sessionId: randomUUID(), model: 'private'},
      },
    } as EntitySpec;
    const c = store.create({
      engine: 'codex',
      profile: lane.profile,
      nativeId: lane.native,
      model: 'private',
      cwd,
      project,
      entity: lane.entity,
      canonicalBinding: JSON.stringify([cwd, lane.native, '.codex-historical', 'private']),
      nativeHistoryProfiles: ['.codex-historical'],
    });
    const before = JSON.stringify(c);
    assert.equal(existingEntityConversation(spec, 'codex', store.conversations())?.id, c.id);
    assert.equal(selectCurrentConversation(spec, null, store.conversations(), new Set())?.id, c.id);
    const {assertCurrentEntity} = createWorkspaceDispatch(
      createTestManagerContext({
        store,
        entitySpec: () => spec,
        patch: () => {},
      }),
    );
    assert.throws(() => assertCurrentEntity(store.get(c.id), [spec]), /binding changed/i); // old binding is readable, never permission to send
    assert.equal(JSON.stringify(store.get(c.id)), before);
    store.update(c.id, {profile: '.codex-historical'});
    assert.equal(existingEntityConversation(spec, 'codex', store.conversations())?.id, c.id);
    assert.equal(store.get(c.id).profile, '.codex-historical'); // explicit rebind required; no silent adoption
    store.create({engine: 'codex', profile: '.codex-another', nativeId: lane.native, cwd, project, entity: lane.entity});
    assert.throws(() => existingEntityConversation(spec, 'codex', store.conversations()), /Ambiguous/);
  });

test('actual pump: writer contention holds queued input, repeated ticks and Stop/UNKNOWN do not send', async (t) => {
  const store = privateStore(t),
    c = store.create({engine: 'codex', profile: 'private', cwd: '.'});
  store.enqueue(c.id, 'private-input', 'Never send', []);
  let starts = 0,
    sends = 0;
  const patch = (id: string, value: any) => {
    if (store.get(id).status === 'paused_by_owner' && value.status && value.status !== 'paused_by_owner') return;
    store.update(id, value);
  };
  const holdNativeWriter = (id: string, error: {message?: string}) => {
    if (store.get(id).status === 'paused_by_owner') return;
    patch(id, {
      status: 'waiting_owner',
      retryAt: null,
      error: error.message || 'Session is held by another runner.',
    });
  };
  const {pump} = createTurnEngine(
    createTestManagerContext({
      cfg: {work: '.', profiles: [], projects: '.', runtime: '.', cache: '.', testMode: true} as any,
      store,
      workspaceMail: {started: () => {}, finished: () => {}, get: () => ({status: 'queued'})} as any,
      ownerTasks: {disposition: {beforeSend: () => true, beginSend: () => {}, nativeStarted: () => {}}, bind: () => {}, current: () => undefined} as any,
      isExplicitlyAdmittedManualInput: () => true,
      holdNativeWriter,
      patch,
      dispatch: {accountChoice: () => ({profile: 'private'})},
      pool: {
        ensureAgent: async () => {
          starts++;
          throw Object.assign(Error('Private writer lock is held'), {runBusy: true, locks: ['private.lock']});
        },
      },
      allProfiles: () => [],
      schedulePump: () => {},
    }),
  );
  await pump(c.id);
  assert.equal(store.get(c.id).status, 'waiting_owner');
  assert.equal(store.message('private-input')?.status, 'queued');
  for (let i = 0; i < 3; i++) await pump(c.id);
  assert.equal(starts, 1);
  assert.equal(sends, 0);
  store.update(c.id, {status: 'paused_by_owner'});
  await pump(c.id);
  assert.equal(starts, 1);
  assert.equal(store.get(c.id).status, 'paused_by_owner');
  holdNativeWriter(c.id, {message: 'still busy'});
  assert.equal(store.get(c.id).status, 'paused_by_owner');
  store.update(c.id, {status: 'reconciling'});
  store.patchMessage('private-input', {status: 'accepted'});
  await pump(c.id);
  assert.equal(starts, 1);
});
