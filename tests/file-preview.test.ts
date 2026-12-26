import test from 'node:test';
import assert from 'node:assert/strict';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {fileKind,fileIdFromUrl,loadPreview,responseFilename} from '../ui/file-preview-data';
import {FileLink} from '../ui/file-preview';
import {ChatMarkdown} from '../ui/chat-markdown';
import {loadServerCatalog, translateServerError} from '../ui/i18n/index.ts';

test('unsupported published attachments and inline links render just one native download',()=>{
  const id='download-1';
  for(const name of ['RTX6000D-QuickCheck.exe','archive.zip','installer.msi','report.pdf']) {
    for (const html of [
      renderToStaticMarkup(createElement(FileLink,{file:{id,name},className:'card'})),
      renderToStaticMarkup(createElement(ChatMarkdown,{text:`[${name}](/api/files/${id})`})),
    ]) {
      assert.equal(html.match(/<a /g)?.length,1);
      assert.ok(html.includes(`href="/api/files/${id}"`));
      assert.ok(html.includes(`download="${name}"`));
      assert.ok(html.includes(`aria-label="Download ${name}"`));
      assert.match(html,/title="Download"/);
      assert.doesNotMatch(html,/\?preview=|target=|class="file-download"/);
    }
  }
  const mimeOnly=renderToStaticMarkup(createElement(FileLink,{file:{id,mime:'application/zip'}}));
  assert.match(mimeOnly,/href="\/api\/files\/download-1" download=""/);
  assert.doesNotMatch(mimeOnly,/\?preview=|target=/);
});

