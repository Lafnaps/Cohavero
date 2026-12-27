import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomBytes, randomUUID} from 'node:crypto';
import {zstdCompressSync} from 'node:zlib';
import {CodexAgent} from '../src/codex.ts';
import {prepareCodexNativeFileAsync} from '../src/codex-native-write.ts';
import {backupLocalNative} from '../src/backup-local-native.ts';
import {classifyFailure,isTransportFailure} from '../src/native-history.ts';

function fixture() {
  const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT || os.tmpdir(),'codex-restore-')),id=randomUUID();
  test.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 3}));
  const profile={id:'.codex-private',engine:'codex',path:path.join(root,'profiles','.codex-private')} as any;
  const cache=path.join(root,'cache'),dir=path.join(profile.path,'sessions','2026','11','16');
  fs.mkdirSync(dir,{recursive:true});fs.mkdirSync(cache);fs.mkdirSync(path.join(root,'runtime'));
  const raw=Buffer.from(JSON.stringify({type:'session_meta',payload:{id,cwd:root,source:'vscode'}})+'\r\n'+
    JSON.stringify({type:'event_msg',payload:{type:'user_message',message:'History before restore'}})+'\n');
  const stored=zstdCompressSync(raw),plain=path.join(dir,'rollout-private-'+id+'.jsonl'),compressed=plain+'.zst';
  const c={id:randomUUID(),cwd:root,engine:'codex',profile:profile.id,nativeId:id,model:'',bootstrap:'',task:'',autoContinue:false} as any;
  fs.copyFileSync(new URL('./mock-stdio-rpc.cjs',import.meta.url),path.join(root,'app-server'));
  fs.writeFileSync(path.join(root,'scenario.json'),JSON.stringify({mode:'zst-resume'}));
  const agent=new CodexAgent({testMode:true,codex:process.execPath,node:process.execPath,cache,
    runtime:path.join(root,'runtime'),managerPort:1,codexRpcTimeoutMs:5000} as any);
  const callbacks={event(){},request(){throw Error('Unexpected native request');},exit(){}};
  return {root,id,profile,cache,raw,stored,plain,compressed,c,agent,callbacks};
}
function all(root:string):string[] {
  if(!fs.existsSync(root))return [];
  return fs.readdirSync(root,{withFileTypes:true}).flatMap(d=>d.isDirectory()?all(path.join(root,d.name)):[path.join(root,d.name)]);
}
function refused(action:()=>unknown,code:string) {
  assert.throws(action,(error:any)=>{
    assert.equal(error.code,code);assert.equal(error.nativeHistory,true);assert.equal(error.status,409);
    assert.equal(classifyFailure(error),'other');assert.equal(isTransportFailure(error),false);return true;
  });
}

test('compressed session resumes, sends through actual Codex adapter and backs up appended native bytes',async()=>{
  const f=fixture();fs.writeFileSync(f.compressed,f.stored);
  try {
    const receipt=await f.agent.start(f.c,f.profile,f.callbacks);
    assert.equal(receipt.id,f.id);assert.equal(receipt.path,f.plain);
    assert.deepEqual(fs.readFileSync(f.plain),f.raw);assert(!fs.existsSync(f.compressed));
    const archived=all(f.cache).filter(x=>x.endsWith('.zst'));
    assert.equal(archived.length,1);assert.deepEqual(fs.readFileSync(archived[0]),f.stored);
    assert.equal(await f.agent.send({id:randomUUID(),text:'private appended turn'} as any,[]),'private-turn');
    const messages=fs.readFileSync(path.join(f.root,'rpc.jsonl'),'utf8').trim().split('\n').map(x=>JSON.parse(x));
    assert.equal(messages.filter(x=>x.method==='thread/resume').length,1);
    assert(!messages.some(x=>x.method==='thread/start'));
    assert.equal(messages.filter(x=>x.method==='turn/start').length,1);
    const appended=fs.readFileSync(f.plain);assert(appended.subarray(0,f.raw.length).equals(f.raw));
    assert(appended.toString().includes('private appended turn'));
    const target={...f.profile,path:path.join(f.root,'package','native',f.profile.id)};
    const backup=await backupLocalNative(f.c,f.profile,target,path.join(f.root,'receipts'));
    assert.equal(backup.files.length,1);assert.equal(backup.files[0].format,'jsonl');
    assert.deepEqual(fs.readFileSync(path.join(f.root,'package',backup.files[0].relative)),appended);
  }finally{await f.agent.close();}
});

