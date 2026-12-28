import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {
  DOCUMENT_DIRECTORY_MAX_ENTRIES,
  DOCUMENT_DOWNLOAD_MAX_BYTES,
  DOCUMENT_IMAGE_MAX_BYTES,
  DOCUMENT_LITERAL_TARGET_MAX_CHARS,
  DOCUMENT_PATH_MAX_CHARS,
  DOCUMENT_TEXT_MAX_BYTES,
  DocumentReadError,
  detectRasterImageMime,
  encodeLiteralDocumentTarget,
  listProjectFiles,
  openDocumentDownload,
  previewProjectFile,
  readBoundedImageDescriptor,
  readBoundedTextDescriptor,
  readDocument,
  readDocumentImage,
  safeProjectFile,
} from '../src/document-reader.ts';
import {
  documentFragment,
  documentLinkPath,
  isDirectDownloadDocumentLink,
  isDocumentLink,
  isLineReferenceFragment,
  isPreviewableDocumentPath,
  isTextDocumentFileName,
  isTextDocumentPath,
  parseDocumentLineFragment,
} from '../src/document-links.ts';
import {
  getLoadedConfigFile,
  normalizeValidatedLocalRoot,
  readConfig,
  validateStartupConfigObject,
} from '../src/config.ts';
import {writeManagerRouteError} from '../src/http.ts';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
  'base64',
);
const JPEG_MIN = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const WEBP_MIN = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x14, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from('VP8 ')]);
const GIF_MIN = Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;', 'binary');

const ALPHA_PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const testRoot=fs.mkdtempDisposableSync(path.join(fs.realpathSync(process.env.AW_TEST_ROOT || os.tmpdir()),'docs-'));
after(()=>testRoot.remove());

function fixture(){
  const root=fs.mkdtempSync(path.join(testRoot.path,'documents-'));
  const projects=path.join(root,'Projects'),project=path.join(projects,'Alpha'),cwd=path.join(root,'source');
  for(const p of [path.join(project,'.cohavero'),path.join(project,'Entities'),path.join(project,'Docs'),cwd])fs.mkdirSync(p,{recursive:true});
  fs.writeFileSync(path.join(project,'.cohavero','project.json'),JSON.stringify({
    schemaVersion:1,projectId:ALPHA_PROJECT_ID,name:'Alpha',description:'Test project',revision:1,
  }));
  fs.writeFileSync(path.join(project,'Entities','Alpha.md'),`---\nentity: Alpha\nworkdir: ${cwd}\n---\n`);
  const text='# Report\n\n## Limits\n\nDocument body.\n';
  const doc=path.join(project,'Docs','Café report.md');fs.writeFileSync(doc,text);
  fs.writeFileSync(path.join(project,'Memory.md'),'Memory');fs.writeFileSync(path.join(cwd,'source.ts'),'export const example=1;');
  return {cfg:{projects,work:path.join(root,'work'),testMode:true} as any,root,project,projectId:ALPHA_PROJECT_ID,doc,text,cwd};
}

test('download hints use the final filename, with the same text and raster formats as the reader',()=>{
  for (const ext of ['exe','zip','pdf','bin','7z','msi','dll','tar','gz','zst']) {
    for (const target of [`Docs/a.${ext}`,`file:///C:/Example/a.${ext.toUpperCase()}:12:5?x=.ts#end`]) {
      assert.equal(isDirectDownloadDocumentLink(target),true,target);
      assert.equal(isPreviewableDocumentPath(target),false,target);
    }
  }
  assert.ok(isDirectDownloadDocumentLink('C:\\Example\\setup%2Eex\u200be%E2%80%8B#L4'));
  for (const ext of ['md','cs','ts','tsx','log','html','svg','ps1','png','jpg','jpeg','gif','webp']) {
    const target=`file:///C:/Example/a.${ext.toUpperCase()}:12:5?x=.exe#end.zip`;
    assert.equal(isDirectDownloadDocumentLink(target),false,target);
    assert.equal(isPreviewableDocumentPath(target),true,target);
  }
  for (const target of ['LICENSE','dir.zip/README','.env','file:///C:/dir.txt/README:3#part.exe','#fragment.zip']) {
    assert.equal(isDirectDownloadDocumentLink(target),false,target);
  }
});

const binary=Buffer.from([0x4d,0x5a,0,1,2,0xff,0x80]);
async function checkDownload(doc:ReturnType<typeof openDocumentDownload>,file:string) {
  const chunks:Buffer[]=[];
  for await (const chunk of fs.createReadStream('',{fd:doc.fd,autoClose:true})) chunks.push(chunk);
  assert.equal(doc.path,file);
  assert.equal(doc.name,path.basename(file));
  assert.equal(doc.size,binary.length);
  assert.deepEqual(Buffer.concat(chunks),binary);
}

test('binary metadata and downloads preserve exact bytes without exposing them via preview or raw',async()=>{
  const f=fixture();
  for(const name of ['RTX6000D-QuickCheck.exe','binary.log','data.dat','LICENSE']) {
    const file=path.join(f.project,'Docs',name);
    fs.writeFileSync(file,binary);
    const target=pathToFileURL(file).href+':12:5?source=test#here';
    assert.deepEqual(readDocument(f.cfg,target),{
      kind:'download',path:file,name,size:binary.length,text:'',markdown:false,fragment:'here',line:12,
    });
    await checkDownload(openDocumentDownload(f.cfg,target),file);
    await checkDownload(openDocumentDownload(f.cfg,name,f.projectId,f.doc),file);
    assert.throws(()=>readDocumentImage(f.cfg,target),{code:'DOCUMENT_UNSUPPORTED_RAW',status:400});
  }
});

test('download metadata and open enforce protected paths, staging isolation, root and file boundaries',()=>{
  const f=fixture();
  const denied=(target:string,code:string,status:number)=>{
    for (const fn of [readDocument,openDocumentDownload]) {
      assert.throws(()=>fn(f.cfg,target,f.projectId),(err:any)=>
        err instanceof DocumentReadError && err.code===code && err.status===status,target);
    }
  };
  for (const name of ['Private/app.exe','Secrets/data.bin','auth.json','.env','.env.local','credentials.json','.codex-work/key.zip']) {
    const file=path.join(f.project,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,binary);
    denied(pathToFileURL(file).href,'DOCUMENT_PROTECTED',403);
    denied(name,'DOCUMENT_PROTECTED',403);
  }
  for (const dir of ['backup-exports','profile-transfers']) {
    const file=path.join(f.cfg.work,dir,'export.zip');
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,binary);
    denied(file,'DOCUMENT_PROTECTED',403);
    assert.throws(()=>openDocumentDownload(f.cfg,file),(e:any)=>e.localPath===undefined);
  }
  const outside=path.join(f.root,'outside.exe');
  fs.writeFileSync(outside,binary);
  assert.throws(()=>openDocumentDownload(f.cfg,outside),/outside project directories/);
  assert.throws(()=>openDocumentDownload(f.cfg,'../../../outside.exe',f.projectId,f.doc),/outside project directories/);
  assert.throws(()=>openDocumentDownload(f.cfg,'file://other/share/app.exe'),/Network files/);
  assert.throws(()=>openDocumentDownload(f.cfg,f.doc+':stream'));
  const link=path.join(f.project,'link');
  fs.symlinkSync(f.root,link,'junction');
  denied(path.join(link,'outside.exe'),'DOCUMENT_LINK_UNAVAILABLE',403);
  denied('link/outside.exe','DOCUMENT_LINK_UNAVAILABLE',403);
  const internalLink=path.join(f.project,'linked-docs');
  fs.symlinkSync(path.dirname(f.doc),internalLink,'junction');
  denied(path.join(internalLink,path.basename(f.doc)),'DOCUMENT_LINK_UNAVAILABLE',403);
  denied(path.join(f.project,'missing.exe'),'DOCUMENT_NOT_FOUND',404);
  assert.throws(()=>openDocumentDownload(f.cfg,path.join(f.project,'Docs')),{code:'DOCUMENT_NOT_FILE',status:400});
  assert.throws(()=>readDocumentImage(f.cfg,path.join(f.project,'Docs')),{code:'DOCUMENT_UNSUPPORTED_RAW',status:400});
  assert.equal(readDocument(f.cfg,path.join(f.project,'Docs')).kind,'directory');
  const huge=path.join(f.project,'huge.bin');
  fs.writeFileSync(huge,'');
  assert.equal(DOCUMENT_DOWNLOAD_MAX_BYTES,256*1024*1024);
  fs.truncateSync(huge,DOCUMENT_DOWNLOAD_MAX_BYTES);
  const hugeDoc=readDocument(f.cfg,huge);
  assert.equal(hugeDoc.kind,'download');
  assert.equal(hugeDoc.size,DOCUMENT_DOWNLOAD_MAX_BYTES);
  fs.truncateSync(huge,DOCUMENT_DOWNLOAD_MAX_BYTES+1);
  denied(huge,'DOCUMENT_DOWNLOAD_TOO_LARGE',400);
  assert.throws(()=>openDocumentDownload({...f.cfg,restorePendingEnvironmentConfirm:true},huge),
    {code:'DOCUMENT_LINK_UNAVAILABLE',status:503});
});

test('downloads reject a link at the final path even when its target is in the project',()=>{
  const f=fixture();
  const link=path.join(f.project,'link.exe');
  try { fs.symlinkSync(f.doc,link,'file'); }
  catch(e:any) {
    if(process.platform!=='win32' || e.code!=='EPERM') throw e;
    // Windows can create a junction without the file symlink privilege.
    fs.symlinkSync(path.dirname(f.doc),link,'junction');
  }
  assert.throws(()=>openDocumentDownload(f.cfg,link),{code:'DOCUMENT_LINK_UNAVAILABLE',status:403});
});

test('a change between descriptor and path checks rejects the download and closes the descriptor',(t)=>{
  const f=fixture();
  const file=path.join(f.project,'changed.bin');
  fs.writeFileSync(file,binary);
  const ino=fs.statSync(file,{bigint:true}).ino;
  const fstat=fs.fstatSync;
  let opened=-1;
  t.mock.method(fs,'fstatSync',(fd:number,options:{bigint:true})=>{
    const stat=fstat(fd,options);
    if (stat.ino===ino) {
      opened=fd;
      fs.appendFileSync(file,'x');
    }
    return stat;
  });
  assert.throws(()=>openDocumentDownload(f.cfg,file),{code:'DOCUMENT_CHANGED',status:409});
  assert.ok(opened>=0);
  assert.throws(()=>fstat(opened),{code:'EBADF'});
});

