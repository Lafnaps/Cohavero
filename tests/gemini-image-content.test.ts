import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';import path from 'node:path';import {createHash,randomUUID} from 'node:crypto';
import {
  GEMINI_IMAGE_BYTES,
  GeminiContentRejectedError,
  assertLocalMaterializedPath,
  geminiContentEvent,
  geminiImageIdentity,
  geminiPromptContent,
} from '../src/gemini-content.ts';
import type {Attachment,Message} from '../src/types.ts';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
function setup(t:test.TestContext){
 assert.ok(process.env.AW_TEST_ROOT);const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'content-'));
 const file=(bytes=png,mime='image/png'):Attachment=>{const id=randomUUID(),p=path.join(root,id);fs.writeFileSync(p,bytes);return {id,name:'fixture',mime,size:bytes.length,sha256:hash(bytes),path:p,createdAt:'2026-01-01T00:00:00Z'};};
 const message=(a:Attachment[],text='Inspect'):Message=>({id:randomUUID(),conversationId:'private',text,attachments:a.map(x=>x.id),role:'user',status:'queued',nativeTurnId:null,createdAt:'2026-01-01T00:00:00Z'});
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return {file,message,root};
}
test('canonical IDs/order and byte identity become ACP image, never URI or path; image-only/multiple/text',async t=>{
 const f=setup(t),a=f.file(),b=f.file();const m=f.message([a,b]);
 assert.deepEqual(await geminiPromptContent(m,[a,b],true),[{type:'text',text:'Inspect'},...Array.from({length:2},()=>({type:'image',mimeType:'image/png',data:png.toString('base64')}))]);
 assert.equal((await geminiPromptContent(f.message([a],''),[a],true)).length,1);
 assert.deepEqual(await geminiPromptContent(f.message([]),[],undefined),[{type:'text',text:'Inspect'}]);
 assert.equal(fs.readFileSync(a.path).equals(png),true);
});
test('binding, identity, MIME, truncated/corrupt, missing, URI, symlink and local budget fail closed',async t=>{
 const f=setup(t),a=f.file();
 for(const cap of [undefined,null,false,1,'true'])await assert.rejects(geminiPromptContent(f.message([a]),[a],cap),/capability/);
 await assert.rejects(geminiPromptContent(f.message([]),[a],true),/binding/);
 await assert.rejects(geminiPromptContent(f.message([a,a]),[a,a],true),/binding/);
 const other=f.file();await assert.rejects(geminiPromptContent(f.message([a,other]),[other,a],true),/binding/);
 for(const change of [{sha256:''},{size:-1},{sha256:'0'.repeat(64)},{size:png.length+1},{mime:'image/jpeg'},{mime:'image/svg+xml'},{path:'data:image/png;base64,'+png.toString('base64')},{path:'https://example.invalid/private.png'},{path:path.join(f.root,'missing')},{size:GEMINI_IMAGE_BYTES+1},{storage:{logicalBytes:1,logicalSha256:a.sha256}}]){
  const changed={...a,...change} as Attachment;await assert.rejects(geminiPromptContent(f.message([changed]),[changed],true));
 }
 const tail=f.file(png.subarray(0,-3));await assert.rejects(geminiPromptContent(f.message([tail]),[tail],true),/truncated/);
 const corrupted=Buffer.from(png);corrupted[45]^=1;const bad=f.file(corrupted);await assert.rejects(geminiPromptContent(f.message([bad]),[bad],true),/checksum/);
 const dir=path.join(f.root,'linked');fs.symlinkSync(f.root,dir,'junction');const linked={...a,path:path.join(dir,path.basename(a.path))};await assert.rejects(geminiPromptContent(f.message([linked]),[linked],true),/linked/);fs.unlinkSync(dir);
});
test('bounded JPEG/WebP containers reject mismatched length or missing end; aggregate budget precedes reads',async t=>{
 const f=setup(t),webp=f.file(Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA','base64'),'image/webp');
 assert.equal((await geminiPromptContent(f.message([webp]),[webp],true))[1].type,'image');
 const truncated=f.file(fs.readFileSync(webp.path).subarray(0,-1),'image/webp');await assert.rejects(geminiPromptContent(f.message([truncated]),[truncated],true),/truncated/);
 const jpeg=f.file(Buffer.from([255,216,255,192,0,8,8,0,1,0,1,1,255,218,0,2,1,255,217]),'image/jpeg');
 assert.equal((await geminiPromptContent(f.message([jpeg]),[jpeg],true))[1].type,'image');
 const cut=f.file(fs.readFileSync(jpeg.path).subarray(0,-1),'image/jpeg');await assert.rejects(geminiPromptContent(f.message([cut]),[cut],true));
 const a={...f.file(),size:GEMINI_IMAGE_BYTES},b=f.file();await assert.rejects(geminiPromptContent(f.message([a,b]),[a,b],true),/budget/);
});
test('image echo fingerprints are strict base64; persisted event excludes image/URI/metadata',()=>{
 const content={type:'image',data:png.toString('base64'),mimeType:'image/png',uri:'https://private.invalid',_meta:{secret:'private'}};
 assert.deepEqual(geminiImageIdentity(content),{mimeType:'image/png',bytes:png.length,sha256:hash(png)});
 for(const data of ['data:image/png;base64,'+content.data,content.data+'\n','!!!!','AB==','A'.repeat(GEMINI_IMAGE_BYTES*2)])assert.equal(geminiImageIdentity({...content,data}),null);
 const frame={jsonrpc:'2.0',method:'session/update',params:{sessionId:'private',update:{sessionUpdate:'user_message_chunk',content}}};
 const safe=JSON.stringify(geminiContentEvent(frame));for(const secret of [content.data,content.uri,'secret'])assert.equal(safe.includes(secret),false);
 assert.equal(frame.params.update.content.data,content.data,'redaction must not alter validation input');
});
test('non-image file attachments pass verified local path and SHA-256 without requiring image capability',async t=>{
 const f=setup(t);
 const txtBytes=Buffer.from('{"server":"192.0.2.10","dns":"198.51.100.53"}\n','utf8');
 const txt:Attachment={...f.file(txtBytes,'text/plain'),name:'ProxyClient - transfer config.txt'};
 const empty:Attachment={...f.file(Buffer.alloc(0),'text/plain'),name:'empty.txt'};
 const bin:Attachment={...f.file(Buffer.from([0x50,0x4b,0x03,0x04]),'application/octet-stream'),name:'bundle.zip'};

 // Works with text + .txt even when imageCapability is false/undefined
 const single=await geminiPromptContent(f.message([txt],'Here is the config'),[txt],false);
 assert.equal(single.length,1);
 assert.equal(single[0].type,'text');
 assert.match(single[0].text,/^Here is the config\n\nAttachment "ProxyClient - transfer config\.txt": /);
 assert(single[0].text.includes(path.resolve(txt.path)));
 assert(single[0].text.includes(`MIME text/plain, ${txt.size} bytes, SHA256 ${txt.sha256}`));

 // Works for file-only message (empty user text) and 0-byte / binary attachments
 const fileOnly=await geminiPromptContent(f.message([empty,bin],''),[empty,bin],undefined);
 assert.equal(fileOnly.length,1);
 assert.equal(fileOnly[0].type,'text');
 assert(fileOnly[0].text.includes('"empty.txt"')&&fileOnly[0].text.includes('"bundle.zip"'));

 // Mixed text + .txt + .png combines text+file note into one text block followed by ACP image
 const img=f.file();
 const mixed=await geminiPromptContent(f.message([txt,img],'Check both'),[txt,img],true);
 assert.equal(mixed.length,2);
 assert.equal(mixed[0].type,'text');
 assert(mixed[0].text.startsWith('Check both\n\nAttachment "ProxyClient - transfer config.txt": '));
 assert.deepEqual(mixed[1],{type:'image',mimeType:'image/png',data:png.toString('base64')});
 await assert.rejects(geminiPromptContent(f.message([txt,img],'Check both'),[txt,img],false),/capability/);

 // Non-image attachments do NOT consume GEMINI_IMAGE_BYTES image budget (>20 MiB verified via streaming hash)
 const largeBuf=Buffer.alloc(GEMINI_IMAGE_BYTES+1024,0x61);
 const largeTxt:Attachment={...f.file(largeBuf,'text/plain'),name:'large.log'};
 const largeRes=await geminiPromptContent(f.message([largeTxt],'Log'),[largeTxt],false);
 assert.equal(largeRes.length,1);
 assert.equal(largeRes[0].type,'text');
 assert(largeRes[0].text.includes(`SHA256 ${largeTxt.sha256}`));

 // Non-image security invariants fail closed (corrupt hash, size mismatch, missing, URI, symlink, storage mismatch)
 for(const change of [{sha256:'0'.repeat(64)},{size:txt.size+1},{size:-1},{path:'https://example.invalid/a.txt'},{path:path.join(f.root,'missing.txt')},{storage:{logicalBytes:1,logicalSha256:txt.sha256}}]){
  const bad={...txt,...change} as Attachment;
  await assert.rejects(geminiPromptContent(f.message([bad],'bad'),[bad],false),/Gemini attachment not submitted:/);
 }
 const dir=path.join(f.root,'linked-txt');fs.symlinkSync(f.root,dir,'junction');
 const linked={...txt,path:path.join(dir,path.basename(txt.path))};
 await assert.rejects(geminiPromptContent(f.message([linked],'bad'),[linked],false),/linked/);
 fs.unlinkSync(dir);
});

test('assertLocalMaterializedPath rejects Windows UNC/device/drive-relative/ADS/URL forms without network access',()=>{
 const rejectedWin=[
  '',
  'relative\\file.txt',
  'C:relative.txt',
  '/root-relative.txt',
  '\\root-relative.txt',
  '\\\\server\\share\\file.png',
  '//server/share/file.png',
  '\\\\?\\UNC\\server\\share\\file.png',
  '//?/UNC/server/share/file.png',
  '\\\\?\\C:\\data\\file.png',
  '\\\\.\\C:\\data\\file.png',
  'file:///C:/data/file.png',
  'data:image/png;base64,AAAA',
  'https://example.invalid/file.png',
  'C:\\data\\file.txt:stream',
  'C:\\data\\bad\u0000name.txt',
 ];
 for(const bad of rejectedWin){
  assert.throws(
   ()=>assertLocalMaterializedPath(bad,reason=>{throw new GeminiContentRejectedError('GEMINI_ATTACHMENT_REJECTED',reason);},'win32'),
   (err:any)=>err instanceof GeminiContentRejectedError && err.permanentPreSubmitRejection===true,
   `Expected win32 rejection for: ${JSON.stringify(bad)}`,
  );
 }
 assert.equal(assertLocalMaterializedPath('C:\\data\\sub\\..\\file.txt',reason=>{throw Error(reason);},'win32'),'C:\\data\\file.txt');
 assert.equal(assertLocalMaterializedPath('C:/Work/Cohavero/data/file.bin',reason=>{throw Error(reason);},'win32'),'C:\\Work\\Cohavero\\data\\file.bin');
 assert.equal(assertLocalMaterializedPath('/var/lib/cohavero/file.bin',reason=>{throw Error(reason);},'linux'),'/var/lib/cohavero/file.bin');
 assert.throws(()=>assertLocalMaterializedPath('//server/share/file.bin',reason=>{throw Error(reason);},'linux'));
});
