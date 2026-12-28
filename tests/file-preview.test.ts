import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {fileKind,fileIdFromUrl,loadPreview,responseFilename} from '../ui/file-preview-data';
import {FileLink} from '../ui/file-preview';
import {ChatMarkdown, isDownloadableDocumentResult} from '../ui/chat-markdown';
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
  for (const [name,direct] of [
    ['RTX6000D-QuickCheck.exe',true],
    ['RTX6000DQuickCheck.cs',false],
    ['2026-12-28-G188-Mobile-And-Document-Reader-cf9cd3',false],
    ['1.12.0-release/',false],
  ] as const) {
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

test('isDownloadableDocumentResult identifies download-only and eligible oversized responses',()=>{
  assert.equal(isDownloadableDocumentResult({data:{kind:'download'}}),true);
  assert.equal(isDownloadableDocumentResult({error:{code:'textSize',downloadable:true}}),true);
  assert.equal(isDownloadableDocumentResult({error:{code:'DOCUMENT_TOO_LARGE',downloadable:true}}),true);
  assert.equal(isDownloadableDocumentResult({error:{code:'textSize'}}),false);
  assert.equal(isDownloadableDocumentResult({error:{code:'DOCUMENT_TOO_LARGE'}}),false);
  assert.equal(isDownloadableDocumentResult({error:{code:'DOCUMENT_PROTECTED',downloadable:true}}),false);
  assert.equal(isDownloadableDocumentResult({error:{code:'DOCUMENT_INVALID_IMAGE'}}),false);
  assert.equal(isDownloadableDocumentResult({data:{kind:'text'}}),false);
  assert.equal(isDownloadableDocumentResult({data:{kind:'image'}}),false);
  assert.equal(isDownloadableDocumentResult({data:{kind:'directory'}}),false);
});

test('DocumentPreviewProvider directory interactions, one-click downloads, Arabic RTL chevrons and 360px layout',async ctx=>{
  const {chromium}=await import('@playwright/test');
  const executablePath=[
    chromium.executablePath(),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles,'Google/Chrome/Application/chrome.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'],'Microsoft/Edge/Application/msedge.exe'),
  ].find((exe): exe is string => !!exe && fs.existsSync(exe));
  if (!executablePath) return ctx.skip('No Chromium browser installed');

  const {build:viteBuild}=await import('vite');
  const root=path.resolve(import.meta.dirname,'..');
  const harnessId='\0doc-viewer-test-harness';
  const harnessCode=`
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import {DocumentPreviewProvider, ChatMarkdown} from ${JSON.stringify(path.join(root,'ui','chat-markdown.tsx'))};
    import {I18nProvider} from ${JSON.stringify(path.join(root,'ui','i18n','index.ts'))};
    import {enCore} from ${JSON.stringify(path.join(root,'ui','i18n','locales','en','core.ts'))};
    import {arCore} from ${JSON.stringify(path.join(root,'ui','i18n','locales','ar','core.ts'))};

    const CATALOGS = {en: enCore, ar: arCore};

    function Harness({locale, markdown}) {
      const api = async (url, init) => window.__docApi(url, init);
      const initial = {choice: locale, locale, catalog: CATALOGS[locale] || enCore, pseudo: false, loadWarning: null};
      return React.createElement(
        I18nProvider,
        {initial},
        React.createElement(
          DocumentPreviewProvider,
          {api},
          React.createElement(ChatMarkdown, {text: markdown, project: 'Demo'}),
        ),
      );
    }

    let currentRoot = null;
    window.__mountHarness = (locale, markdown) => {
      const host = document.getElementById('app');
      if (currentRoot) currentRoot.unmount();
      currentRoot = createRoot(host);
      currentRoot.render(React.createElement(Harness, {locale, markdown}));
    };
  `;
  const built=await viteBuild({
    root,
    configFile:false,
    logLevel:'silent',
    build:{
      write:false,
      minify:false,
      rollupOptions:{
        input:harnessId,
        output:{format:'iife'},
      },
    },
    plugins:[{
      name:'virtual-doc-viewer-harness',
      resolveId(id){if(id===harnessId)return harnessId;return null;},
      load(id){if(id===harnessId)return harnessCode;return null;},
    }],
  });
  const output=Array.isArray(built)?built[0]:built;
  const jsChunk='output' in output ? output.output.find((c)=>c.type==='chunk') : undefined;
  assert.ok(jsChunk && jsChunk.type==='chunk');
  const css=[
    fs.readFileSync(path.join(root,'ui','theme.css'),'utf8'),
    fs.readFileSync(path.join(root,'ui','document-preview.css'),'utf8'),
  ].join('\n');

  const browser=await chromium.launch({executablePath,headless:true});
  ctx.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:360,height:715}});
  await page.setContent(`<!doctype html><html lang="en" dir="ltr"><head><style>${css}</style></head><body><div id="app"></div></body></html>`);
  await page.addScriptTag({content:jsChunk.code});

  // Intercept synthetic download anchor clicks without navigating away.
  await page.addScriptTag({content:`
    window.__downloads = [];
    window.__apiCalls = [];
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.hasAttribute('download') && (this.getAttribute('href') || '').startsWith('/api/document/download?')) {
        window.__downloads.push({ href: this.getAttribute('href'), download: this.getAttribute('download') });
        return;
      }
      return origClick.call(this);
    };
    const dirTarget = 'file:///C:/Demo/Work/release-189?literal=1';
    const subTarget = 'file:///C:/Demo/Work/release-189/nested-dir?literal=1';
    const parentTarget = 'file:///C:/Demo/Work?literal=1';
    const latinTarget = 'file:///C:/Demo/Work/release-189/latin1.cc?literal=1';
    const largeCcTarget = 'file:///C:/Demo/Work/release-189/large.cc?literal=1';
    const hugePngTarget = 'file:///C:/Demo/Work/release-189/huge.png?literal=1';
    const giantPngTarget = 'file:///C:/Demo/Work/release-189/giant.png?literal=1';
    const hppTarget = 'file:///C:/Demo/Work/release-189/scoped_no_alloc.hpp?literal=1';
    const slowATarget = 'file:///C:/Demo/Work/release-189/slow-a.hpp?literal=1';
    const slowBTarget = 'file:///C:/Demo/Work/release-189/slow-b.hpp?literal=1';
    const slowDlTarget = 'file:///C:/Demo/Work/release-189/slow-dl.exe?literal=1';
    window.__deferred = {};
    function deferFor(key) {
      return new Promise((resolve, reject) => {
        window.__deferred[key] = { resolve, reject };
      });
    }
    function docError(code, downloadable) {
      const err = new Error(code);
      err.code = code;
      err.errorKey = 'document.' + code;
      err.errorParams = {};
      if (downloadable) err.downloadable = true;
      return err;
    }
    window.__docApi = async function (url, init) {
      const p = new URLSearchParams((url.split('?')[1]) || '').get('path') || '';
      window.__apiCalls.push(p);
      if (p === dirTarget) {
        return {
          kind: 'directory',
          path: 'C:\\\\Demo\\\\Work\\\\release-189',
          name: 'release-189',
          parentPath: 'C:\\\\Demo\\\\Work',
          parentTarget,
          truncated: false,
          text: '',
          markdown: false,
          fragment: '',
          line: 0,
          entries: [
            { name: 'nested-dir', path: 'C:\\\\Demo\\\\Work\\\\release-189\\\\nested-dir', target: subTarget, kind: 'directory' },
            { name: 'giant.png', path: 'C:\\\\Demo\\\\Work\\\\release-189\\\\giant.png', target: giantPngTarget, kind: 'file', size: 300 * 1024 * 1024, previewKind: 'image' },
            { name: 'huge.png', path: 'C:\\\\Demo\\\\Work\\\\release-189\\\\huge.png', target: hugePngTarget, kind: 'file', size: 11 * 1024 * 1024, previewKind: 'image' },
            { name: 'large.cc', path: 'C:\\\\Demo\\\\Work\\\\release-189\\\\large.cc', target: largeCcTarget, kind: 'file', size: 2 * 1024 * 1024, previewKind: 'text' },
            { name: 'latin1.cc', path: 'C:\\\\Demo\\\\Work\\\\release-189\\\\latin1.cc', target: latinTarget, kind: 'file', size: 8, previewKind: 'text' },
            { name: 'scoped_no_alloc.hpp', path: 'C:\\\\Demo\\\\Work\\\\release-189\\\\scoped_no_alloc.hpp', target: hppTarget, kind: 'file', size: 128, previewKind: 'text' },
            { name: 'slow-a.hpp', path: 'C:\\\\Demo\\\\Work\\\\release-189\\\\slow-a.hpp', target: slowATarget, kind: 'file', size: 64, previewKind: 'text' },
            { name: 'slow-b.hpp', path: 'C:\\\\Demo\\\\Work\\\\release-189\\\\slow-b.hpp', target: slowBTarget, kind: 'file', size: 64, previewKind: 'text' },
            { name: 'slow-dl.exe', path: 'C:\\\\Demo\\\\Work\\\\release-189\\\\slow-dl.exe', target: slowDlTarget, kind: 'file', size: 64, previewKind: 'download' },
          ],
        };
      }
      if (p === slowATarget) {
        const res = await deferFor('slowA');
        if (init && init.signal && init.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        return res;
      }
      if (p === slowBTarget) {
        const res = await deferFor('slowB');
        if (init && init.signal && init.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        return res;
      }
      if (p === slowDlTarget) {
        const res = await deferFor('slowDl');
        if (init && init.signal && init.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        return res;
      }
      if (p === latinTarget) return { kind: 'download', path: 'C:\\\\Demo\\\\Work\\\\release-189\\\\latin1.cc', name: 'latin1.cc', size: 8, text: '', markdown: false, fragment: '', line: 0 };
      if (p === largeCcTarget) throw docError('textSize', true);
      if (p === hugePngTarget || p === 'file:///C:/Demo/Work/release-189/huge.png') throw docError('DOCUMENT_TOO_LARGE', true);
      if (p === giantPngTarget) throw docError('DOCUMENT_TOO_LARGE', false);
      if (p === hppTarget) return { kind: 'text', path: 'C:\\\\Demo\\\\Work\\\\release-189\\\\scoped_no_alloc.hpp', name: 'scoped_no_alloc.hpp', size: 18, text: '#pragma once\\n', markdown: false, fragment: '', line: 0 };
      throw docError('DOCUMENT_NOT_FOUND');
    };
    window.__mountHarness('en', '[release-189](' + dirTarget + ')\\n\\n[huge.png](file:///C:/Demo/Work/release-189/huge.png)');
  `});

  // Open directory from chat link.
  await page.locator('#app a', {hasText:'release-189'}).click();
  await page.locator('.document-dir-list').waitFor();

  // R1-01: Binary .cc, oversized .cc (even with previewKind='text'), and oversized .png (even with previewKind='image')
  // all download immediately in one click while keeping the modal on the directory listing.
  for (const name of ['latin1.cc','large.cc','huge.png']) {
    await page.locator('.document-dir-entry', {hasText:name}).click();
  }
  await page.waitForFunction(()=>((window as any).__downloads?.length||0)===3);
  const downloads=await page.evaluate(()=>(window as any).__downloads);
  assert.deepEqual(downloads.map((d:any)=>d.download),['latin1.cc','large.cc','huge.png']);
  // Directory listing stayed visible with zero stack pushes.
  assert.equal(await page.locator('.document-dir-list').isVisible(),true);

  // Previewable .hpp opens in modal with exactly 1 API request (no duplicate fetch) and Back returns to directory.
  await page.evaluate(()=>{ (window as any).__apiCalls=[]; });
  await page.locator('.document-dir-entry', {hasText:'scoped_no_alloc.hpp'}).click();
  await page.locator('.document-preview-body pre', {hasText:'#pragma once'}).waitFor();
  const hppCalls=await page.evaluate(()=>(window as any).__apiCalls);
  assert.equal(hppCalls.length,1);
  await page.locator('.document-preview header button').first().click();
  await page.locator('.document-dir-list').waitFor();

  // Non-downloadable oversized image (> 256 MiB) enters error modal without a download link.
  await page.locator('.document-dir-entry', {hasText:'giant.png'}).click();
  await page.locator('.document-preview-body [role="alert"]').waitFor();
  assert.equal(await page.locator('.document-preview a[download]').count(),0);
  await page.locator('.document-preview header button').first().click();
  await page.locator('.document-dir-list').waitFor();

  // R2-02: Overlapping clicks keep latest navigation intent and preserve independent confirmed downloads in both orders.
  // Order 1: Click slow-a.hpp then slow-b.hpp; resolve slow-a FIRST -> slow-a must NOT open or cancel slow-b.
  await page.locator('.document-dir-entry', {hasText:'slow-a.hpp'}).click();
  await page.locator('.document-dir-entry', {hasText:'slow-b.hpp'}).click();
  await page.waitForFunction(()=>Boolean((window as any).__deferred?.slowA && (window as any).__deferred?.slowB));
  await page.evaluate(()=>{
    (window as any).__deferred.slowA.resolve({kind:'text',path:'C:\\Demo\\Work\\release-189\\slow-a.hpp',name:'slow-a.hpp',size:6,text:'FIRST\n',markdown:false,fragment:'',line:0});
  });
  await page.waitForTimeout(50);
  assert.equal(await page.locator('.document-dir-list').isVisible(),true);
  await page.evaluate(()=>{
    (window as any).__deferred.slowB.resolve({kind:'text',path:'C:\\Demo\\Work\\release-189\\slow-b.hpp',name:'slow-b.hpp',size:7,text:'SECOND\n',markdown:false,fragment:'',line:0});
  });
  await page.locator('.document-preview-body pre', {hasText:'SECOND'}).waitFor();
  await page.locator('.document-preview header button').first().click();
  await page.locator('.document-dir-list').waitFor();

  // Order 2: Click slow-a.hpp then slow-dl.exe; resolve slow-a FIRST -> slow-dl STILL downloads and directory stays open.
  await page.evaluate(()=>{ (window as any).__downloads=[]; (window as any).__deferred={}; });
  await page.locator('.document-dir-entry', {hasText:'slow-a.hpp'}).click();
  await page.locator('.document-dir-entry', {hasText:'slow-dl.exe'}).click();
  await page.waitForFunction(()=>Boolean((window as any).__deferred?.slowA && (window as any).__deferred?.slowDl));
  await page.evaluate(()=>{
    (window as any).__deferred.slowA.resolve({kind:'text',path:'C:\\Demo\\Work\\release-189\\slow-a.hpp',name:'slow-a.hpp',size:6,text:'STALE\n',markdown:false,fragment:'',line:0});
  });
  await page.waitForTimeout(50);
  assert.equal(await page.locator('.document-dir-list').isVisible(),true);
  await page.evaluate(()=>{
    (window as any).__deferred.slowDl.resolve({kind:'download',path:'C:\\Demo\\Work\\release-189\\slow-dl.exe',name:'slow-dl.exe',size:64,text:'',markdown:false,fragment:'',line:0});
  });
  await page.waitForFunction(()=>((window as any).__downloads?.length||0)===1);
  assert.deepEqual(await page.evaluate(()=>(window as any).__downloads.map((d:any)=>d.download)),['slow-dl.exe']);
  assert.equal(await page.locator('.document-dir-list').isVisible(),true);

  // Order 3: Click slow-dl.exe then slow-b.hpp; resolve slow-b FIRST (opens preview), then resolve slow-dl -> download still fires independently.
  await page.evaluate(()=>{ (window as any).__downloads=[]; (window as any).__deferred={}; });
  await page.locator('.document-dir-entry', {hasText:'slow-dl.exe'}).click();
  await page.locator('.document-dir-entry', {hasText:'slow-b.hpp'}).click();
  await page.waitForFunction(()=>Boolean((window as any).__deferred?.slowDl && (window as any).__deferred?.slowB));
  await page.evaluate(()=>{
    (window as any).__deferred.slowB.resolve({kind:'text',path:'C:\\Demo\\Work\\release-189\\slow-b.hpp',name:'slow-b.hpp',size:9,text:'PREVIEWB\n',markdown:false,fragment:'',line:0});
  });
  await page.locator('.document-preview-body pre', {hasText:'PREVIEWB'}).waitFor();
  await page.evaluate(()=>{
    (window as any).__deferred.slowDl.resolve({kind:'download',path:'C:\\Demo\\Work\\release-189\\slow-dl.exe',name:'slow-dl.exe',size:64,text:'',markdown:false,fragment:'',line:0});
  });
  await page.waitForFunction(()=>((window as any).__downloads?.length||0)===1);
  assert.deepEqual(await page.evaluate(()=>(window as any).__downloads.map((d:any)=>d.download)),['slow-dl.exe']);
  await page.locator('.document-preview header button').first().click();
  await page.locator('.document-dir-list').waitFor();

  // R2-03: Verify actual rendered SVG chevron points RIGHT in EN LTR via getScreenCTM() and zero 360px overflow.
  const ltrChevron=await page.locator('.document-dir-chevron').first().evaluate((el)=>{
    const cs=getComputedStyle(el);
    const svg=el.querySelector('svg') as SVGSVGElement | null;
    const ctm=svg?.getScreenCTM();
    const baseX=ctm ? ctm.a*6 + ctm.e : NaN;
    const tipX=ctm ? ctm.a*10.5 + ctm.e : NaN;
    return {display:cs.display,transform:cs.transform,hasSvg:Boolean(svg),text:(el.textContent||'').trim(),baseX,tipX};
  });
  assert.equal(ltrChevron.hasSvg,true);
  assert.equal(ltrChevron.text,'');
  assert.equal(ltrChevron.display,'inline-flex');
  assert.equal(ltrChevron.transform,'none');
  assert.ok(ltrChevron.tipX > ltrChevron.baseX, `expected LTR chevron tip (${ltrChevron.tipX}) > base (${ltrChevron.baseX})`);

  const enOverflow=await page.locator('html,.document-preview,.document-preview-body,.document-dir-list,.document-dir-entry').evaluateAll(
    (els)=>els.map((el)=>({cls:el.className||el.tagName,overflow:el.scrollWidth-el.clientWidth})).filter((x)=>x.overflow>0),
  );
  assert.deepEqual(enOverflow,[]);

  // Close modal and open oversized image directly from chat link -> error modal MUST offer Download original.
  await page.locator('.document-preview header button').last().click();
  await page.locator('#app a', {hasText:'huge.png'}).click();
  await page.locator('.document-preview-body [role="alert"]').waitFor();
  assert.ok((await page.locator('.document-preview a[download][href^="/api/document/download?"]').count())>=2);
  await page.locator('.document-preview header button').last().click();

  // R1-05 & R2-03: Switch to Arabic RTL at 360x715 -> SVG chevron flips ONCE (points LEFT on screen), zero overflow.
  await page.evaluate(()=>{
    document.documentElement.lang='ar';
    document.documentElement.dir='rtl';
    const dirTarget='file:///C:/Demo/Work/release-189?literal=1';
    (window as any).__mountHarness('ar',`[release-189](${dirTarget})`);
  });
  await page.locator('#app a', {hasText:'release-189'}).click();
  await page.locator('.document-dir-chevron').waitFor();
  const rtlChevron=await page.locator('.document-dir-chevron').first().evaluate((el)=>{
    const cs=getComputedStyle(el);
    const svg=el.querySelector('svg') as SVGSVGElement | null;
    const ctm=svg?.getScreenCTM();
    const baseX=ctm ? ctm.a*6 + ctm.e : NaN;
    const tipX=ctm ? ctm.a*10.5 + ctm.e : NaN;
    return {
      display:cs.display,
      transform:cs.transform,
      closestDir:el.closest('[dir]')?.getAttribute('dir')||null,
      hasSvg:Boolean(svg),
      text:(el.textContent||'').trim(),
      baseX,
      tipX,
    };
  });
  assert.equal(rtlChevron.hasSvg,true);
  assert.equal(rtlChevron.text,'');
  assert.equal(rtlChevron.display,'inline-flex');
  assert.equal(rtlChevron.transform,'matrix(-1, 0, 0, 1, 0, 0)');
  assert.equal(rtlChevron.closestDir,'rtl');
  assert.ok(rtlChevron.tipX < rtlChevron.baseX, `expected RTL chevron tip (${rtlChevron.tipX}) < base (${rtlChevron.baseX})`);

  const arOverflow=await page.locator('html,.document-preview,.document-preview-body,.document-dir-list,.document-dir-entry').evaluateAll(
    (els)=>els.map((el)=>({cls:el.className||el.tagName,overflow:el.scrollWidth-el.clientWidth})).filter((x)=>x.overflow>0),
  );
  assert.deepEqual(arOverflow,[]);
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