test('Windows, file and relative report links resolve the same original UTF-8 document',()=>{
  const f=fixture();
  for(const target of [f.doc,f.doc.replaceAll('\\','/'),'/'+f.doc.replaceAll('\\','/'),pathToFileURL(f.doc).href,'Docs/Café report.md',encodeURI('Docs/Café report.md')]){
    const result=readDocument(f.cfg,target,f.projectId);assert.equal(result.kind,'text');assert.equal(result.text,f.text,target);assert.equal(result.markdown,true);assert.equal(result.path,f.doc);
  }
  assert.equal(readDocument(f.cfg,f.doc+':12').line,12);
  assert.equal(readDocument(f.cfg,f.doc+'#limits').fragment,'limits');
  assert.equal(readDocument(f.cfg,'#limits',f.projectId,f.doc).text,f.text);
  assert.equal(readDocument(f.cfg,'../Memory.md',f.projectId,f.doc).text,'Memory');
  assert.equal(readDocument(f.cfg,'source.ts',f.projectId).text,'export const example=1;');
  const archive=path.join(path.dirname(f.cfg.projects),'_archive','older');fs.mkdirSync(archive,{recursive:true});
  fs.writeFileSync(path.join(archive,'REPORT.md'),'Previous public report');
  assert.equal(readDocument(f.cfg,'../../../_archive/older/REPORT.md',f.projectId,f.doc).text,'Previous public report');
});

test('document viewer rejects missing, ambiguous, private and escaped targets without reading them',()=>{
  const f=fixture();
  assert.throws(()=>readDocument(f.cfg,'Docs/missing.md',f.projectId),/Document not found/);
  assert.throws(()=>readDocument(f.cfg,'Docs/missing.md'),/Project is unknown/);
  fs.writeFileSync(path.join(f.project,'same.md'),'one');fs.writeFileSync(path.join(f.cwd,'same.md'),'two');
  assert.throws(()=>readDocument(f.cfg,'same.md',f.projectId),/Multiple files/);
  const outside=path.join(f.root,'outside.md');fs.writeFileSync(outside,'outside');
  assert.throws(()=>readDocument(f.cfg,outside),/outside project directories/);
  for(const name of ['auth.json','note.txt:stream','Secrets/note.md','Private/note.md']){
    const file=path.join(f.project,name);
    if(!name.includes(':')){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'synthetic fixture');}
    assert.throws(()=>readDocument(f.cfg,file));
  }
  fs.symlinkSync(f.root,path.join(f.project,'escape'),'junction');
  assert.throws(()=>readDocument(f.cfg,path.join(f.project,'escape','outside.md')));
  for(const target of ['javascript:alert(1)','data:text/html,hi','file://remote/share/file.md','%ZZ'])assert.throws(()=>readDocument(f.cfg,target,f.projectId));
  const large=path.join(f.project,'large.md');fs.writeFileSync(large,'x'.repeat(1024*1024+1));assert.throws(()=>readDocument(f.cfg,large),/1 MB/);
});

test('protected folders return DOCUMENT_PROTECTED (403) with localPath and no existence oracle',()=>{
  const f=fixture();
  const secretExisting=path.join(f.project,'Secrets','sample','Host-Sample.png');
  const secretMissing=path.join(f.project,'Secrets','sample','Does-Not-Exist.png');
  fs.mkdirSync(path.dirname(secretExisting),{recursive:true});
  fs.writeFileSync(secretExisting,PNG_1X1);

  for(const target of [secretExisting, pathToFileURL(secretExisting).href, secretMissing, pathToFileURL(secretMissing).href]){
    assert.throws(
      ()=>readDocument(f.cfg,target,f.projectId),
      (err:any)=>{
        assert(err instanceof DocumentReadError);
        assert.equal(err.code,'DOCUMENT_PROTECTED');
        assert.equal(err.status,403);
        assert.match(err.message,/protected directory/);
        assert.equal(err.localPath, target.includes('Does-Not-Exist') ? secretMissing : secretExisting);
        return true;
      },
    );
    assert.throws(
      ()=>readDocumentImage(f.cfg,target,f.projectId),
      (err:any)=>err instanceof DocumentReadError && err.code==='DOCUMENT_PROTECTED' && err.status===403,
    );
  }
  // Relative secret paths (including full .codex* and .claude* families) fail identically without probing disk existence
  for(const rel of [
    'Secrets/sample/Host-Sample.png','Secrets/sample/NoSuchFile.conf','Private/secret.txt',
    '.codex/auth.json','.codex-work/config.toml','.codex2/notes.md','.codex_backup/token.txt',
    '.claude/settings.json','.claude-pro/notes.md','.claude.bak/key.txt','.claude_test/data.png',
  ]){
    assert.throws(
      ()=>readDocument(f.cfg,rel,f.projectId),
      (err:any)=>err instanceof DocumentReadError && err.code==='DOCUMENT_PROTECTED' && err.status===403 && err.localPath===path.resolve(f.project,rel),
    );
    assert.throws(
      ()=>readDocumentImage(f.cfg,rel.endsWith('.png')?rel:rel+'.png',f.projectId),
      (err:any)=>err instanceof DocumentReadError && err.code==='DOCUMENT_PROTECTED' && err.status===403,
    );
    // Parity with safeProjectFile() on the project-file boundary
    assert.throws(()=>safeProjectFile(f.project,rel,true),/not accessible in project preview/);
  }
  // Symlinks/junctions to existing Secrets, dangling targets, or outside roots must produce ONE uniform 403 DOCUMENT_LINK_UNAVAILABLE without localPath
  const linkSecret=path.join(f.project,'Docs','link-secret');
  const linkMissing=path.join(f.project,'Docs','link-dangling');
  const linkOutside=path.join(f.project,'Docs','link-outside');
  fs.symlinkSync(path.join(f.project,'Secrets'),linkSecret,'junction');
  fs.symlinkSync(path.join(f.root,'never-existed-dir'),linkMissing,'junction');
  fs.symlinkSync(f.root,linkOutside,'junction');
  const linkResponses:Array<{status:number;code:string;message:string;localPath:unknown}>=[];
  for(const target of [
    path.join(linkSecret,'sample','Host-Sample.png'),
    path.join(linkMissing,'sample','Host-Sample.png'),
    path.join(linkOutside,'outside.png'),
    'Docs/link-secret/sample/Host-Sample.png',
    'Docs/link-dangling/sample/Host-Sample.png',
  ]){
    for(const fn of [()=>readDocument(f.cfg,target,f.projectId), ()=>readDocumentImage(f.cfg,target,f.projectId)]){
      let caught:any;
      assert.throws(fn,(err:any)=>{caught=err;return true;});
      assert(caught instanceof DocumentReadError);
      linkResponses.push({status:caught.status,code:caught.code,message:caught.message,localPath:caught.localPath});
    }
  }
  for(const r of linkResponses){
    assert.deepEqual(r,{
      status:403,
      code:'DOCUMENT_LINK_UNAVAILABLE',
      message:'Symbolic links and reparse points are not accessible in project preview.',
      localPath:undefined,
    });
  }
});

test('non-secret raster images resolve and stream safely with magic-byte and size validation',()=>{
  const f=fixture();
  assert.equal(detectRasterImageMime(PNG_1X1),'image/png');
  assert.equal(detectRasterImageMime(JPEG_MIN),'image/jpeg');
  assert.equal(detectRasterImageMime(WEBP_MIN),'image/webp');
  assert.equal(detectRasterImageMime(GIF_MIN),'image/gif');
  assert.equal(detectRasterImageMime(Buffer.from('<html><script>alert(1)</script></html>')),null);

  const imgPng=path.join(f.project,'Docs','Café diagram.png');
  const imgJpg=path.join(f.project,'Docs','photo.jpg');
  const imgWebp=path.join(f.project,'Docs','shot.webp');
  const imgGif=path.join(f.project,'Docs','anim.gif');
  fs.writeFileSync(imgPng,PNG_1X1);
  fs.writeFileSync(imgJpg,JPEG_MIN);
  fs.writeFileSync(imgWebp,WEBP_MIN);
  fs.writeFileSync(imgGif,GIF_MIN);

  for(const target of [imgPng, pathToFileURL(imgPng).href, 'Docs/Café diagram.png']){
    const meta=readDocument(f.cfg,target,f.projectId);
    assert.equal(meta.kind,'image');
    assert.equal(meta.mime,'image/png');
    assert.equal(meta.name,'Café diagram.png');
    assert.equal(meta.size,PNG_1X1.length);
    assert.equal(meta.markdown,false);
    const raw=readDocumentImage(f.cfg,target,f.projectId);
    assert.equal(raw.mime,'image/png');
    assert.deepEqual(raw.bytes,PNG_1X1);
  }
  assert.equal(readDocumentImage(f.cfg,imgJpg,f.projectId).mime,'image/jpeg');
  assert.equal(readDocumentImage(f.cfg,imgWebp,f.projectId).mime,'image/webp');
  assert.equal(readDocumentImage(f.cfg,imgGif,f.projectId).mime,'image/gif');

  // HTML renamed to .png is rejected by magic bytes
  const fakePng=path.join(f.project,'Docs','fake.png');
  fs.writeFileSync(fakePng,'<!doctype html><script>alert(1)</script>');
  assert.throws(
    ()=>readDocument(f.cfg,fakePng,f.projectId),
    (err:any)=>err instanceof DocumentReadError && err.code==='DOCUMENT_INVALID_IMAGE',
  );
  assert.throws(
    ()=>readDocumentImage(f.cfg,fakePng,f.projectId),
    (err:any)=>err instanceof DocumentReadError && err.code==='DOCUMENT_INVALID_IMAGE',
  );

  // Exact 10 MiB boundary is allowed; 10 MiB + 1 byte is rejected; mid-read growth over 10 MiB is rejected on the open fd
  const exactPng=path.join(f.project,'Docs','exact-10mib.png');
  const exactBuf=Buffer.alloc(DOCUMENT_IMAGE_MAX_BYTES);
  PNG_1X1.copy(exactBuf,0);
  fs.writeFileSync(exactPng,exactBuf);
  assert.equal(readDocumentImage(f.cfg,exactPng,f.projectId).size,DOCUMENT_IMAGE_MAX_BYTES);

  const bigPng=path.join(f.project,'Docs','huge.png');
  const bigBuf=Buffer.alloc(DOCUMENT_IMAGE_MAX_BYTES+16);
  PNG_1X1.copy(bigBuf,0);
  fs.writeFileSync(bigPng,bigBuf);
  assert.throws(
    ()=>readDocument(f.cfg,bigPng,f.projectId),
    (err:any)=>err instanceof DocumentReadError && err.code==='DOCUMENT_TOO_LARGE' && err.downloadable===true,
  );

  // Simulate file growing past maxBytes AFTER fstatSync while reading from the open descriptor
  const growingPng=path.join(f.project,'Docs','growing.png');
  fs.writeFileSync(growingPng,PNG_1X1);
  let calls=0;
  assert.throws(
    ()=>readBoundedImageDescriptor(growingPng,64,(fd,buf,off,len,pos)=>{
      calls++;
      if(calls===1){PNG_1X1.subarray(0,32).copy(buf,off);return 32;}
      if(calls===2){buf.fill(0x41,off,off+33);return 33;}
      return 0;
    }),
    (err:any)=>err instanceof DocumentReadError && err.code==='DOCUMENT_TOO_LARGE',
  );
  // Simulate file replaced/modified during descriptor read -> DOCUMENT_CHANGED (409)
  let mutated=false;
  assert.throws(
    ()=>readBoundedImageDescriptor(growingPng,1024,(fd,buf,off,len,pos)=>{
      const n=fs.readSync(fd,buf,off,len,pos);
      if(n>0&&!mutated){mutated=true;fs.appendFileSync(growingPng,Buffer.from('X'));}
      return n;
    }),
    (err:any)=>err instanceof DocumentReadError && err.code==='DOCUMENT_CHANGED' && err.status===409,
  );

  // P2-2: Simulate open PNG renamed away before final stat check -> DOCUMENT_CHANGED (409), NOT raw ENOENT/400
  const renameSrc=path.join(f.project,'Docs','rename-me.png');
  const renameDst=path.join(f.project,'Docs','renamed-away.png');
  fs.writeFileSync(renameSrc,PNG_1X1);
  let renamed=false;
  assert.throws(
    ()=>readBoundedImageDescriptor(renameSrc,1024,(fd,buf,off,len,pos)=>{
      const n=fs.readSync(fd,buf,off,len,pos);
      if(n>0&&!renamed){renamed=true;fs.renameSync(renameSrc,renameDst);}
      return n;
    }),
    (err:any)=>err instanceof DocumentReadError && err.code==='DOCUMENT_CHANGED' && err.status===409,
  );
  // Missing file before open still produces 404 DOCUMENT_NOT_FOUND
  assert.throws(
    ()=>readBoundedImageDescriptor(path.join(f.project,'Docs','never-existed.png')),
    (err:any)=>err instanceof DocumentReadError && err.code==='DOCUMENT_NOT_FOUND' && err.status===404,
  );

  // P1: safeProjectFile rejects a symlink/junction root itself
  const rootLinkSecret=path.join(f.project,'Docs','j-safe-root');
  fs.symlinkSync(path.join(f.project,'Secrets'),rootLinkSecret,'junction');
  assert.throws(()=>safeProjectFile(rootLinkSecret,'k.png'),/not accessible/i);

  // Non-image file rejected by readDocumentImage
  assert.throws(
    ()=>readDocumentImage(f.cfg,f.doc,f.projectId),
    (err:any)=>err instanceof DocumentReadError && err.code==='DOCUMENT_UNSUPPORTED_RAW',
  );
});