test('missing, corrupt, mismatched and ambiguous archives deterministically refuse before any native peer',async()=>{
  for(const kind of ['missing','corrupt','wrong-id','wrong-type','ambiguous','foreign-profile']) {
    const f=fixture();
    if(kind==='corrupt')fs.writeFileSync(f.compressed,Buffer.from('broken zstd'));
    if(kind==='wrong-id')fs.writeFileSync(f.compressed,zstdCompressSync(Buffer.from(JSON.stringify({type:'session_meta',payload:{id:randomUUID()}})+'\n')));
    if(kind==='wrong-type')fs.writeFileSync(f.compressed,zstdCompressSync(Buffer.from(JSON.stringify({type:'event_msg',payload:{id:f.id}})+'\n')));
    if(kind==='ambiguous') {fs.writeFileSync(f.compressed,f.stored);fs.writeFileSync(path.join(path.dirname(f.plain),'rollout-other-'+f.id+'.jsonl.zst'),f.stored);}
    if(kind==='foreign-profile') {const foreign=path.join(f.root,'profiles','.codex-foreign','sessions');fs.mkdirSync(foreign,{recursive:true});fs.writeFileSync(path.join(foreign,path.basename(f.compressed)),f.stored);}
    const expected=kind==='ambiguous'?'CodexNativeHistoryAmbiguous':['missing','foreign-profile'].includes(kind)?'CodexNativeHistoryMissing':'CodexNativeHistoryInvalid';
    for(let i=0;i<2;i++)await assert.rejects(f.agent.start(f.c,f.profile,f.callbacks),(error:any)=>{
      assert.equal(error.code,expected);assert.equal(error.nativeHistory,true);assert.equal(error.status,409);
      assert.equal(classifyFailure(error),'other');assert.equal(isTransportFailure(error),false);return true;
    });
    assert(!f.agent.child);assert(!fs.existsSync(f.plain));assert(!fs.existsSync(path.join(f.root,'rpc.jsonl')));
    assert.equal(all(f.cache).length,0);
  }
  const bridgeError=Error('PowerShell: CodexNativeHistoryRestoreFailed: ETIMEDOUT; native resume not authorized');
  assert.equal(classifyFailure(bridgeError),'other');assert.equal(isTransportFailure(bridgeError),false);
});

test('inspection is read-only and marker evidence requires a user message',async()=>{
  const {inspectCodexNative}=await import('../src/codex-native-write.ts');
  const f=fixture(),marker='RUN_KIT_LAUNCH:private';
  const write=(row:any)=>fs.writeFileSync(f.compressed,zstdCompressSync(Buffer.concat([f.raw,Buffer.from(JSON.stringify(row)+'\n')])));
  write({type:'response_item',payload:{role:'assistant',content:[{text:marker}]}});
  assert.equal(inspectCodexNative(f.profile.path,f.id,marker).markerFound,false);
  write({type:'response_item',payload:{role:'user',content:[{text:marker}]}});
  const r=inspectCodexNative(f.profile.path,f.id,marker);
  assert.equal(r.path,f.compressed);assert.equal(r.header.payload.id,f.id);assert.equal(r.markerFound,true);
  write({type:'event_msg',payload:{type:'user_message',message:marker}});
  assert.equal(inspectCodexNative(f.profile.path,f.id,marker).markerFound,true);
  assert(!fs.existsSync(f.plain));assert.equal(all(f.cache).length,0);
});

