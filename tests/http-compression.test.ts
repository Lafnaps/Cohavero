import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {brotliDecompressSync,gunzipSync} from 'node:zlib';
import {setImmediate as immediate} from 'node:timers/promises';
import {json} from '../src/http.ts';
import {acceptedEncoding,encodeBuffer,identityAllowed,resolveStaticAsset,varyEncoding} from '../src/http-encoding.ts';
import viteConfig from '../vite.config.ts';

const payload={text:'Large response with Unicode café 🚀 '.repeat(500)};
async function serverFixture(t:any) {
  const asyncHeaders:boolean[]=[];
  const server=http.createServer((req,res)=>{
    if(req.url==='/sse'){res.writeHead(200,{'Content-Type':'text/event-stream'});res.end('data: preserved\n\n');return;}
    res.setHeader('Vary','Origin');
    json(res,req.url==='/error'?409:200,req.url==='/small'?{ok:true}:payload);
    asyncHeaders.push(!res.headersSent);
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
  const port=(server.address() as any).port;
  const request=(encoding?:string,method='GET',url='/')=>new Promise<{status:number,headers:http.IncomingHttpHeaders,bytes:Buffer}>((resolve,reject)=>{
    const req=http.request({hostname:'127.0.0.1',port,path:url,method,headers:encoding===undefined?{}:{'Accept-Encoding':encoding},agent:false},res=>{
      const chunks:Buffer[]=[];res.on('data',x=>chunks.push(x));res.on('end',()=>resolve({status:res.statusCode!,headers:res.headers,bytes:Buffer.concat(chunks)}));
    });req.on('error',reject);req.end();
  });
  return {request,asyncHeaders};
}

test('quality negotiation honors explicit refusal, wildcard, weights and missing encoding',()=>{
  for(const value of [undefined,'','identity','gzip;q=0','gzip;q=0,br;q=0,*;q=1','*;q=0','br;q=invalid'])assert.equal(acceptedEncoding(value),null,String(value));
  assert.equal(acceptedEncoding('gzip, br'),'br');
  assert.equal(acceptedEncoding('br;q=0.4,gzip;q=0.8'),'gzip');
  assert.equal(acceptedEncoding('br;q=0,*;q=1'),'gzip');
  assert.equal(acceptedEncoding('*;q=0, BR;q=1'),'br');
  assert.equal(acceptedEncoding('br,gzip',['gzip']),'gzip');
  assert.equal(acceptedEncoding('identity;q=1,gzip;q=0.5'),null);
  assert.equal(identityAllowed('identity;q=0'),false);assert.equal(identityAllowed('*;q=0'),false);assert.equal(identityAllowed('identity;q=1,*;q=0'),true);
  assert.equal(varyEncoding('Origin'),'Origin, Accept-Encoding');assert.equal(varyEncoding('origin, accept-encoding'),'origin, accept-encoding');assert.equal(varyEncoding('*'),'*');
});

test('GET JSON asynchronously compresses with exact Unicode body, length and Vary for both encodings',async t=>{
  const f=await serverFixture(t);
  for(const encoding of ['br','gzip']) {
    const r=await f.request(encoding);
    assert.equal(r.headers['content-encoding'],encoding);assert.equal(r.headers['content-length'],String(r.bytes.length));
    assert.equal(r.headers['content-type'],'application/json; charset=utf-8');assert.equal(r.headers['cache-control'],'private, no-cache');assert.equal(r.headers.vary,'Origin, Accept-Encoding');
    assert.deepEqual(JSON.parse((encoding==='br'?brotliDecompressSync(r.bytes):gunzipSync(r.bytes)).toString()),payload);
    assert.ok(r.bytes.length<Buffer.byteLength(JSON.stringify(payload))/5);
  }
  assert.deepEqual(f.asyncHeaders,[true,true],'headers remain unwritten while async zlib work runs');
});

test('missing/refused encoding, small JSON, POST and errors preserve identity response; SSE untouched',async t=>{
  const f=await serverFixture(t);
  for(const [encoding,method,url] of [[undefined,'GET','/'],['br;q=0,gzip;q=0','GET','/'],['br','GET','/small'],['br','POST','/'],['br','GET','/error']] as const) {
    const r=await f.request(encoding,method,url);assert.equal(r.headers['content-encoding'],undefined);
    assert.equal(r.headers['content-length'],String(r.bytes.length));assert.deepEqual(JSON.parse(r.bytes.toString()),url==='/small'?{ok:true}:payload);
    assert.equal(r.status,url==='/error'?409:200);
    if(method==='GET'&&url!=='/error')assert.equal(r.headers.vary,'Origin, Accept-Encoding');
  }
  const sse=await f.request('br','GET','/sse');assert.equal(sse.headers['content-encoding'],undefined);assert.equal(sse.headers['content-type'],'text/event-stream');assert.equal(sse.bytes.toString(),'data: preserved\n\n');
});

test('forbidden identity returns empty 406 or an accepted coding even for small JSON',async t=>{
  const f=await serverFixture(t);
  for(const encoding of ['identity;q=0','*;q=0','br;q=0,gzip;q=0,identity;q=0']) {
    const r=await f.request(encoding);assert.equal(r.status,406);assert.equal(r.bytes.length,0);assert.equal(r.headers['content-length'],'0');assert.equal(r.headers.vary,'Origin, Accept-Encoding');
  }
  const small=await f.request('gzip,identity;q=0','GET','/small');assert.equal(small.status,200);assert.equal(small.headers['content-encoding'],'gzip');assert.deepEqual(JSON.parse(gunzipSync(small.bytes).toString()),{ok:true});
});

test('closing a response during compression cannot write headers or body afterward',async()=>{
  let writes=0;
  const res:any={destroyed:false,writableEnded:false,headersSent:false,req:{method:'GET',headers:{'accept-encoding':'br'}},getHeader:()=>undefined,writeHead:()=>{writes++;},end:()=>{writes++;}};
  json(res,200,payload);assert.equal(writes,0);res.destroyed=true;
  await encodeBuffer(Buffer.from(JSON.stringify(payload)),'br');await immediate();
  assert.equal(writes,0);
  const alreadyClosed:any={destroyed:true,writableEnded:false};assert.doesNotThrow(()=>json(alreadyClosed,200,{bad:BigInt(1)}));
});

test('precompressed static selection keeps MIME/cache/path guards and never selects index sidecars',async t=>{
  const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT||os.tmpdir(),'static-encoding-'));
  const expectedParent=path.resolve(process.env.AW_TEST_ROOT||os.tmpdir());
  t.after(()=>{assert.equal(path.dirname(path.resolve(root)),expectedParent);fs.rmSync(root,{recursive:true,force:true});});
  const assets=path.join(root,'web','assets');fs.mkdirSync(assets,{recursive:true});const web=path.dirname(assets);
  const file=path.join(assets,'index-Ab12Cd34.js'),bytes=Buffer.from('console.log("Unicode café 🚀");\n'.repeat(100));
  fs.writeFileSync(file,bytes);fs.writeFileSync(file+'.br',await encodeBuffer(bytes,'br'));fs.writeFileSync(file+'.gz',await encodeBuffer(bytes,'gzip'));
  fs.writeFileSync(path.join(web,'index.html'),'<html>fresh</html>');fs.writeFileSync(path.join(web,'index.html.br'),'OLD PAIRED HTML');
  for(const encoding of ['br','gzip']) {
    const selected=resolveStaticAsset(web,'/assets/index-Ab12Cd34.js',encoding);
    assert.equal(selected.encoding,encoding);assert.equal(selected.contentType,'text/javascript; charset=utf-8');assert.match(selected.cacheControl,/immutable/);
    const body=fs.readFileSync(selected.file);assert.equal(selected.length,body.length);assert.deepEqual(encoding==='br'?brotliDecompressSync(body):gunzipSync(body),bytes);
  }
  assert.equal(resolveStaticAsset(web,'/assets/index-Ab12Cd34.js','br;q=0,gzip;q=0').file,fs.realpathSync(file));
  assert.equal(resolveStaticAsset(web,'/assets/index-Ab12Cd34.js',undefined).encoding,null);
  const index=resolveStaticAsset(web,'/','br');assert.equal(index.encoding,null);assert.equal(index.cacheControl,'no-cache');assert.equal(fs.readFileSync(index.file,'utf8'),'<html>fresh</html>');
  assert.throws(()=>resolveStaticAsset(web,'/','br,identity;q=0'),(e:any)=>e.status===406);
  fs.writeFileSync(path.join(assets,'plain.css'),'body{}');assert.equal(resolveStaticAsset(web,'/assets/plain.css','br').encoding,null);
  assert.throws(()=>resolveStaticAsset(web,'/assets/plain.css','br,identity;q=0'),(e:any)=>e.status===406);
  assert.throws(()=>resolveStaticAsset(web,'/../../outside.js','br'),(e:any)=>e.status===403);
  const privateRoot=path.join(root,'private');fs.mkdirSync(privateRoot);fs.writeFileSync(path.join(privateRoot,'escape.js.br'),'private');
  fs.symlinkSync(privateRoot,path.join(web,'linked'),'junction');fs.writeFileSync(path.join(privateRoot,'escape.js'),'private original');
  assert.throws(()=>resolveStaticAsset(web,'/linked/escape.js','br'),(e:any)=>e.status===403);
  // File symlinks need a Windows privilege; exercise the sibling realpath guard
  // with the exact resolved target while the original-root escape above uses a real junction.
  const realpath=fs.realpathSync;
  const mocked=t.mock.method(fs,'realpathSync',((input:any,...args:any[])=>String(input)===file+'.br'?path.join(privateRoot,'escape.js.br'):(realpath as any)(input,...args)) as any);
  assert.throws(()=>resolveStaticAsset(web,'/assets/index-Ab12Cd34.js','br'),(e:any)=>e.status===403);
  mocked.mock.restore();
});

test('Vite plugin emits decodable paired assets once and excludes index.html',async()=>{
  const config=viteConfig as any,plugin=config.plugins.find((p:any)=>p.name==='workspace-precompressed-assets');
  const emitted:any[]=[],code='export const value="'+ 'text '.repeat(400)+'";',css='.body{color:red;}\n'.repeat(100);
  const gen = typeof plugin.generateBundle === 'function' ? plugin.generateBundle : plugin.generateBundle.handler;
  await gen.call({emitFile:(asset:any)=>emitted.push(asset)},{},{'assets/main-Ab12Cd34.js':{type:'chunk',code},'assets/main-Ab12Cd34.css':{type:'asset',source:css},'index.html':{type:'asset',source:'<html>'+code+'</html>'}});
  assert.equal(emitted.length,4);assert.ok(emitted.every(x=>!x.fileName.includes('index.html')));
  for(const item of emitted){const decoded=item.fileName.endsWith('.br')?brotliDecompressSync(item.source):gunzipSync(item.source);assert.equal(decoded.toString(),item.fileName.includes('.css.')?css:code);}
});