test('Markdown classification preserves file links without treating web protocols or attachment routes as documents',()=>{
  for(const target of ['C:/SampleVault/Demo/Docs/report.md','/C:/Work/report.md:12','file:///C:/note.md','file:///C:/Docs/chart.png','Docs/report.md','../Memory.md'])assert(isDocumentLink(target),target);
  for(const target of [
    '','https://example.com','mailto:a@example.com','javascript:alert(1)','\u200bjavascript:alert(1)','data:text/html,hello','//example.com/file',
    '/api/files/123','\u200b/api/files/22222222-2222-4222-8222-222222222222','%E2%80%8B/api/files/22222222-2222-4222-8222-222222222222',
    '↗/api/files/abc','%E2%86%97/api/files/abc','\\/api/files/abc','../api/files/abc','</api/files/abc>',
    '<http://198.51.100.11:47830/api/files/33333333-3333-4333-8333-333333333333>','#heading',
  ])assert(!isDocumentLink(target),target);
  assert.equal(documentFragment('Café: limits!'),'café-limits');
});

test('document reader strips invisible zero-width chars and supports host-validated strict Work root safely',async()=>{
  const f=fixture();
  // Invisible Unicode characters around local/relative paths do not trigger false ENOENT
  assert.equal(readDocument(f.cfg,'\u200b'+f.doc,f.projectId).text,f.text);
  assert.equal(readDocument(f.cfg,'%E2%80%8BDocs/Café report.md',f.projectId).text,f.text);
  assert.equal(readDocument(f.cfg,'\ufeff'+pathToFileURL(f.doc).href,f.projectId).text,f.text);

  // Set up an isolated strict storage-paths.json tree where Knowledge and Root/Work are disjoint,
  // cfg.work is Work/Cohavero, and a sibling project lives under Work/Mobile.
  const vaultRoot=path.join(f.root,'Vault');
  const strictProjects=path.join(vaultRoot,'Projects');
  const strictAlpha=path.join(strictProjects,'Alpha');
  for(const d of [path.join(strictAlpha,'.cohavero'),path.join(strictAlpha,'Entities')])fs.mkdirSync(d,{recursive:true});
  fs.writeFileSync(path.join(strictAlpha,'.cohavero','project.json'),JSON.stringify({
    schemaVersion:1,projectId:ALPHA_PROJECT_ID,name:'Alpha',description:'Test project',revision:1,
  }));
  fs.writeFileSync(path.join(strictAlpha,'Entities','Alpha.md'),`---\nentity: Alpha\nworkdir: ${f.cwd}\n---\n`);

  const dataRoot=path.join(f.root,'StorageRoot');
  const workRoot=path.join(dataRoot,'Work');
  const appWork=path.join(workRoot,'Cohavero');
  const mobileWork=path.join(workRoot,'Mobile','2026-12-14-SampleRelease');
  const mobileSecrets=path.join(workRoot,'Mobile','Secrets');
  const internalStaging=path.join(appWork,'backup-exports');
  const cacheRoot=path.join(dataRoot,'Cache');
  const runtimeRoot=path.join(dataRoot,'Runtime');
  const archivesRoot=path.join(dataRoot,'Archives');
  const toolsRoot=path.join(dataRoot,'Tools');
  for(const d of [appWork,mobileWork,mobileSecrets,internalStaging,cacheRoot,runtimeRoot,archivesRoot,toolsRoot])fs.mkdirSync(d,{recursive:true});
  const helper=path.join(toolsRoot,'workspace-helper.ps1');
  fs.writeFileSync(helper,'# helper');
  const storagePathsFile=path.join(dataRoot,'storage-paths.json');
  fs.writeFileSync(storagePathsFile,JSON.stringify({
    Version:1,
    Directive:'POLICY-SYNTH-1',
    HostName:os.hostname().toUpperCase(),
    Knowledge:vaultRoot,
    Root:dataRoot,
    Work:workRoot,
    Cache:cacheRoot,
    Runtime:runtimeRoot,
    Archives:archivesRoot,
    Helper:helper,
    ArchivesDelivery:'test',
  },null,2));

  const postPath=path.join(mobileWork,'release-notes.md');
  fs.writeFileSync(postPath,'# Sample release notes\n');
  const secretPath=path.join(mobileSecrets,'token.txt');
  fs.writeFileSync(secretPath,'secret');
  const stagingPath=path.join(internalStaging,'export.json');
  fs.writeFileSync(stagingPath,'{}');
  const outsideFile=path.join(cacheRoot,'scratch.txt');
  fs.writeFileSync(outsideFile,'scratch');
  const workJunction=path.join(mobileWork,'escape-link');
  fs.symlinkSync(cacheRoot,workJunction,'junction');

  const cfgStrict={...f.cfg,projects:strictProjects,work:appWork,testMode:true,storagePathsFile} as any;
  const opened=readDocument(cfgStrict,postPath,f.projectId);
  assert.equal(opened.kind,'text');
  assert.equal(opened.text,'# Sample release notes\n');
  assert.equal(opened.markdown,true);
  const installer=path.join(mobileWork,'setup.exe');
  fs.writeFileSync(installer,binary);
  assert.equal(readDocument(cfgStrict,installer).kind,'download');
  await checkDownload(openDocumentDownload(cfgStrict,pathToFileURL(installer).href),installer);

  // Security boundaries under strict Work root remain strictly enforced
  for(const target of [secretPath,stagingPath]) {
    assert.throws(()=>openDocumentDownload(cfgStrict,target),{code:'DOCUMENT_PROTECTED',status:403});
  }
  assert.throws(()=>openDocumentDownload(cfgStrict,outsideFile),/outside project directories/);
  assert.throws(()=>openDocumentDownload(cfgStrict,path.join(workJunction,'scratch.txt')),{code:'DOCUMENT_LINK_UNAVAILABLE',status:403});
  assert.throws(()=>readDocument(cfgStrict,secretPath,f.projectId),(err:any)=>err instanceof DocumentReadError && err.code==='DOCUMENT_PROTECTED' && err.status===403);
  assert.throws(()=>readDocument(cfgStrict,stagingPath,f.projectId),(err:any)=>err instanceof DocumentReadError && err.code==='DOCUMENT_PROTECTED' && err.status===403);
  assert.throws(()=>readDocument(cfgStrict,outsideFile,f.projectId),/outside project directories/);
  assert.throws(()=>readDocument(cfgStrict,path.join(workJunction,'scratch.txt'),f.projectId),(err:any)=>err instanceof DocumentReadError && err.code==='DOCUMENT_LINK_UNAVAILABLE' && err.status===403);
});