test('existing plain transcript is never replaced and exact profile wins',async()=>{
  const {prepareCodexNativeFile}=await import('../src/codex-native-write.ts');
  const f=fixture(),existing=Buffer.concat([f.raw,Buffer.from('{"type":"event_msg"}\n')]);
  fs.writeFileSync(f.plain,existing);
  const foreign=path.join(f.root,'profiles','.codex-foreign','sessions');fs.mkdirSync(foreign,{recursive:true});
  const foreignFile=path.join(foreign,path.basename(f.compressed));fs.writeFileSync(foreignFile,f.stored);
  assert.equal(prepareCodexNativeFile(f.profile.path,f.id,f.cache),f.plain);
  assert.deepEqual(fs.readFileSync(f.plain),existing);assert.deepEqual(fs.readFileSync(foreignFile),f.stored);
  fs.writeFileSync(f.compressed,f.stored);
  refused(()=>prepareCodexNativeFile(f.profile.path,f.id,f.cache),'CodexNativeHistoryConflict');
  assert.deepEqual(fs.readFileSync(f.plain),existing);assert.deepEqual(fs.readFileSync(f.compressed),f.stored);
  assert.equal(all(f.cache).length,0);
});

test('exclusive publication preserves a concurrent Windows destination and unsupported link refuses safely',async(t)=>{
  const {prepareCodexNativeFile}=await import('../src/codex-native-write.ts');
  for(const mode of ['competing-writer','unsupported-link']) {
    const f=fixture();fs.writeFileSync(f.compressed,f.stored);const link=fs.linkSync;
    const other=Buffer.from('concurrent writer');let observed='';
    const mocked=t.mock.method(fs,'linkSync',(source:any,dest:any)=>{
      if(mode==='unsupported-link')throw Object.assign(Error('link unsupported'),{code:'ENOTSUP'});
      fs.writeFileSync(dest,other,{flag:'wx'});
      try{link(source,dest);}catch(error:any){observed=error.code;throw error;}
    });
    try {refused(()=>prepareCodexNativeFile(f.profile.path,f.id,f.cache),'CodexNativeHistoryRestoreFailed');assert.equal(mocked.mock.callCount(),1);}
    finally{mocked.mock.restore();}
    if(mode==='competing-writer'){assert.equal(observed,'EEXIST');assert.deepEqual(fs.readFileSync(f.plain),other);}
    else assert(!fs.existsSync(f.plain));
    assert.deepEqual(fs.readFileSync(f.compressed),f.stored);
    assert(all(f.cache).some(file=>fs.readFileSync(file).equals(f.stored)));
  }
});

test('cache copy, verification and source removal failures retain recoverable bytes and block native startup',async(t)=>{
  for(const mode of ['cache-unwritable','copy-failed','verify-failed','unlink-failed']) {
    const f=fixture();fs.writeFileSync(f.compressed,f.stored);
    let mocked:any;
    if(mode==='cache-unwritable'){fs.rmdirSync(f.cache);fs.writeFileSync(f.cache,'not a directory');}
    if (mode === 'copy-failed') mocked = t.mock.method(fs.promises, 'rename', async () => {
      throw Object.assign(Error('copy failed'), {code: 'EIO'});
    });
    if (mode === 'verify-failed') {
      const rename = fs.promises.rename;
      mocked = t.mock.method(fs.promises, 'rename', async (src: string, dst: string) => {
        await rename(src, dst);
        fs.writeFileSync(dst, Buffer.alloc(f.stored.length));
      });
    }
    if (mode === 'unlink-failed') {
      const unlink = fs.promises.unlink;
      mocked = t.mock.method(fs.promises, 'unlink', async (file: string) => {
        if (file === f.compressed) throw Object.assign(Error('locked source'), {code: 'EPERM'});
        await unlink(file);
      });
    }
    try {await assert.rejects(f.agent.start(f.c,f.profile,f.callbacks),(error:any)=>{
      assert.equal(error.code,'CodexNativeHistoryRestoreFailed');assert.equal(error.nativeHistory,true);assert.equal(error.status,409);
      assert.equal(classifyFailure(error),'other');return true;
    });if(mocked)assert(mocked.mock.callCount()>0);}finally{mocked?.mock.restore();}
    assert(!f.agent.child);assert.deepEqual(fs.readFileSync(f.compressed),f.stored);
    if(mode==='unlink-failed') {
      assert.deepEqual(fs.readFileSync(f.plain),f.raw);
      // A later explicit attempt completes quarantine of the equal partial pair.
      try{await f.agent.start(f.c,f.profile,f.callbacks);assert(!fs.existsSync(f.compressed));assert.deepEqual(fs.readFileSync(f.plain),f.raw);}
      finally{await f.agent.close();}
    }else assert(!fs.existsSync(f.plain));
  }
});

