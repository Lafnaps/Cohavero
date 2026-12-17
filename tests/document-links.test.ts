import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {
  DOCUMENT_IMAGE_MAX_BYTES,
  DocumentReadError,
  detectRasterImageMime,
  readBoundedImageDescriptor,
  readDocument,
  readDocumentImage,
} from '../src/document-reader.ts';
import {safeProjectFile} from '../src/document-reader.ts';
import {documentFragment,isDocumentLink} from '../src/document-links.ts';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
  'base64',
);
const JPEG_MIN = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const WEBP_MIN = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x14, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from('VP8 ')]);
const GIF_MIN = Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;', 'binary');

const ALPHA_PROJECT_ID = '11111111-1111-4111-8111-111111111111';

function fixture(){
  assert(process.env.AW_TEST_ROOT);
  const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'documents-'));
  const projects=path.join(root,'Projects'),project=path.join(projects,'Alpha'),cwd=path.join(root,'source');
  for(const p of [path.join(project,'.cohavero'),path.join(project,'Entities'),path.join(project,'Docs'),cwd])fs.mkdirSync(p,{recursive:true});
  fs.writeFileSync(path.join(project,'.cohavero','project.json'),JSON.stringify({
    schemaVersion:1,projectId:ALPHA_PROJECT_ID,name:'Alpha',description:'Test project',revision:1,
  }));
  fs.writeFileSync(path.join(project,'Entities','Alpha.md'),`---\nentity: Alpha\nworkdir: ${cwd}\n---\n`);
  const text='# Report\n\n## Limits\n\nDocument body.\n';
  const doc=path.join(project,'Docs','Café report.md');fs.writeFileSync(doc,text);
  fs.writeFileSync(path.join(project,'Memory.md'),'Memory');fs.writeFileSync(path.join(cwd,'source.ts'),'export const example=1;');
  return {cfg:{projects,work:path.join(root,'work')} as any,root,project,projectId:ALPHA_PROJECT_ID,doc,text,cwd};
}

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
    (err:any)=>err instanceof DocumentReadError && err.code==='DOCUMENT_TOO_LARGE',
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

test('document reader strips invisible zero-width chars and supports host-validated strict Work root safely',()=>{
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

  // Security boundaries under strict Work root remain strictly enforced
  assert.throws(()=>readDocument(cfgStrict,secretPath,f.projectId),(err:any)=>err instanceof DocumentReadError && err.code==='DOCUMENT_PROTECTED' && err.status===403);
  assert.throws(()=>readDocument(cfgStrict,stagingPath,f.projectId),(err:any)=>err instanceof DocumentReadError && err.code==='DOCUMENT_PROTECTED' && err.status===403);
  assert.throws(()=>readDocument(cfgStrict,outsideFile,f.projectId),/outside project directories/);
  assert.throws(()=>readDocument(cfgStrict,path.join(workJunction,'scratch.txt'),f.projectId),(err:any)=>err instanceof DocumentReadError && err.code==='DOCUMENT_LINK_UNAVAILABLE' && err.status===403);
});