test('auditAllowedWorkdirs and documentAllowedRoots unlock code repo links with dotfiles, line ranges, and strict boundaries', async () => {
  const f = fixture();
  // Create a Vault-rooted entity (cwd === f.project) with separate code repo in auditAllowedWorkdirs,
  // plus a second standalone repo in documentAllowedRoots and a second project Beta to verify isolation.
  const codeRepo = path.join(f.root, 'CodeRepo');
  const entityRepo = path.join(f.root, 'EntityScopedRepo');
  const headerDir = path.join(codeRepo, 'tests', 'common', 'include', 'ts', 'test');
  const extraRepo = path.join(f.root, 'ExtraRepo');
  const betaProject = path.join(f.cfg.projects, 'Beta');
  const BETA_PROJECT_ID = '22222222-2222-4222-8222-222222222222';
  for (const d of [headerDir, entityRepo, extraRepo, path.join(betaProject, '.cohavero'), path.join(betaProject, 'Entities')]) {
    fs.mkdirSync(d, {recursive: true});
  }
  fs.writeFileSync(path.join(betaProject, '.cohavero', 'project.json'), JSON.stringify({
    schemaVersion: 1, projectId: BETA_PROJECT_ID, name: 'Beta', description: 'Other project', revision: 1,
  }));
  fs.writeFileSync(path.join(betaProject, 'Entities', 'Beta.md'), `---\nentity: Beta\nworkdir: ${betaProject}\n---\n`);

  const hppFile = path.join(headerDir, 'scoped_no_alloc.hpp');
  fs.writeFileSync(hppFile, '#pragma once\nstruct ScopedNoAlloc {};\n');
  const entityFile = path.join(entityRepo, 'entity-only.cc');
  fs.writeFileSync(entityFile, 'int entityOnly() { return 1; }\n');
  const clangFormat = path.join(codeRepo, '.clang-format');
  fs.writeFileSync(clangFormat, 'BasedOnStyle: LLVM\nColumnLimit: 100\n');
  const clangTidy = path.join(codeRepo, '.clang-tidy');
  fs.writeFileSync(clangTidy, 'Checks: "bugprone-*"\n');
  const makefile = path.join(codeRepo, 'Makefile');
  fs.writeFileSync(makefile, 'all:\n\techo ok\n');
  const binArtifact = path.join(codeRepo, 'artifact.bin');
  fs.writeFileSync(binArtifact, binary);
  const npmrc = path.join(codeRepo, '.npmrc');
  fs.writeFileSync(npmrc, '//registry.example.invalid/:_authToken=synthetic\n');
  const pypirc = path.join(codeRepo, '.pypirc');
  fs.writeFileSync(pypirc, '[pypi]\npassword = synthetic\n');
  const netrc = path.join(codeRepo, '.netrc');
  fs.writeFileSync(netrc, 'machine example.invalid login user password synthetic\n');
  const envSecret = path.join(codeRepo, '.env');
  fs.writeFileSync(envSecret, 'SECRET=1\n');
  const privateFile = path.join(codeRepo, 'Private', 'secret.hpp');
  fs.mkdirSync(path.dirname(privateFile), {recursive: true});
  fs.writeFileSync(privateFile, 'secret');
  const extraFile = path.join(extraRepo, 'book.cpp');
  fs.writeFileSync(extraFile, 'int main() { return 0; }\n');
  const betaDoc = path.join(betaProject, 'Docs', 'beta-note.md');
  fs.mkdirSync(path.dirname(betaDoc), {recursive: true});
  fs.writeFileSync(betaDoc, '# Beta\n');

  // Re-point Alpha entity cwd to Vault folder (mirroring Vault-rooted lanes).
  fs.writeFileSync(path.join(f.project, 'Entities', 'Alpha.md'), `---\nentity: Alpha\nworkdir: ${f.project}\n---\n`);

  // Without auditAllowedWorkdirs / documentAllowedRoots, codeRepo throws structured DocumentReadError('outsideProjects').
  assert.throws(
    () => readDocument(f.cfg, pathToFileURL(hppFile).href, f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'outsideProjects' && err.errorKey === 'document.outsideProjects' && err.status === 400,
  );

  // With auditAllowedWorkdirs (project key + project/entity key) and documentAllowedRoots configured, code repo links resolve cleanly.
  const cfgWithRepos = {
    ...f.cfg,
    auditAllowedWorkdirs: {
      [f.projectId]: [codeRepo, 'relative/ignored', path.parse(codeRepo).root],
      [`${f.projectId}/Alpha`]: [entityRepo],
    },
    documentAllowedRoots: [extraRepo],
  } as any;

  const hppDoc = readDocument(cfgWithRepos, pathToFileURL(hppFile).href, f.projectId);
  assert.equal(hppDoc.kind, 'text');
  assert.equal(hppDoc.name, 'scoped_no_alloc.hpp');
  assert.match(hppDoc.text, /ScopedNoAlloc/);

  // R2-03: Relative links enforce project-scoped audit roots across bare names, parent-relative traversal,
  // and base-relative Markdown links, while preserving explicitly shared documentAllowedRoots.
  const relHpp = readDocument(cfgWithRepos, 'tests/common/include/ts/test/scoped_no_alloc.hpp', f.projectId);
  assert.equal(relHpp.kind, 'text');
  assert.equal(relHpp.path, hppFile);
  const relEntity = readDocument(cfgWithRepos, 'entity-only.cc', f.projectId);
  assert.equal(relEntity.kind, 'text');
  assert.equal(relEntity.path, entityFile);
  assert.throws(
    () => readDocument(cfgWithRepos, 'entity-only.cc', BETA_PROJECT_ID),
    (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_NOT_FOUND' && err.status === 404,
  );
  const betaToAlphaCode = path.relative(betaProject, hppFile).replaceAll('\\', '/');
  assert.throws(
    () => readDocument(cfgWithRepos, betaToAlphaCode, BETA_PROJECT_ID),
    (err: any) => err instanceof DocumentReadError && err.code === 'outsideProjects' && err.status === 400,
  );
  const betaDocToAlphaCode = path.relative(path.dirname(betaDoc), hppFile).replaceAll('\\', '/');
  assert.throws(
    () => readDocument(cfgWithRepos, betaDocToAlphaCode, BETA_PROJECT_ID, betaDoc),
    (err: any) => err instanceof DocumentReadError && err.code === 'outsideProjects' && err.status === 400,
  );
  assert.throws(
    () => readDocument(cfgWithRepos, betaDocToAlphaCode, '', betaDoc),
    (err: any) => err instanceof DocumentReadError && err.code === 'outsideProjects' && err.status === 400,
  );
  assert.throws(
    () => readDocument(cfgWithRepos, 'scoped_no_alloc.hpp', BETA_PROJECT_ID, path.join(headerDir, 'other.md')),
    (err: any) => err instanceof DocumentReadError && err.code === 'base' && err.status === 400,
  );
  // Explicitly shared documentAllowedRoots remains reachable via relative traversal from Beta,
  // and Alpha can still follow nested base links inside its own auditAllowedWorkdirs.
  const betaDocToShared = path.relative(path.dirname(betaDoc), extraFile).replaceAll('\\', '/');
  assert.equal(readDocument(cfgWithRepos, betaDocToShared, BETA_PROJECT_ID, betaDoc).path, extraFile);
  assert.equal(
    readDocument(cfgWithRepos, 'scoped_no_alloc.hpp', f.projectId, path.join(headerDir, 'sibling.md')).path,
    hppFile,
  );
  assert.equal(
    readDocument(cfgWithRepos, 'scoped_no_alloc.hpp', '', path.join(headerDir, 'sibling.md')).path,
    hppFile,
  );

  // Dotfiles (.clang-format, .clang-tidy) and extensionless build files (Makefile) preview as text.
  for (const cfgFile of [clangFormat, clangTidy, makefile]) {
    assert.equal(isTextDocumentPath(cfgFile), true, cfgFile);
    assert.equal(isPreviewableDocumentPath(cfgFile), true, cfgFile);
    assert.equal(isDirectDownloadDocumentLink(cfgFile), false, cfgFile);
    const doc = readDocument(cfgWithRepos, pathToFileURL(cfgFile).href, f.projectId);
    assert.equal(doc.kind, 'text');
  }

  // R2-01: Credential-bearing dotfiles (.npmrc, .pypirc, .netrc, .env) and Private are fully protected
  // across preview, download, project-file listing, and safeProjectFile (attachment path).
  const codeListing = listProjectFiles(codeRepo).files.map((x: any) => x.path);
  for (const credFile of [npmrc, pypirc, netrc, envSecret, privateFile]) {
    const relName = path.relative(codeRepo, credFile).replaceAll('\\', '/');
    assert.equal(codeListing.includes(relName), false, relName);
    assert.throws(
      () => safeProjectFile(codeRepo, relName),
      (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_UNAVAILABLE' && err.status === 400,
      relName,
    );
    for (const fn of [readDocument, openDocumentDownload]) {
      assert.throws(
        () => fn(cfgWithRepos, pathToFileURL(credFile).href, f.projectId),
        (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_PROTECTED' && err.status === 403,
        relName,
      );
      assert.throws(
        () => fn(cfgWithRepos, relName, f.projectId),
        (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_PROTECTED' && err.status === 403,
        relName,
      );
    }
  }

  // Line range fragments (#L35-L61, #L35-61, #L42) parse cleanly.
  assert.equal(isLineReferenceFragment('L35-L61'), true);
  assert.equal(isLineReferenceFragment('L42'), true);
  assert.equal(isLineReferenceFragment('limits'), false);
  assert.equal(parseDocumentLineFragment('L35-L61'), 35);
  assert.equal(parseDocumentLineFragment('L35-61'), 35);
  assert.equal(parseDocumentLineFragment('L42'), 42);
  assert.equal(parseDocumentLineFragment('limits'), 0);

  const rangeDoc = readDocument(cfgWithRepos, pathToFileURL(extraFile).href + '#L35-L61', f.projectId);
  assert.equal(rangeDoc.kind, 'text');
  assert.equal(rangeDoc.line, 35);
  assert.equal(rangeDoc.fragment, 'L35-L61');

  // Target pointing at an allowed root directory previews as kind='directory' (with parentPath=null),
  // while openDocumentDownload and readDocumentImage still reject directories with 400 DOCUMENT_NOT_FILE.
  const codeRootDir = readDocument(cfgWithRepos, pathToFileURL(codeRepo).href, f.projectId);
  assert.equal(codeRootDir.kind, 'directory');
  assert.equal(codeRootDir.parentPath, null);
  assert.equal(codeRootDir.parentTarget, null);
  assert.throws(
    () => openDocumentDownload(cfgWithRepos, pathToFileURL(codeRepo).href, f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_NOT_FILE' && err.status === 400,
  );
  assert.throws(
    () => readDocumentImage(cfgWithRepos, pathToFileURL(codeRepo).href, f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_NOT_FILE' && err.status === 400,
  );

  // Symlink escape inside auditAllowedWorkdirs is rejected uniformly with 403 DOCUMENT_LINK_UNAVAILABLE.
  const outsideFile = path.join(f.root, 'outside-secret.txt');
  fs.writeFileSync(outsideFile, 'nope');
  const codeLink = path.join(codeRepo, 'link-out');
  fs.symlinkSync(f.root, codeLink, 'junction');
  assert.throws(
    () => readDocument(cfgWithRepos, path.join(codeLink, 'outside-secret.txt'), f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_LINK_UNAVAILABLE' && err.status === 403,
  );

  // R1-01: Oversized newly previewable files (> 1 MiB, <= 256 MiB) preserve textSize with downloadable=true
  // and remain downloadable via openDocumentDownload; files > 256 MiB omit downloadable.
  const bigCc = path.join(codeRepo, 'oversized.cc');
  const bigPayload = Buffer.alloc(1024 * 1024 + 1, 0x61);
  fs.writeFileSync(bigCc, bigPayload);
  assert.throws(
    () => readDocument(cfgWithRepos, pathToFileURL(bigCc).href, f.projectId),
    (err: any) =>
      err instanceof DocumentReadError &&
      err.code === 'textSize' &&
      err.errorKey === 'document.textSize' &&
      err.status === 400 &&
      err.downloadable === true,
  );
  const bigDownload = openDocumentDownload(cfgWithRepos, pathToFileURL(bigCc).href, f.projectId);
  const bigChunks: Buffer[] = [];
  for await (const chunk of fs.createReadStream('', {fd: bigDownload.fd, autoClose: true})) bigChunks.push(chunk);
  assert.equal(bigDownload.size, bigPayload.length);
  assert.deepEqual(Buffer.concat(bigChunks), bigPayload);

  const hugeCc = path.join(codeRepo, 'too-huge.cc');
  fs.writeFileSync(hugeCc, '');
  fs.truncateSync(hugeCc, DOCUMENT_DOWNLOAD_MAX_BYTES + 1);
  assert.throws(
    () => readDocument(cfgWithRepos, pathToFileURL(hugeCc).href, f.projectId),
    (err: any) =>
      err instanceof DocumentReadError &&
      err.code === 'textSize' &&
      err.status === 400 &&
      err.downloadable === undefined,
  );
  assert.throws(
    () => openDocumentDownload(cfgWithRepos, pathToFileURL(hugeCc).href, f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_DOWNLOAD_TOO_LARGE' && err.status === 400,
  );

  // R1-02: Non-UTF-8 files without NUL bytes (e.g. Windows-1252) fall back cleanly to byte-preserving download
  // instead of lossy UTF-8 decoding.
  const latin1Cc = path.join(codeRepo, 'legacy-win1252.cc');
  const latin1Bytes = Buffer.from([0x2f, 0x2f, 0x20, 0x63, 0x61, 0x66, 0xe9, 0x0a]); // "// café\n" in Windows-1252
  fs.writeFileSync(latin1Cc, latin1Bytes);
  const latin1Doc = readDocument(cfgWithRepos, pathToFileURL(latin1Cc).href, f.projectId);
  assert.equal(latin1Doc.kind, 'download');
  assert.equal(latin1Doc.size, latin1Bytes.length);
  assert.throws(
    () => previewProjectFile(codeRepo, 'legacy-win1252.cc'),
    (err: any) => err instanceof DocumentReadError && err.code === 'binary' && err.errorKey === 'document.binary',
  );
  const latin1Dl = openDocumentDownload(cfgWithRepos, pathToFileURL(latin1Cc).href, f.projectId);
  const latin1Chunks: Buffer[] = [];
  for await (const chunk of fs.createReadStream('', {fd: latin1Dl.fd, autoClose: true})) latin1Chunks.push(chunk);
  assert.deepEqual(Buffer.concat(latin1Chunks), latin1Bytes);

  // R1-03: Control characters (including leading/trailing \t, \r, \n, \0, and \x7f DEL) are rejected
  // BEFORE trimming in both config validation and runtime document root normalization.
  const badRoots = [
    'relative/path',
    path.parse(extraRepo).root,
    '\\\\server\\share',
    '//server/share',
    `\t${extraRepo}`,
    `${extraRepo}\r\n`,
    `${extraRepo}\n`,
    `${extraRepo}\0`,
    `${extraRepo}\x7f`,
    ...(process.platform === 'win32' ? ['\\drive-relative', '/drive-relative'] : []),
  ];
  for (const bad of badRoots) {
    assert.equal(normalizeValidatedLocalRoot(bad), null, JSON.stringify(bad));
    assert.throws(
      () => validateStartupConfigObject({documentAllowedRoots: [bad]}, path.join(f.root, 'dummy-config.json')),
      /documentAllowedRoots/,
      JSON.stringify(bad),
    );
  }
  const cfgControlChars = {
    ...f.cfg,
    auditAllowedWorkdirs: {[f.projectId]: [`\t${codeRepo}`, `${codeRepo}\r\n`, `${codeRepo}\x7f`]},
    documentAllowedRoots: [`\t${extraRepo}`, `${extraRepo}\x7f`],
  } as any;
  assert.throws(
    () => readDocument(cfgControlChars, pathToFileURL(hppFile).href, f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'outsideProjects' && err.status === 400,
  );
  assert.throws(
    () => readDocument(cfgControlChars, pathToFileURL(extraFile).href, f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'outsideProjects' && err.status === 400,
  );

  // R1-04 & R2-06: Literal filesystem paths containing `#` (e.g. a `C#` directory, `notes#1.md`, `app#2.bin`)
  // work via encoded file URLs, relative links, AND raw absolute filesystem paths without fragment truncation.
  const csharpRoot = path.join(f.root, 'C#');
  const csFile = path.join(csharpRoot, 'lib', 'Program.cs');
  const hashMd = path.join(csharpRoot, 'notes#1.md');
  const hashBin = path.join(csharpRoot, 'app#2.bin');
  fs.mkdirSync(path.dirname(csFile), {recursive: true});
  fs.writeFileSync(csFile, 'class Program { static void Main() {} }\n');
  fs.writeFileSync(hashMd, '# Hash filename\n\n## Limits\n');
  fs.writeFileSync(hashBin, binary);
  assert.equal(isTextDocumentFileName('Program.cs'), true);
  assert.equal(isTextDocumentFileName('notes#1.md'), true);
  assert.equal(isTextDocumentFileName(csFile), true);
  assert.equal(isTextDocumentPath(pathToFileURL(csFile).href + '#L1-L2'), true);
  assert.equal(isTextDocumentPath(csFile), true);
  assert.equal(isTextDocumentPath(hashMd), true);
  assert.equal(isDirectDownloadDocumentLink(pathToFileURL(csFile).href), false);
  assert.equal(isDirectDownloadDocumentLink(hashBin), true);
  const listed = listProjectFiles(csharpRoot).files;
  assert.equal(listed.find((x: any) => x.path === 'lib/Program.cs')?.text, true);
  assert.equal(listed.find((x: any) => x.path === 'notes#1.md')?.text, true);
  assert.match(previewProjectFile(csharpRoot, 'lib/Program.cs').text, /class Program/);
  assert.match(previewProjectFile(csharpRoot, 'notes#1.md').text, /Hash filename/);
  const cfgCsharp = {
    ...f.cfg,
    auditAllowedWorkdirs: {[f.projectId]: [csharpRoot]},
  } as any;
  const csViaUrl = readDocument(cfgCsharp, pathToFileURL(csFile).href + '#L1-L2', f.projectId);
  assert.equal(csViaUrl.kind, 'text');
  assert.equal(csViaUrl.line, 1);
  assert.equal(csViaUrl.fragment, 'L1-L2');
  const csViaRaw = readDocument(cfgCsharp, csFile, f.projectId);
  assert.equal(csViaRaw.kind, 'text');
  assert.equal(csViaRaw.path, csFile);
  assert.match(csViaRaw.text, /class Program/);
  const csViaRawRange = readDocument(cfgCsharp, csFile + '#L1-L2', f.projectId);
  assert.equal(csViaRawRange.kind, 'text');
  assert.equal(csViaRawRange.line, 1);
  assert.equal(csViaRawRange.fragment, 'L1-L2');
  const hashMdViaRaw = readDocument(cfgCsharp, hashMd, f.projectId);
  assert.equal(hashMdViaRaw.kind, 'text');
  assert.equal(hashMdViaRaw.path, hashMd);
  assert.equal(hashMdViaRaw.fragment, '');
  const hashMdViaRawHeading = readDocument(cfgCsharp, hashMd + '#limits', f.projectId);
  assert.equal(hashMdViaRawHeading.kind, 'text');
  assert.equal(hashMdViaRawHeading.path, hashMd);
  assert.equal(hashMdViaRawHeading.fragment, 'limits');
  assert.equal(readDocument(cfgCsharp, hashBin, f.projectId).kind, 'download');
  await checkDownload(openDocumentDownload(cfgCsharp, hashBin, f.projectId), hashBin);
  const csViaRel = readDocument(cfgCsharp, 'lib/Program.cs', f.projectId);
  assert.equal(csViaRel.kind, 'text');
  assert.equal(csViaRel.path, csFile);

  // R2-04: Bounded descriptor read for newly previewable text formats rejects concurrent growth over 1 MiB
  // and concurrent modification/replacement while always closing the descriptor.
  assert.equal(DOCUMENT_TEXT_MAX_BYTES, 1024 * 1024);
  const raceCc = path.join(codeRepo, 'race-check.cc');
  fs.writeFileSync(raceCc, 'int ok = 1;\n');
  let growthFd = -1;
  assert.throws(
    () =>
      readBoundedTextDescriptor(raceCc, 16, (fd, buf, offset, length, pos) => {
        growthFd = fd;
        fs.appendFileSync(raceCc, 'x'.repeat(64));
        return fs.readSync(fd, buf, offset, length, pos);
      }),
    (err: any) =>
      err instanceof DocumentReadError &&
      err.code === 'textSize' &&
      err.status === 400 &&
      err.downloadable === true,
  );
  assert.ok(growthFd >= 0);
  assert.throws(() => fs.fstatSync(growthFd), {code: 'EBADF'});

  fs.writeFileSync(raceCc, 'int stable = 1;\n');
  let modifyFd = -1;
  let calls = 0;
  assert.throws(
    () =>
      readBoundedTextDescriptor(raceCc, DOCUMENT_TEXT_MAX_BYTES, (fd, buf, offset, length, pos) => {
        modifyFd = fd;
        const n = fs.readSync(fd, buf, offset, length, pos);
        if (++calls === 1) fs.appendFileSync(raceCc, '// mutated\n');
        return n;
      }),
    (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_CHANGED' && err.status === 409,
  );
  assert.ok(modifyFd >= 0);
  assert.throws(() => fs.fstatSync(modifyFd), {code: 'EBADF'});

  fs.writeFileSync(raceCc, 'int original = 1;\n');
  let replaceFd = -1;
  let replaced = false;
  assert.throws(
    () =>
      readBoundedTextDescriptor(raceCc, DOCUMENT_TEXT_MAX_BYTES, (fd, buf, offset, length, pos) => {
        replaceFd = fd;
        const n = fs.readSync(fd, buf, offset, length, pos);
        if (n > 0 && !replaced) {
          replaced = true;
          fs.renameSync(raceCc, raceCc + '.old');
          fs.writeFileSync(raceCc, 'int replaced = 2;\n');
        }
        return n;
      }),
    (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_CHANGED' && err.status === 409,
  );
  assert.ok(replaceFd >= 0);
  assert.throws(() => fs.fstatSync(replaceFd), {code: 'EBADF'});

  // R1-05: writeManagerRouteError preserves structured document.* errorKey and errorParams for DocumentReadError.
  const invokeManagerErr = (fn: () => unknown) => {
    let thrown: unknown;
    try { fn(); } catch (e) { thrown = e; }
    assert.ok(thrown instanceof DocumentReadError);
    let status = 0;
    let body = '';
    const fakeRes = {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      getHeader: () => undefined,
      setHeader: () => {},
      writeHead: (code: number) => { status = code; },
      end: (chunk?: string | Buffer) => { body = chunk ? String(chunk) : ''; fakeRes.writableEnded = true; },
    } as any;
    writeManagerRouteError(fakeRes, thrown);
    return {status, json: JSON.parse(body)};
  };
  for (const [fn, expectedKey] of [
    [() => safeProjectFile(codeRepo, hppFile), 'document.relative'],
    [() => safeProjectFile(codeRepo, 'Private/secret.hpp'), 'document.DOCUMENT_UNAVAILABLE'],
    [() => previewProjectFile(codeRepo, 'oversized.cc'), 'document.textSize'],
    [() => previewProjectFile(codeRepo, 'artifact.bin'), 'document.download'],
    [() => previewProjectFile(codeRepo, 'legacy-win1252.cc'), 'document.binary'],
  ] as const) {
    const out = invokeManagerErr(fn);
    assert.equal(out.status, 400, expectedKey);
    assert.equal(out.json.errorKey, expectedKey);
    assert.deepEqual(out.json.errorParams, {});
  }

  // R1-06, R2-02 & R2-05: Real readConfig() attaches LOADED_CONFIG_FILE; config.json, staging files,
  // ALL app-owned SQLite stores + sidecars (workspace, content, cold-history, search-index, history-catalog),
  // runtime state, event-bodies, and both default & explicit attachment dirs remain 403 DOCUMENT_PROTECTED
  // (with localPath omitted) even when an ancestor directory is in documentAllowedRoots.
  const appRoot = path.join(f.root, 'AppInstall');
  const stateDir = path.join(appRoot, 'state');
  const dataDir = path.join(appRoot, 'data');
  const cfgDir = path.join(appRoot, 'config');
  const docsDir = path.join(appRoot, 'public-docs');
  const eventBodiesDir = path.join(dataDir, 'event-bodies');
  const defaultAttachmentsDir = path.join(f.cfg.work, 'attachments', 'att-default');
  const explicitAttachmentsDir = path.join(dataDir, 'custom-attachments', 'att-explicit');
  for (const d of [stateDir, dataDir, cfgDir, docsDir, eventBodiesDir, defaultAttachmentsDir, explicitAttachmentsDir]) {
    fs.mkdirSync(d, {recursive: true});
  }
  const cfgPath = path.join(cfgDir, 'config.json');
  const cfgLock = cfgPath + '.lock';
  const cfgTmp = cfgPath + '.tmp';
  const dbPath = path.join(dataDir, 'workspace.sqlite');
  const contentDb = path.join(dataDir, 'content.sqlite');
  const contentWal = contentDb + '-wal';
  const coldDb = path.join(dataDir, 'cold-history.sqlite');
  const coldShm = coldDb + '-shm';
  const searchDb = path.join(dataDir, 'search-index.sqlite');
  const historyCatDb = path.join(dataDir, 'history-catalog.sqlite');
  const eventBodyFile = path.join(eventBodiesDir, 'body.json');
  const stateFile = path.join(stateDir, 'snapshot.json');
  const defaultAttachmentFile = path.join(defaultAttachmentsDir, 'upload.txt');
  const explicitAttachmentFile = path.join(explicitAttachmentsDir, 'upload.txt');
  const publicDoc = path.join(docsDir, 'notes.md');
  const writeCfg = (extra: Record<string, unknown> = {}) => {
    fs.writeFileSync(cfgPath, JSON.stringify({
      testMode: true,
      projects: f.cfg.projects,
      work: f.cfg.work,
      runtime: stateDir,
      databasePath: dbPath,
      documentAllowedRoots: [appRoot],
      ...extra,
    }));
  };
  writeCfg();
  for (const p of [
    cfgLock, cfgTmp, dbPath, contentDb, contentWal, coldDb, coldShm,
    searchDb, historyCatDb, eventBodyFile, stateFile, defaultAttachmentFile, explicitAttachmentFile,
  ]) {
    fs.writeFileSync(p, 'internal-app-data');
  }
  fs.writeFileSync(publicDoc, '# Allowed sibling doc\n');

  const loadWithTempEnv = () => {
    const prevAwConfig = process.env.AW_CONFIG;
    try {
      process.env.AW_CONFIG = cfgPath;
      return readConfig({createDirs: false});
    } finally {
      if (prevAwConfig === undefined) delete process.env.AW_CONFIG;
      else process.env.AW_CONFIG = prevAwConfig;
    }
  };
  const loadedCfgDefault = loadWithTempEnv();
  assert.equal(getLoadedConfigFile(loadedCfgDefault), path.resolve(cfgPath));
  assert.equal(readDocument(loadedCfgDefault, publicDoc, f.projectId).kind, 'text');
  for (const sensitiveTarget of [
    cfgPath, cfgLock, cfgTmp, dbPath, contentDb, contentWal, coldDb, coldShm,
    searchDb, historyCatDb, eventBodyFile, stateFile, defaultAttachmentFile,
  ]) {
    for (const fn of [readDocument, openDocumentDownload]) {
      assert.throws(
        () => fn(loadedCfgDefault, sensitiveTarget, f.projectId),
        (err: any) =>
          err instanceof DocumentReadError &&
          err.code === 'DOCUMENT_PROTECTED' &&
          err.errorKey === 'document.DOCUMENT_PROTECTED' &&
          err.status === 403 &&
          err.localPath === undefined,
        sensitiveTarget,
      );
    }
  }
  writeCfg({attachmentsPath: path.join(dataDir, 'custom-attachments')});
  const loadedCfgExplicit = loadWithTempEnv();
  for (const attFile of [explicitAttachmentFile, defaultAttachmentFile]) {
    for (const fn of [readDocument, openDocumentDownload]) {
      assert.throws(
        () => fn(loadedCfgExplicit, attFile, f.projectId),
        (err: any) =>
          err instanceof DocumentReadError &&
          err.code === 'DOCUMENT_PROTECTED' &&
          err.status === 403 &&
          err.localPath === undefined,
        attFile,
      );
    }
  }
});

test('directory preview lists safe entries in order, filters protected/internal/symlink items, bounds size, and enforces boundaries', (t) => {
  const f = fixture();
  const workDelivery = path.join(f.cfg.work, '2026-12-28-Sample-Delivery');
  const nestedSub = path.join(workDelivery, 'Advisor', 'handover');
  const emptySub = path.join(workDelivery, 'empty-dir');
  const specialDir = path.join(workDelivery, 'C#');
  const skippedNodeModules = path.join(workDelivery, 'node_modules');
  const skippedGit = path.join(workDelivery, '.git');
  const privateDir = path.join(workDelivery, 'Private');
  const workAttachments = path.join(f.cfg.work, 'attachments', 'att-1');
  const workBackups = path.join(f.cfg.work, 'backup-exports');
  const workTransfers = path.join(f.cfg.work, 'profile-transfers');
  for (const d of [
    nestedSub, emptySub, specialDir, skippedNodeModules, skippedGit,
    privateDir, workAttachments, workBackups, workTransfers,
  ]) {
    fs.mkdirSync(d, {recursive: true});
  }
  const jsonFile = path.join(workDelivery, 'result.json');
  const imgFile = path.join(workDelivery, 'shot.png');
  const binFile = path.join(workDelivery, 'tool.exe');
  const pctFile = path.join(workDelivery, '100%done.txt');
  const num2 = path.join(workDelivery, 'file2.txt');
  const num10 = path.join(workDelivery, 'file10.txt');
  const specialMd = path.join(specialDir, 'notes#1.md');
  fs.writeFileSync(jsonFile, '{"ok":true}\n');
  fs.writeFileSync(imgFile, PNG_1X1);
  fs.writeFileSync(binFile, binary);
  fs.writeFileSync(pctFile, 'percent ok\n');
  fs.writeFileSync(num2, 'two');
  fs.writeFileSync(num10, 'ten');
  fs.writeFileSync(specialMd, '# Special hash\n');
  fs.writeFileSync(path.join(nestedSub, 'receipt.json'), '{"done":true}\n');
  fs.writeFileSync(path.join(workDelivery, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(workDelivery, '.npmrc'), '//example.invalid/:_authToken=x');
  fs.writeFileSync(path.join(workDelivery, '.pypirc'), '[pypi]\npassword=x');
  fs.writeFileSync(path.join(workDelivery, '.netrc'), 'machine example.invalid password x');
  fs.writeFileSync(path.join(workDelivery, 'auth.json'), '{}');
  fs.writeFileSync(path.join(workDelivery, 'tls.key'), 'private');
  fs.writeFileSync(path.join(privateDir, 'secret.txt'), 'secret');
  fs.writeFileSync(path.join(skippedNodeModules, 'pkg.js'), 'module.exports = 1');
  fs.writeFileSync(path.join(skippedGit, 'config'), '[core]');
  fs.writeFileSync(path.join(workAttachments, 'secret.txt'), 'att');
  fs.writeFileSync(path.join(workBackups, 'export.zip'), binary);
  fs.writeFileSync(path.join(workTransfers, 't.bin'), binary);
  const symDir = path.join(workDelivery, 'linked-outside');
  fs.symlinkSync(f.root, symDir, 'junction');

  // Opening delivery folder returns sorted directories first, then numeric-sorted files, omitting all filtered items.
  const delivery = readDocument(f.cfg, pathToFileURL(workDelivery).href, f.projectId);
  assert.equal(delivery.kind, 'directory');
  assert.equal(delivery.name, '2026-12-28-Sample-Delivery');
  assert.equal(delivery.path, workDelivery);
  assert.equal(delivery.parentPath, f.cfg.work);
  assert.equal(delivery.parentTarget, encodeLiteralDocumentTarget(f.cfg.work));
  assert.equal(delivery.truncated, false);
  const names = delivery.entries.map((e) => e.name);
  assert.deepEqual(names, [
    'Advisor',
    'C#',
    'empty-dir',
    '100%done.txt',
    'file2.txt',
    'file10.txt',
    'result.json',
    'shot.png',
    'tool.exe',
  ]);
  assert.equal(delivery.entries.find((e) => e.name === 'result.json')?.previewKind, 'text');
  assert.equal(delivery.entries.find((e) => e.name === 'shot.png')?.previewKind, 'image');
  assert.equal(delivery.entries.find((e) => e.name === 'tool.exe')?.previewKind, 'download');

  // Every returned target opens cleanly via readDocument, including `%` and `#` special characters.
  const openedPct = readDocument(f.cfg, delivery.entries.find((e) => e.name === '100%done.txt')!.target, f.projectId);
  assert.equal(openedPct.kind, 'text');
  assert.equal(openedPct.text, 'percent ok\n');
  const openedCsharp = readDocument(f.cfg, delivery.entries.find((e) => e.name === 'C#')!.target, f.projectId);
  assert.equal(openedCsharp.kind, 'directory');
  assert.deepEqual(openedCsharp.entries.map((e) => e.name), ['notes#1.md']);
  const openedHashMd = readDocument(f.cfg, openedCsharp.entries[0].target, f.projectId);
  assert.equal(openedHashMd.kind, 'text');
  assert.equal(openedHashMd.text, '# Special hash\n');

  // Empty directory returns empty entries with truncated=false.
  const emptyView = readDocument(f.cfg, delivery.entries.find((e) => e.name === 'empty-dir')!.target, f.projectId);
  assert.equal(emptyView.kind, 'directory');
  assert.deepEqual(emptyView.entries, []);
  assert.equal(emptyView.truncated, false);

  // Stepping up to cfg.work root omits attachments, backup-exports, profile-transfers and stops at root (parentPath=null).
  const workRootView = readDocument(f.cfg, delivery.parentTarget!, f.projectId);
  assert.equal(workRootView.kind, 'directory');
  assert.equal(workRootView.parentPath, null);
  assert.equal(workRootView.parentTarget, null);
  assert.deepEqual(workRootView.entries.map((e) => e.name), ['2026-12-28-Sample-Delivery']);

  // Direct directory opens enforce protected/internal/skipped/symlink boundaries.
  for (const deniedDir of [privateDir, workAttachments, workBackups, workTransfers]) {
    assert.throws(
      () => readDocument(f.cfg, pathToFileURL(deniedDir).href, f.projectId),
      (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_PROTECTED' && err.status === 403,
      deniedDir,
    );
  }
  // R2-01: Skipped paths return uniform 400 DOCUMENT_UNAVAILABLE regardless of existence,
  // while preserving 403 DOCUMENT_PROTECTED precedence for protected segments/sensitive names.
  for (const skippedTarget of [
    skippedNodeModules,
    skippedGit,
    path.join(skippedNodeModules, 'pkg.js'),
    path.join(skippedNodeModules, 'never-existed.js'),
    path.join(workDelivery, 'dist', 'missing-bundle.js'),
    path.join(skippedGit, 'HEAD-missing'),
  ]) {
    for (const fn of [readDocument, openDocumentDownload]) {
      assert.throws(
        () => fn(f.cfg, encodeLiteralDocumentTarget(skippedTarget), f.projectId),
        (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_UNAVAILABLE' && err.status === 400,
        skippedTarget,
      );
    }
  }
  assert.throws(
    () => readDocument(f.cfg, 'node_modules/missing-relative.js', f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_UNAVAILABLE' && err.status === 400,
  );
  for (const protectedUnderSkipped of [
    path.join(skippedNodeModules, 'Private', 'secret.txt'),
    path.join(skippedNodeModules, '.env'),
  ]) {
    assert.throws(
      () => readDocument(f.cfg, encodeLiteralDocumentTarget(protectedUnderSkipped), f.projectId),
      (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_PROTECTED' && err.status === 403,
      protectedUnderSkipped,
    );
  }
  assert.throws(
    () => readDocument(f.cfg, pathToFileURL(symDir).href, f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_LINK_UNAVAILABLE' && err.status === 403,
  );

  // Internal app files/dirs (config.json, SQLite DBs, runtime, custom attachments) are omitted when browsing ancestor documentAllowedRoots.
  const appRoot = path.join(f.root, 'BrowseApp');
  const appCfgDir = path.join(appRoot, 'config');
  const appDataDir = path.join(appRoot, 'data');
  const appStateDir = path.join(appRoot, 'state');
  const appDocsDir = path.join(appRoot, 'docs');
  const appAttDir = path.join(appDataDir, 'attachments');
  const appEventBodies = path.join(appDataDir, 'event-bodies');
  for (const d of [appCfgDir, appDataDir, appStateDir, appDocsDir, appAttDir, appEventBodies]) {
    fs.mkdirSync(d, {recursive: true});
  }
  const appCfgPath = path.join(appCfgDir, 'config.json');
  const appDbPath = path.join(appDataDir, 'workspace.sqlite');
  fs.writeFileSync(appCfgPath, JSON.stringify({
    testMode: true,
    projects: f.cfg.projects,
    work: f.cfg.work,
    runtime: appStateDir,
    databasePath: appDbPath,
    attachmentsPath: appAttDir,
    documentAllowedRoots: [appRoot],
  }));
  fs.writeFileSync(appCfgPath + '.lock', 'lock');
  fs.writeFileSync(appDbPath, 'db');
  fs.writeFileSync(path.join(appDataDir, 'content.sqlite'), 'db');
  fs.writeFileSync(path.join(appDataDir, 'cold-history.sqlite'), 'db');
  fs.writeFileSync(path.join(appDataDir, 'search-index.sqlite'), 'db');
  fs.writeFileSync(path.join(appDataDir, 'history-catalog.sqlite'), 'db');
  fs.writeFileSync(path.join(appDocsDir, 'guide.md'), '# Guide\n');

  const prevAwConfig = process.env.AW_CONFIG;
  let loadedBrowseCfg: any;
  try {
    process.env.AW_CONFIG = appCfgPath;
    loadedBrowseCfg = readConfig({createDirs: false});
  } finally {
    if (prevAwConfig === undefined) delete process.env.AW_CONFIG;
    else process.env.AW_CONFIG = prevAwConfig;
  }
  const appRootListing = readDocument(loadedBrowseCfg, pathToFileURL(appRoot).href, f.projectId);
  assert.equal(appRootListing.kind, 'directory');
  assert.equal(appRootListing.entries.some((e) => e.name === 'state'), false);
  assert.equal(appRootListing.entries.some((e) => e.name === 'docs'), true);
  const appCfgListing = readDocument(loadedBrowseCfg, pathToFileURL(appCfgDir).href, f.projectId);
  assert.equal(appCfgListing.kind, 'directory');
  assert.deepEqual(appCfgListing.entries, []);
  const appDataListing = readDocument(loadedBrowseCfg, pathToFileURL(appDataDir).href, f.projectId);
  assert.equal(appDataListing.kind, 'directory');
  assert.deepEqual(appDataListing.entries, []);

  // R1-01: Oversized previewable files (> text/image cap, <= 256 MiB) are classified as download in directory listings,
  // while non-UTF-8 text extensions remain previewKind='text' until probed and > 256 MiB images omit downloadable.
  const classifyDir = path.join(f.cfg.work, 'classify-sizes');
  fs.mkdirSync(classifyDir, {recursive: true});
  const bigCc = path.join(classifyDir, 'large.cc');
  const bigImg = path.join(classifyDir, 'huge.png');
  const latinCc = path.join(classifyDir, 'latin1.cc');
  fs.writeFileSync(bigCc, Buffer.alloc(DOCUMENT_TEXT_MAX_BYTES + 1, 0x61));
  const bigImgBuf = Buffer.alloc(DOCUMENT_IMAGE_MAX_BYTES + 16);
  PNG_1X1.copy(bigImgBuf, 0);
  fs.writeFileSync(bigImg, bigImgBuf);
  fs.writeFileSync(latinCc, Buffer.from([0x2f, 0x2f, 0x20, 0x63, 0x61, 0x66, 0xe9, 0x0a]));
  const classifyListing = readDocument(f.cfg, encodeLiteralDocumentTarget(classifyDir), f.projectId);
  assert.equal(classifyListing.kind, 'directory');
  assert.equal(classifyListing.entries.find((e) => e.name === 'large.cc')?.previewKind, 'download');
  assert.equal(classifyListing.entries.find((e) => e.name === 'huge.png')?.previewKind, 'download');
  assert.equal(classifyListing.entries.find((e) => e.name === 'latin1.cc')?.previewKind, 'text');
  assert.equal(readDocument(f.cfg, classifyListing.entries.find((e) => e.name === 'latin1.cc')!.target, f.projectId).kind, 'download');
  assert.throws(
    () => readDocument(f.cfg, classifyListing.entries.find((e) => e.name === 'huge.png')!.target, f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_TOO_LARGE' && err.downloadable === true,
  );
  const origFstat = fs.fstatSync;
  const fstatMock = t.mock.method(fs, 'fstatSync', ((fd: number, opts?: any) => {
    const st = origFstat(fd, opts);
    if (opts?.bigint) {
      return new Proxy(st as any, {
        get(target, prop, receiver) {
          if (prop === 'size') return BigInt(DOCUMENT_DOWNLOAD_MAX_BYTES + 1);
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
    }
    return st;
  }) as any);
  assert.throws(
    () => readBoundedImageDescriptor(bigImg),
    (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_TOO_LARGE' && err.downloadable === undefined,
  );
  fstatMock.mock.restore();

  // R1-02: Literal server-generated targets round-trip losslessly for filenames and parent dirs containing
  // literal percent-encoded invisible sequences and Unicode ZWJ joiners, without cross-resolving siblings.
  const literalDir = path.join(f.cfg.work, 'literal-roundtrip');
  const encodedParent = path.join(literalDir, 'Dir%E2%80%8B');
  const encodedChild = path.join(encodedParent, 'child');
  const zwjParent = path.join(literalDir, 'Dir\uD83D\uDC69\u200D\uD83D\uDCBB');
  const zwjChild = path.join(zwjParent, 'child');
  for (const d of [encodedChild, zwjChild]) fs.mkdirSync(d, {recursive: true});
  const plainReport = path.join(literalDir, 'Report.md');
  const encodedReport = path.join(literalDir, 'Report%E2%80%8B.md');
  const noZwjMd = path.join(literalDir, 'UI\uD83D\uDC69\uD83D\uDCBB.md');
  const zwjMd = path.join(literalDir, 'UI\uD83D\uDC69\u200D\uD83D\uDCBB.md');
  const zwjPng = path.join(literalDir, 'UI\uD83D\uDC69\u200D\uD83D\uDCBB.png');
  fs.writeFileSync(plainReport, 'plain-report\n');
  fs.writeFileSync(encodedReport, 'literal-encoded-zwsp\n');
  fs.writeFileSync(noZwjMd, 'without-zwj\n');
  fs.writeFileSync(zwjMd, 'with-zwj\n');
  fs.writeFileSync(zwjPng, PNG_1X1);
  fs.writeFileSync(path.join(encodedChild, 'inside.txt'), 'encoded-parent-ok\n');
  fs.writeFileSync(path.join(zwjChild, 'inside.txt'), 'zwj-parent-ok\n');

  const literalListing = readDocument(f.cfg, encodeLiteralDocumentTarget(literalDir), f.projectId);
  assert.equal(literalListing.kind, 'directory');
  const byName = new Map(literalListing.entries.map((e) => [e.name, e]));
  for (const [name, expectedText] of [
    ['Report.md', 'plain-report\n'],
    ['Report%E2%80%8B.md', 'literal-encoded-zwsp\n'],
    ['UI\uD83D\uDC69\uD83D\uDCBB.md', 'without-zwj\n'],
    ['UI\uD83D\uDC69\u200D\uD83D\uDCBB.md', 'with-zwj\n'],
  ] as const) {
    const entry = byName.get(name);
    assert.ok(entry, `missing entry ${name}`);
    assert.equal(path.basename(documentLinkPath(entry.target)), name);
    const opened = readDocument(f.cfg, entry.target, f.projectId);
    assert.equal(opened.kind, 'text');
    assert.equal(opened.name, name);
    assert.equal(opened.text, expectedText);
    const dl = openDocumentDownload(f.cfg, entry.target, f.projectId);
    try {
      assert.equal(dl.name, name);
      assert.equal(fs.readFileSync(dl.fd, 'utf8'), expectedText);
    } finally {
      fs.closeSync(dl.fd);
    }
  }
  const zwjImgEntry = byName.get('UI\uD83D\uDC69\u200D\uD83D\uDCBB.png');
  assert.ok(zwjImgEntry);
  assert.equal(readDocumentImage(f.cfg, zwjImgEntry.target, f.projectId).name, 'UI\uD83D\uDC69\u200D\uD83D\uDCBB.png');

  for (const [parentName, expectedParent] of [
    ['Dir%E2%80%8B', encodedParent],
    ['Dir\uD83D\uDC69\u200D\uD83D\uDCBB', zwjParent],
  ] as const) {
    const parentEntry = byName.get(parentName);
    assert.ok(parentEntry);
    const parentView = readDocument(f.cfg, parentEntry.target, f.projectId);
    assert.equal(parentView.kind, 'directory');
    assert.equal(parentView.path, expectedParent);
    const childView = readDocument(f.cfg, parentView.entries[0].target, f.projectId);
    assert.equal(childView.kind, 'directory');
    assert.equal(childView.parentPath, expectedParent);
    const steppedUp = readDocument(f.cfg, childView.parentTarget!, f.projectId);
    assert.equal(steppedUp.kind, 'directory');
    assert.equal(steppedUp.path, expectedParent);
  }

  // Crafted ?literal=1 targets still enforce every path/security boundary.
  const outsideForLiteral = path.join(f.root, 'outside-literal.txt');
  fs.writeFileSync(outsideForLiteral, 'outside');
  assert.throws(
    () => readDocument(f.cfg, encodeLiteralDocumentTarget(outsideForLiteral), f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'outsideProjects' && err.status === 400,
  );
  assert.throws(
    () => readDocument(f.cfg, encodeLiteralDocumentTarget(path.join(workDelivery, '.env')), f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_PROTECTED' && err.status === 403,
  );
  assert.throws(
    () => readDocument(f.cfg, encodeLiteralDocumentTarget(path.join(privateDir, 'secret.txt')), f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_PROTECTED' && err.status === 403,
  );
  assert.throws(
    () => readDocument(f.cfg, 'file://evilhost/share/a.txt?literal=1', f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'network' && err.status === 400,
  );
  for (const malformed of [
    'file://user:pass@/C:/tmp/a.txt?literal=1',
    'file:///C:/tmp/a%00b.txt?literal=1',
    'file:///C:/tmp/a%2Fb.txt?literal=1',
  ]) {
    assert.throws(
      () => readDocument(f.cfg, malformed, f.projectId),
      (err: any) => err instanceof DocumentReadError && err.code === 'link' && err.status === 400,
      malformed,
    );
  }

  // Exact cap (500 visible files + filtered items) reports truncated=false.
  const exactCapDir = path.join(f.cfg.work, 'exact-cap-dir');
  fs.mkdirSync(path.join(exactCapDir, 'node_modules'), {recursive: true});
  fs.mkdirSync(path.join(exactCapDir, 'Private'), {recursive: true});
  fs.writeFileSync(path.join(exactCapDir, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(exactCapDir, '.npmrc'), 'token=1');
  fs.symlinkSync(f.root, path.join(exactCapDir, 'linked'), 'junction');
  for (let i = 0; i < DOCUMENT_DIRECTORY_MAX_ENTRIES; i++) {
    fs.writeFileSync(path.join(exactCapDir, `exact-${String(i).padStart(4, '0')}.txt`), 'x');
  }
  const exactListing = readDocument(f.cfg, encodeLiteralDocumentTarget(exactCapDir), f.projectId);
  assert.equal(exactListing.kind, 'directory');
  assert.equal(exactListing.entries.length, DOCUMENT_DIRECTORY_MAX_ENTRIES);
  assert.equal(exactListing.truncated, false);

  // R1-03: Large directory (5 000 files + late-sorting subdir) stays bounded, keeps directories first, and runs quickly.
  const hugeDir = path.join(f.cfg.work, 'huge-dir');
  fs.mkdirSync(path.join(hugeDir, 'z-folder'), {recursive: true});
  for (let i = 0; i < 5000; i++) {
    fs.writeFileSync(path.join(hugeDir, `item-${String(i).padStart(4, '0')}.txt`), 'x');
  }
  const t0 = performance.now();
  const hugeListing = readDocument(f.cfg, encodeLiteralDocumentTarget(hugeDir), f.projectId);
  const elapsedMs = performance.now() - t0;
  assert.equal(hugeListing.kind, 'directory');
  assert.equal(hugeListing.entries.length, DOCUMENT_DIRECTORY_MAX_ENTRIES);
  assert.equal(hugeListing.truncated, true);
  assert.equal(hugeListing.entries[0].name, 'z-folder');
  assert.equal(hugeListing.entries[0].kind, 'directory');
  assert.equal(hugeListing.entries[1].name, 'item-0000.txt');
  assert.equal(hugeListing.entries[DOCUMENT_DIRECTORY_MAX_ENTRIES - 1].name, 'item-0498.txt');
  assert.ok(elapsedMs < 2000, `expected large directory listing < 2000ms, took ${elapsedMs.toFixed(1)}ms`);

  // R1-04: Directory disappearance or symlink replacement during realpathSync produces structured DocumentReadError.
  const vanishDir = path.join(f.cfg.work, 'vanish-realpath');
  fs.mkdirSync(vanishDir, {recursive: true});
  const origRealpath = fs.realpathSync;
  let vanishTriggered = false;
  const realpathVanishMock = t.mock.method(fs, 'realpathSync', ((target: any, opts?: any) => {
    if (!vanishTriggered && path.resolve(String(target)).toLowerCase() === path.resolve(vanishDir).toLowerCase()) {
      vanishTriggered = true;
      fs.rmSync(vanishDir, {recursive: true, force: true});
    }
    return origRealpath(target, opts);
  }) as any);
  assert.throws(
    () => readDocument(f.cfg, encodeLiteralDocumentTarget(vanishDir), f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_CHANGED' && err.status === 409,
  );
  realpathVanishMock.mock.restore();

  const brokenSwapDir = path.join(f.cfg.work, 'broken-link-realpath');
  const brokenTarget = path.join(f.root, 'missing-junction-target');
  fs.mkdirSync(brokenSwapDir, {recursive: true});
  let linkSwapped = false;
  const realpathLinkMock = t.mock.method(fs, 'realpathSync', ((target: any, opts?: any) => {
    if (!linkSwapped && path.resolve(String(target)).toLowerCase() === path.resolve(brokenSwapDir).toLowerCase()) {
      linkSwapped = true;
      fs.rmSync(brokenSwapDir, {recursive: true, force: true});
      fs.symlinkSync(brokenTarget, brokenSwapDir, 'junction');
    }
    return origRealpath(target, opts);
  }) as any);
  assert.throws(
    () => readDocument(f.cfg, encodeLiteralDocumentTarget(brokenSwapDir), f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_LINK_UNAVAILABLE' && err.status === 403,
  );
  realpathLinkMock.mock.restore();

  // R2-05: Deeply nested Unicode (CJK) paths whose percent-encoded literal URL exceeds 4096 chars
  // still round-trip cleanly within DOCUMENT_PATH_MAX_CHARS / DOCUMENT_LITERAL_TARGET_MAX_CHARS,
  // while over-limit literal targets are rejected cleanly.
  const cjkSeg = '\u4e2d'.repeat(78);
  let cjkDir = path.join(f.cfg.work, 'cjk-deep');
  let cjkCreated = true;
  try {
    for (let i = 0; i < 5; i++) {
      cjkDir = path.join(cjkDir, cjkSeg);
      fs.mkdirSync(cjkDir, {recursive: true});
    }
    const cjkFile = path.join(cjkDir, cjkSeg + '.txt');
    fs.writeFileSync(cjkFile, 'deep-cjk-ok\n');
    const cjkListing = readDocument(f.cfg, encodeLiteralDocumentTarget(cjkDir), f.projectId);
    assert.equal(cjkListing.kind, 'directory');
    assert.equal(cjkListing.entries.length, 1);
    const cjkEntry = cjkListing.entries[0];
    assert.ok(cjkEntry.target.length > DOCUMENT_PATH_MAX_CHARS, `expected encoded target > 4096, got ${cjkEntry.target.length}`);
    assert.ok(cjkEntry.target.length <= DOCUMENT_LITERAL_TARGET_MAX_CHARS);
    const cjkDoc = readDocument(f.cfg, cjkEntry.target, f.projectId);
    assert.equal(cjkDoc.kind, 'text');
    assert.equal(cjkDoc.text, 'deep-cjk-ok\n');
    const cjkDl = openDocumentDownload(f.cfg, cjkEntry.target, f.projectId);
    try {
      assert.equal(fs.readFileSync(cjkDl.fd, 'utf8'), 'deep-cjk-ok\n');
    } finally {
      fs.closeSync(cjkDl.fd);
    }
    assert.ok(cjkListing.parentTarget);
    const cjkParent = readDocument(f.cfg, cjkListing.parentTarget!, f.projectId);
    assert.equal(cjkParent.kind, 'directory');
    assert.equal(cjkParent.path, path.dirname(cjkDir));
  } catch (e: any) {
    if (e?.code !== 'ENAMETOOLONG' && e?.code !== 'ENOENT') throw e;
    cjkCreated = false;
  }
  assert.equal(cjkCreated, true, 'expected nested CJK directory creation to succeed on host');
  assert.throws(
    () => readDocument(f.cfg, 'file:///C:/' + 'a'.repeat(DOCUMENT_PATH_MAX_CHARS + 10) + '.txt?literal=1', f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'link' && err.status === 400,
  );
  assert.throws(
    () => readDocument(f.cfg, 'file:///C:/' + '%E4%B8%AD'.repeat(2000) + '?literal=1', f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'link' && err.status === 400,
  );

  // R2-04: Disappearing ambiguous relative candidates do not throw raw ENOENT;
  // link replacement right before opendirSync maps to 403 DOCUMENT_LINK_UNAVAILABLE.
  const extraRepo = path.join(f.root, 'extra-ambig-repo');
  fs.mkdirSync(extraRepo, {recursive: true});
  const cfgWithExtra = {...f.cfg, auditAllowedWorkdirs: {[f.projectId]: [extraRepo]}};
  const dupA = path.join(f.project, 'dup-race.md');
  const dupB = path.join(extraRepo, 'dup-race.md');
  fs.writeFileSync(dupA, 'from-project\n');
  fs.writeFileSync(dupB, 'from-extra\n');
  let removedDupA = false;
  const ambigMock = t.mock.method(fs, 'realpathSync', ((target: any, opts?: any) => {
    if (!removedDupA && path.resolve(String(target)).toLowerCase() === path.resolve(dupA).toLowerCase()) {
      removedDupA = true;
      fs.unlinkSync(dupA);
    }
    return origRealpath(target, opts);
  }) as any);
  const resolvedLive = readDocument(cfgWithExtra, 'dup-race.md', f.projectId);
  assert.equal(resolvedLive.kind, 'text');
  assert.equal(resolvedLive.path, dupB);
  assert.equal(resolvedLive.text, 'from-extra\n');
  ambigMock.mock.restore();

  const opendirLinkDir = path.join(f.cfg.work, 'opendir-link-swap');
  fs.mkdirSync(opendirLinkDir, {recursive: true});
  const origOpendir = fs.opendirSync;
  let swappedBeforeOpen = false;
  const opendirLinkMock = t.mock.method(fs, 'opendirSync', ((target: any, opts?: any) => {
    if (!swappedBeforeOpen && path.resolve(String(target)).toLowerCase() === path.resolve(opendirLinkDir).toLowerCase()) {
      swappedBeforeOpen = true;
      fs.rmSync(opendirLinkDir, {recursive: true, force: true});
      fs.symlinkSync(brokenTarget, opendirLinkDir, 'junction');
    }
    return origOpendir(target, opts);
  }) as any);
  assert.throws(
    () => readDocument(f.cfg, encodeLiteralDocumentTarget(opendirLinkDir), f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_LINK_UNAVAILABLE' && err.status === 403,
  );
  opendirLinkMock.mock.restore();

  // Concurrent directory replacement between initial lstat and post-opendir check fails closed with 409 DOCUMENT_CHANGED.
  const raceDir = path.join(f.cfg.work, 'race-dir');
  fs.mkdirSync(raceDir, {recursive: true});
  fs.writeFileSync(path.join(raceDir, 'a.txt'), 'ok');
  let swapped = false;
  t.mock.method(fs, 'opendirSync', ((target: any, opts: any) => {
    const out = origOpendir(target, opts);
    if (!swapped && path.resolve(String(target)).toLowerCase() === path.resolve(raceDir).toLowerCase()) {
      swapped = true;
      fs.renameSync(raceDir, raceDir + '-old');
      fs.mkdirSync(raceDir);
    }
    return out;
  }) as any);
  assert.throws(
    () => readDocument(f.cfg, encodeLiteralDocumentTarget(raceDir), f.projectId),
    (err: any) => err instanceof DocumentReadError && err.code === 'DOCUMENT_CHANGED' && err.status === 409,
  );
});