test('inspection and startup reject the same sibling and trailing JSONL failures without touching files', async () => {
  const {inspectCodexNative, prepareCodexNativeFile} = await import('../src/codex-native-write.ts');
  for (const kind of ['different stem', 'different content', 'duplicate damaged archive', 'bad plain tail', 'bad archive tail']) {
    const f = fixture();
    const other = f.compressed.replace('rollout-private-', 'rollout-second-');
    const invalid = Buffer.concat([f.raw, Buffer.from('{"type":')]);
    if (kind === 'different stem' || kind === 'different content') {
      fs.writeFileSync(f.plain, f.raw);
      if (kind === 'different stem') fs.writeFileSync(other, f.stored);
      else fs.writeFileSync(f.compressed, zstdCompressSync(Buffer.concat([f.raw, Buffer.from('{}\n')])));
    }
    if (kind === 'duplicate damaged archive') {
      fs.writeFileSync(f.compressed, f.stored);
      fs.writeFileSync(other, 'damaged');
    }
    if (kind === 'bad plain tail') fs.writeFileSync(f.plain, invalid);
    if (kind === 'bad archive tail') fs.writeFileSync(f.compressed, zstdCompressSync(invalid));
    const code = kind.startsWith('different') ? 'CodexNativeHistoryConflict'
      : kind.startsWith('duplicate') ? 'CodexNativeHistoryAmbiguous' : 'CodexNativeHistoryInvalid';
    const snapshot = () => all(f.profile.path).map(file => [file, fs.readFileSync(file)]);
    const before = snapshot();
    refused(() => inspectCodexNative(f.profile.path, f.id), code);
    refused(() => prepareCodexNativeFile(f.profile.path, f.id, f.cache), code);
    await assert.rejects(prepareCodexNativeFileAsync(f.profile.path, f.id, f.cache), {code, nativeHistory: true, status: 409});
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(all(f.cache), []);
  }
});

for (const compressed of [false, true]) {
  for (const startup of [false, true]) {
    test((startup ? 'CodexAgent.start' : 'async preparation') + ' yields while reading multi-MB ' +
      (compressed ? 'compressed' : 'plain') + ' history', async t => {
      const f = fixture();
      const rows = Array.from({length: 768}, () => JSON.stringify({text: randomBytes(4096).toString('base64')}));
      const bytes = Buffer.concat([f.raw, Buffer.from(rows.join('\n') + '\n')]);
      const source = compressed ? f.compressed : f.plain;
      const stored = compressed ? zstdCompressSync(bytes) : bytes;
      assert.ok(stored.length > 2 * 1024 * 1024);
      fs.writeFileSync(source, stored);

      let ticks = 0, syncReads = 0;
      let firstRead = true;
      const create = fs.createReadStream, read = fs.readFileSync;
      t.mock.method(fs, 'readFileSync', (file: string, ...args: []) => {
        if (file === f.plain || file === f.compressed || String(file).startsWith(f.cache)) syncReads++;
        return read(file, ...args);
      });
      t.mock.method(fs, 'createReadStream', (...args: Parameters<typeof create>) => {
        const stream = create(...args);
        if (args[0] === source && firstRead) {
          firstRead = false;
          // Only count turns during source I/O, excluding peer startup and RPC waits.
          const tick = () => {
            if (stream.destroyed || stream.readableEnded) return;
            ticks++;
            setImmediate(tick);
          };
          stream.once('data', () => setImmediate(tick));
        }
        return stream;
      });
      try {
        const result = startup ? (await f.agent.start(f.c, f.profile, f.callbacks)).path
          : await prepareCodexNativeFileAsync(f.profile.path, f.id, f.cache);
        assert.equal(result, f.plain);
        assert.ok(ticks >= 2, 'expected multiple event-loop turns during streaming verification');
        assert.equal(syncReads, 0);
        assert.ok(read(f.plain).equals(bytes));
        assert.equal(fs.existsSync(f.compressed), false);
        const backups = all(f.cache).filter(file => file.endsWith('.zst'));
        assert.equal(backups.length, compressed ? 1 : 0);
        if (compressed) assert.ok(read(backups[0]).equals(stored));
      } finally { await f.agent.close(); }
    });
  }
}