test('previewable published files and unknown inline names retain preview and download actions',()=>{
  for (const label of ['report.md','photo.png','report.html','output.txt','Download English text']) {
    const html=renderToStaticMarkup(createElement(ChatMarkdown,{text:`[${label}](/api/files/example)`}));
    assert.equal(html.match(/<a /g)?.length,2);
    assert.match(html,/href="\/\?preview=example/);
    assert.match(html,/class="file-download" href="\/api\/files\/example" download=/);
    if (label==='Download English text') assert.match(html,/href="\/\?preview=example"/);
  }
});

test('ChatMarkdown uses a download URL only for non-previewable document filenames',()=>{
  for (const [name,direct] of [['RTX6000D-QuickCheck.exe',true],['RTX6000DQuickCheck.cs',false]] as const) {
    const path='file:///C:/Example/'+name;
    const html=renderToStaticMarkup(createElement(ChatMarkdown,{text:`[${name}](${path})`,project:'Example'}));
    const params=new URLSearchParams({path,project:'Example',base:''}).toString().replaceAll('&','&amp;');
    assert.ok(html.includes(`href="/api/document${direct?'/download':''}?${params}"`),html);
    if (direct) assert.ok(html.includes(`download="${name}"`));
    else assert.doesNotMatch(html,/ download=/);
  }
});

test('each server locale supplies the document download limit message',async()=>{
  const messages=new Set<string>();
  for(const locale of ['en','ru','ar','zh-CN'] as const) {
    await loadServerCatalog(locale);
    const message=translateServerError({code:'DOCUMENT_DOWNLOAD_TOO_LARGE',errorKey:'document.DOCUMENT_DOWNLOAD_TOO_LARGE'},'document',locale,'');
    assert.ok(message && message.includes('256'),locale);
    messages.add(message);
  }
  assert.equal(messages.size,4);
});

test('published generic MIME retains image, Markdown and HTML preview kinds',()=>{
  assert.equal(fileKind('status-390.PNG','application/octet-stream'),'image');
  assert.equal(fileKind('notes-extra.md','application/octet-stream'),'markdown');
  assert.equal(fileKind('compact-report.html','application/octet-stream'),'html');
  assert.equal(fileKind('backup.zip','application/octet-stream'),'unsupported');
});
test('only exact local attachment routes are eligible for interception',()=>{
  assert.equal(fileIdFromUrl('/api/files/abc-123'),'abc-123');
  assert.equal(fileIdFromUrl('/api/files/abc-123/preview'),'abc-123');
  assert.equal(fileIdFromUrl('/?preview=abc-123'),'abc-123');
  assert.equal(fileIdFromUrl('/?preview=abc-123&name=report.md'),'abc-123');
  for(const url of [
    '/api/files/../config',
    'https://other/api/files/id',
    '//other/api/files/id',
    '/api/files/a%2fb',
    '/api/files/id?path=secret',
    '/api/files/id#frag',
    '/?preview=abc-123&extra=1',
    '/?preview=../secret',
    '\u200b/api/files/../config',
    '↗/api/files/a%2fb',
    'http://198.51.100.11:47830/api/files/11111111-1111-4111-8111-111111111111',
  ])assert.equal(fileIdFromUrl(url),null,url);
});
test('malformed model-inserted prefixes around /api/files/<id> and same-origin URLs normalize safely',()=>{
  const id='22222222-2222-4222-8222-222222222222';
  for(const url of [
    `\u200b/api/files/${id}`,
    `%E2%80%8B/api/files/${id}`,
    `\u200c/api/files/${id}`,
    `%E2%80%8C/api/files/${id}`,
    `\ufeff/api/files/${id}`,
    `%EF%BB%BF/api/files/${id}`,
    ` /api/files/${id} `,
    `%20/api/files/${id}%20`,
    `</api/files/${id}>`,
    `< /api/files/${id} >`,
    `%3C%20/api/files/${id}%20%3E`,
    `\\/api/files/${id}`,
    `%5C/api/files/${id}`,
    `↗/api/files/${id}`,
    `%E2%86%97/api/files/${id}`,
    `../api/files/${id}`,
    `./api/files/${id}`,
  ])assert.equal(fileIdFromUrl(url),id,url);

  const origin='http://198.51.100.11:47830';
  assert.equal(fileIdFromUrl(`${origin}/api/files/${id}`,origin),id);
  assert.equal(fileIdFromUrl(`<${origin}/api/files/${id}>`,origin),id);
  assert.equal(fileIdFromUrl(`\u200b${origin}/api/files/${id}`,origin),id);
  assert.equal(fileIdFromUrl(`${origin}/?preview=${id}&name=post.md`,origin),id);
  assert.equal(fileIdFromUrl(`${origin}/api/files/${id}`,'http://127.0.0.1:47830'),null);
  assert.equal(fileIdFromUrl(`${origin}/api/files/${id}?path=secret`,origin),null);
});
test('ChatMarkdown renders zero-width and arrow-prefixed /api/files links as FileLink rather than /api/document',()=>{
  const id='22222222-2222-4222-8222-222222222222';
  const md=[
    `**[Download English text - Demo OSS](\u200b/api/files/${id})**`,
    `[Arrow](↗/api/files/${id})`,
    `[Relative](../api/files/${id})`,
    `[Unsafe](\u200bjavascript:alert(1))`,
  ].join('\n\n');
  const html=renderToStaticMarkup(createElement(ChatMarkdown,{text:md,project:'DemoProject'}));
  assert.doesNotMatch(html,/\/api\/document\?/);
  assert.match(html,new RegExp(`href="/\\?preview=${id}"`));
  assert.match(html,new RegExp(`href="/api/files/${id}"`));
  assert.doesNotMatch(html,/javascript:/i);
});
test('UTF-8 Content-Disposition is decoded without treating malformed data as code',()=>{
  assert.equal(responseFilename("attachment; filename*=UTF-8''caf%C3%A9.md"),'café.md');
  assert.equal(responseFilename("attachment; filename*=UTF-8''%ZZ",'fallback.txt'),'fallback.txt');
});
test('invalid file IDs fail before fetch',async()=>{
  const original=globalThis.fetch;let calls=0;
  globalThis.fetch=async()=>{calls++;throw Error('must not fetch');};
  try {await assert.rejects(loadPreview({id:'../config'},new AbortController().signal),/Invalid file link/);assert.equal(calls,0);}finally{globalThis.fetch=original;}
});
test('response metadata determines preview without chat metadata or extra requests',async()=>{
  const original=globalThis.fetch;const calls:string[]=[];
  globalThis.fetch=async(input)=>{calls.push(String(input));return new Response('# title',{headers:{'Content-Type':'application/octet-stream','Content-Disposition':"attachment; filename*=UTF-8''report.md"}});};
  try {const result=await loadPreview({id:'result'},new AbortController().signal);assert.equal(result.kind,'markdown');assert.equal(new TextDecoder().decode(result.bytes),'# title');assert.deepEqual(calls,['/api/files/result']);}finally{globalThis.fetch=original;}
});
test('stream size cap cancels oversized content even without Content-Length',async()=>{
  const original=globalThis.fetch;let cancelled=false;
  globalThis.fetch=async()=>new Response(new ReadableStream({pull(c){c.enqueue(new Uint8Array(1024*1024));},cancel(){cancelled=true;}}),{headers:{'Content-Type':'text/plain'}});
  try {await assert.rejects(loadPreview({id:'large',name:'large.txt'},new AbortController().signal),/too large/i);assert.equal(cancelled,true);}finally{globalThis.fetch=original;}
});
test('unsupported bytes are not buffered and can still be downloaded separately',async()=>{
  const original=globalThis.fetch;let cancelled=false;
  globalThis.fetch=async()=>new Response(new ReadableStream({cancel(){cancelled=true;}}),{headers:{'Content-Type':'application/zip'}});
  try {const result=await loadPreview({id:'archive',name:'archive.zip'},new AbortController().signal);assert.equal(result.kind,'unsupported');assert.equal(result.bytes.length,0);assert.equal(cancelled,true);}finally{globalThis.fetch=original;}
});
test('HTML preview uses HEAD metadata check without downloading a second 4 MiB body (118-V2-P2-02)',async()=>{
  const original=globalThis.fetch;const calls:Array<{url:string;method:string}>=[];
  globalThis.fetch=async(input,init)=>{
    calls.push({url:String(input),method:String(init?.method||'GET')});
    return new Response(null,{status:200,headers:{'Content-Type':'text/html; charset=utf-8','Content-Length':String(4*1024*1024),'Content-Disposition':"attachment; filename*=UTF-8''report.html"}});
  };
  try {
    const result=await loadPreview({id:'html-1',name:'report.html'},new AbortController().signal);
    assert.equal(result.kind,'html');
    assert.equal(result.bytes.length,0);
    assert.deepEqual(calls,[{url:'/api/files/html-1',method:'HEAD'}]);
  } finally {globalThis.fetch=original;}
});