test('async preparation rechecks plain and archived files immediately before return or publication', async t => {
  for (const compressed of [false, true]) {
    const f = fixture();
    const file = compressed ? f.compressed : f.plain;
    fs.writeFileSync(file, compressed ? f.stored : f.raw);
    const stat = fs.lstatSync;
    let changed = false;
    const mock = t.mock.method(fs, 'lstatSync', (name: fs.PathLike, opts: {bigint: true}) => {
      if (name === file && !changed && (!compressed || all(path.dirname(file)).some(item => item.includes('.workspace-restore-')))) {
        changed = true;
        fs.appendFileSync(file, '{}\n');
      }
      return stat(name, opts);
    });
    try {
      await assert.rejects(prepareCodexNativeFileAsync(f.profile.path, f.id, f.cache),
        {code: 'CodexNativeHistoryChanged', nativeHistory: true, status: 409});
      assert.ok(changed);
      assert.equal(fs.existsSync(f.plain), !compressed);
      assert.ok(fs.existsSync(file));
    } finally { mock.mock.restore(); }
  }
});

test('async archive promotion preserves a concurrent destination, original archive and verified backup', async t => {
  const f = fixture();
  fs.writeFileSync(f.compressed, f.stored);
  const link = fs.promises.link;
  t.mock.method(fs.promises, 'link', async (src: string, dest: string) => {
    fs.writeFileSync(dest, 'other writer', {flag: 'wx'});
    await link(src, dest);
  });
  await assert.rejects(prepareCodexNativeFileAsync(f.profile.path, f.id, f.cache),
    {code: 'CodexNativeHistoryRestoreFailed', nativeHistory: true, status: 409});
  assert.equal(fs.readFileSync(f.plain, 'utf8'), 'other writer');
  assert.deepEqual(fs.readFileSync(f.compressed), f.stored);
  assert.ok(all(f.cache).some(file => fs.readFileSync(file).equals(f.stored)));
});

test('a same-size change to the staged transcript blocks publication and preserves the archive', async t => {
  const f = fixture();
  fs.writeFileSync(f.compressed, f.stored);
  const create = fs.createWriteStream;
  t.mock.method(fs, 'createWriteStream', (...args: Parameters<typeof create>) => {
    const stream = create(...args);
    if (String(args[0]).startsWith(f.plain + '.workspace-restore-')) {
      stream.once('close', () => fs.writeFileSync(args[0], Buffer.alloc(f.raw.length)));
    }
    return stream;
  });
  await assert.rejects(prepareCodexNativeFileAsync(f.profile.path, f.id, f.cache),
    {code: 'CodexNativeHistoryChanged', nativeHistory: true, status: 409});
  assert.ok(!fs.existsSync(f.plain));
  assert.deepEqual(fs.readFileSync(f.compressed), f.stored);
});

test('closing a Codex agent during async verification prevents a late writer launch', async () => {
  const f = fixture();
  fs.writeFileSync(f.plain, f.raw);
  const start = f.agent.start(f.c, f.profile, f.callbacks);
  await f.agent.close();
  await assert.rejects(start, /Session is closing/);
  assert.equal(f.agent.child, undefined);
  assert.deepEqual(fs.readFileSync(f.plain), f.raw);
});
