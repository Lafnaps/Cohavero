#!/usr/bin/env node
// Run from the project root. Only static UI resources ever leave the browser
// fixture. Even --url cannot send API requests, credentials or uploads to a server.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {parseArgs} from 'node:util';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
const {values:opts}=parseArgs({options:{
  url:{type:'string'},dist:{type:'string'},chrome:{type:'string'},pseudo:{type:'boolean'},help:{type:'boolean'},
}});
if(opts.help){
  console.log('node playwright-i18n-matrix.mjs [--dist dist | --url http://127.0.0.1:PORT] [--chrome PATH] [--pseudo]');
  process.exit(0);
}
assert.ok(!opts.url||!opts.dist,'choose one static source');
const base=opts.url?new URL(opts.url):new URL('https://cohavero.invalid');
if(opts.url)assert.ok(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(opts.url)&&base.port!=='0',
  'only http://127.0.0.1:PORT with no credentials, query, path or fragment');
const dist=opts.url?null:fs.realpathSync(opts.dist||process.env.AW_UI_CANDIDATE||'dist');
const origin=base.origin;
const require=createRequire(pathToFileURL(path.resolve('package.json')));
const {chromium}=require('@playwright/test');
const cases=[],report={source:opts.url?'loopback-static-only':'local-dist',origin,
  api:'synthetic, no API passthrough',cases};
const chatId='11111111-2222-4333-8444-555555555555', fileId='file1';
const previewPath='/?preview='+fileId+'&name=demo.html&locale=ar';
const draft='draft-中文-123', selector='.composer textarea', language='.i18n-switcher-select';
const stamp='2026-01-02T03:04:05Z';
const chat={id:chatId,title:'Demo 测试',kind:'personal',profile:'.codex',engine:'codex',model:'gpt-test',
  status:'idle',createdAt:stamp,updatedAt:stamp};
const entity={project:'Demo',entity:'test',title:'测试',engines:{codex:{model:'gpt-test'}}};
const project={id:'Demo',name:'Demo',entities:[entity]};
const apiData=p=>p==='/api/health'?{ok:true,eventSeq:0}:
  p==='/api/catalog'?{entities:[entity],projects:[project],profiles:[],engines:[],models:[],directory:[]}:
  p==='/api/conversations'?[chat]:p.endsWith('/'+chatId)?{conversation:chat,
    messages:[{id:'m1',createdAt:stamp,role:'user',text:'Hi 123',status:'completed'}],
    requests:[],activity:[],pendingRequests:[],events:[],tasks:[],works:[],attachments:[]}:
  p.endsWith('/progress')?{entries:[],hasMore:false,cursor:null}:
  p.includes('/native-history')?{messages:[],entries:[],hasMore:false}:
  p.endsWith('/context')?{tasks:[],items:[],messages:{},agents:[],sources:[],subagents:[]}:
  p.includes('limits')?{maxFileBytes:64000000}:p.includes('insights')?{items:[],groups:[]}:
  p.includes('tasks')?{items:[]}:{};
const desktop={width:1440,height:900},mobile={width:360,height:715};
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const clip=e=>String(e?.message||e).slice(0,420);
const mime={'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json',
  '.webmanifest':'application/manifest+json','.png':'image/png','.svg':'image/svg+xml','.ico':'image/x-icon','.woff2':'font/woff2'};
const csp="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "+
  "font-src 'self' data:; connect-src 'self'; manifest-src 'self'; frame-src "+origin+
  "/api/files/file1/preview; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";
async function resource(p){
  assert.ok(p==='/'||/^\/(?:assets\/|icons\/)?[\w.-]+\.(?:js|css|ico|json|png|svg|webmanifest|woff2)$/.test(p),'blocked path '+p);
  if(opts.url){
    // No browser cookies or redirects and no query/referrer forwarding. Only
    // GET the index and checked static filenames, including on an attached UI.
    const res=await fetch(origin+p,{redirect:'error',credentials:'omit',signal:AbortSignal.timeout(8000)});
    const headers={};
    for(const key of ['content-security-policy','x-content-type-options']){
      if(res.headers.has(key))headers[key]=res.headers.get(key);
    }
    return {body:Buffer.from(await res.arrayBuffer()),status:res.status,
      contentType:res.headers.get('content-type')||'application/octet-stream',headers};
  }
  const rel=p==='/'?'index.html':p.slice(1);
  if(!fs.existsSync(path.join(dist,rel)))return {status:404,body:''};
  const real=fs.realpathSync(path.join(dist,rel));
  assert.ok(real.startsWith(dist+path.sep),'path outside dist');
  return {body:fs.readFileSync(real),contentType:mime[path.extname(real)],headers:{
    'x-content-type-options':'nosniff',...(p==='/'?{'content-security-policy':csp}:{})}};
}

let browser, shell, arChunk, isolatedDownloadsDir;
async function run(name,viewport,initial,action,{fault=0,preview=false}={}){
  const entry={name,viewport,checks:[],api:[],streams:[],mutations:[],errors:[],expectedErrors:[],documents:0};
  cases.push(entry);
  const ctx=await browser.newContext({viewport,locale:'ru-RU',serviceWorkers:'block',acceptDownloads:false});
  try{
    await ctx.routeWebSocket('**/*',ws=>{entry.errors.push('WebSocket attempted');ws.close();});
    await ctx.addInitScript(id=>{
      if(window.top!==window)return;
      if(!location.search.includes('preview='))localStorage.setItem('aw-selected',id);
      window.__streams=[];window.__confirmations=[];
      window.confirm=message=>{window.__confirmations.push(String(message));return false;};
      window.EventSource=class extends EventTarget{
        constructor(url){super();this.url=String(url);this.readyState=1;
          const item={url:this.url,closed:false};this.record=item;window.__streams.push(item);
          queueMicrotask(()=>{this.onopen?.(new Event('open'));});
        }
        close(){this.readyState=2;this.record.closed=true;}
      };
    },chatId);
    let injected=0;
    const js=new Set();
    await ctx.route('**/*',async r=>{
      const req=r.request(),url=new URL(req.url()),p=url.pathname;
      try{
        if(url.origin!==origin)throw Error('off-origin blocked: '+url.origin);
        if(!['GET','HEAD'].includes(req.method())){
          entry.mutations.push(req.method()+' '+p);
          return await r.fulfill({status:405,json:{error:'read only'}});
        }
        if(p.startsWith('/api/')){
          entry.api.push(req.method()+' '+p+url.search);
          if(p==='/api/files/'+fileId)return await r.fulfill({contentType:'text/html',body:'',
            headers:{'Content-Disposition':'attachment; filename="demo.html"'}});
          if(p==='/api/files/'+fileId+'/preview')return await r.fulfill({contentType:'text/html',body:'<p>Preview</p>'});
          return await r.fulfill({json:apiData(p)});
        }
        if(p==='/'){
          entry.documents++;
          if(entry.documents>1)throw Error('unexpected document navigation');
          return await r.fulfill(shell);
        }
        if(p.endsWith('.js'))js.add(p);
        if(fault && p===arChunk){
          injected++;entry.injections=injected;
          return await r.fulfill({status:fault,contentType:fault===200?'text/html':'text/plain',
            headers:{'x-content-type-options':'nosniff'},body:fault===200?shell.body:'missing'});
        }
        return await r.fulfill(await resource(p));
      }catch(e){entry.errors.push(clip(e));await r.abort().catch(()=>{});}
    });
    const page=await ctx.newPage();
    page.setDefaultTimeout(3300);
    page.on('pageerror',e=>entry.errors.push('page: '+clip(e)));
    page.on('console',m=>{
      if(m.type()!=='error')return;
      const expected=fault && injected && (m.location().url===origin+arChunk || m.text().includes(arChunk)) &&
        /module script|MIME type|404|dynamically imported|failed to load resource/i.test(m.text());
      (expected?entry.expectedErrors:entry.errors).push('console: '+clip(m.text()));
    });
    page.on('dialog',async dialog=>{entry.errors.push('unexpected native dialog');await dialog.dismiss();});
    await page.goto(origin+initial,{waitUntil:'domcontentloaded',timeout:15000});
    if(preview)await page.locator('iframe').first().waitFor({state:'attached'});
    else await page.locator(selector).first().waitFor({state:'visible'});
    await settle(page);
    const check=async(label,fn)=>{
      try {await fn();entry.checks.push({label,ok:true});}
      catch(e){entry.checks.push({label,ok:false,error:clip(e)});}
    };
    await action({p:page,entry,check,js});
    await settle(page);
    entry.streams=await page.evaluate(()=>window.__streams);
    if(fault && !injected)entry.errors.push('target chunk never requested');
    if(entry.documents!==1)entry.errors.push('unexpected navigation count');
    if(preview){
      assert.deepEqual(entry.api,['HEAD /api/files/file1','GET /api/files/file1/preview']);
      assert.deepEqual(entry.streams,[]);
    }
  }catch(e){entry.errors.push(clip(e));}
  finally{
    await ctx.close();
    entry.status=entry.errors.length||entry.mutations.length||entry.checks.some(c=>!c.ok)?'fail':
      entry.unsupported?'unsupported':entry.checks.length?'pass':'fail';
  }
  return entry;
}
async function settle(p){
  await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));
  await wait(180);
}
async function layout(p,locale){
  const info=await p.evaluate(()=>{
    const d=document.documentElement;
    return {lang:d.lang,dir:d.dir,scroll:d.scrollWidth,width:d.clientWidth,saved:localStorage.getItem('aw-locale')};
  });
  assert.equal(info.lang,locale);
  assert.equal(info.dir,locale==='ar'?'rtl':'ltr');
  assert.ok(info.width>0 && info.scroll<=info.width,JSON.stringify(info));
  return info;
}
async function switchTo(p,locale){
  await p.locator(language).first().selectOption(locale,{force:true});
  await p.waitForFunction(l=>document.documentElement.lang===l&&localStorage.getItem('aw-locale')===l,locale);
  await settle(p);
}
async function sidebar(p,small){
  const bar=p.locator('.sidebar').first();
  if(small && !await bar.evaluate(el=>el.classList.contains('open'))){
    await p.locator('.mobile-menu').first().click();await settle(p);await wait(180);
  }
  return bar.boundingBox();
}
async function resize(p,css,sign){
  const el=p.locator(css).first();
  await el.waitFor({state:'visible'});
  const value=async attr=>Number(await el.getAttribute('aria-value'+attr));
  const now=()=>value('now');
  const start=await now();
  await el.press(sign===1?'ArrowRight':'ArrowLeft');await settle(p);
  assert.equal(await now(),start+16);
  await el.press('Home');assert.equal(await now(),await value('min'));
  await el.press('End');await settle(p);
  const max=await value('max');assert.ok(max>start);assert.equal(await now(),max);
  const box=await el.boundingBox();assert.ok(box);
  const x=box.x+box.width/2,y=box.y+box.height/2;
  await p.mouse.move(x,y);await p.mouse.down();
  try{await p.mouse.move(x-sign*40,y,{steps:5});}finally{await p.mouse.up();}
  await settle(p);assert.ok(Math.abs((await now())-(max-40))<=1,'wrong pointer direction/amount '+await now());
}
async function rtl({p,entry,check},small){
  await check('western digits in rendered UI and formatted date',async()=>{
    const result=await p.evaluate(()=>({text:document.body.innerText,
      date:[...document.querySelectorAll('time')].map(e=>e.textContent).join(' '),
      sample:new Intl.NumberFormat('ar-u-nu-latn',{useGrouping:false}).format(1234567890)}));
    assert.equal(result.sample,'1234567890');
    assert.match(result.date,/[0-9]/);assert.doesNotMatch(result.text+result.date,/[٠-٩۰-۹]/);
  });
  await check('sidebar at inline start',async()=>{
    if(small){
      const before=await p.locator('.sidebar').first().boundingBox();assert.ok(before&&before.x>=entry.viewport.width-1);
    }
    const box=await sidebar(p,small);
    assert.ok(box && box.width>100 && Math.abs(box.x+box.width-entry.viewport.width)<=1,JSON.stringify(box));
    if(small)await p.locator('.mobile-menu').first().evaluate(e=>e.click());
  });
  if(!small){
    await check('SidebarResize keyboard + pointer',()=>resize(p,'.sidebar-resize',-1));
    await check('RightPanelResize keyboard + pointer',async()=>{
      await p.locator('.progress-toggle').first().click();await resize(p,'.right-panel-resize',1);
    });
  }
  await check('checked switch moves left in RTL',async()=>{
    const el=p.locator('.chat-actions-menu input[role="switch"]').first();
    // Clone only the input to avoid invoking any settings action.
    const dx=await el.evaluate(e=>{
      const clone=e.cloneNode();clone.checked=true;e.parentNode.appendChild(clone);
      try {const s=getComputedStyle(clone,'::before');return {x:new DOMMatrixReadOnly(s.transform).m41,right:s.right};}
      finally {clone.remove();}
    });
    assert.equal(dx.x,-15);assert.equal(dx.right,'3px');
  });
  await check('Model button aria-label localized in ar (F8)',async()=>{
    const label=await p.locator('.header-model').first().getAttribute('aria-label');
    assert.equal(label,'النموذج');
  });
}

async function composition(p,el,word){
  await el.waitFor({state:'visible'});
  await el.fill(word);
  for(const key of ['Enter','Escape']){
    for(const mode of ['composing','229','both']){
      const prevented=await el.evaluate((e,{key,mode})=>{
        e.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true,data:e.value}));
        const ev=new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,
          isComposing:mode!=='229',keyCode:mode==='composing'?(key==='Enter'?13:27):229});
        if(mode!=='composing'&&ev.keyCode!==229)throw Error('missing 229');
        e.dispatchEvent(ev);
        e.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:e.value}));
        return ev.defaultPrevented;
      },{key,mode});
      await wait(60);
      assert.ok(await el.isVisible(),key+' / '+mode+' closed field, prevented='+prevented);
      assert.equal(await el.inputValue(),word);
      assert.ok(await el.evaluate(e=>document.activeElement===e),key+' moved focus');
    }
  }
}
async function ime(ctx,which){
  const {p,entry,check}=ctx;
  await check(which+' IME',async()=>{
    if(which==='Composer')return composition(p,p.locator(selector).first(),'待输入');
    if(which==='QuickSwitch'){
      await p.keyboard.press('Control+k');
      const dlg=p.locator('dialog.quick-picker[open]').first();
      const el=dlg.locator('input').first();
      await el.waitFor({state:'visible'});
      assert.ok(await p.locator('.picker-list button').count()>0);
      await composition(p,el,'测试');
      // W2-05: native dialog cancel event stays blocked during active IME composition, then closes after compositionend
      await el.evaluate(e=>{
        e.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true,data:e.value}));
        e.closest('dialog').dispatchEvent(new Event('cancel',{cancelable:true}));
      });
      await wait(40);
      assert.ok(await dlg.isVisible(),'cancel during composition closed QuickSwitch');
      await el.evaluate(e=>{
        e.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:e.value}));
        e.closest('dialog').dispatchEvent(new Event('cancel',{cancelable:true}));
      });
      await wait(40);
      assert.equal(await dlg.count(),0,'cancel after compositionend failed to close QuickSwitch');
      return;
    }
    await sidebar(p,entry.viewport.width<780);
    if(which==='ProjectFoldersModal'){
      await p.locator('.sidebar-folders-trigger').first().click();
      return composition(p,p.locator('.project-folders-create-form input').first(),'待输入');
    }
    await p.locator('.new-chat').first().click();
    await p.locator('.new-chat-dialog .entity-tree-trigger').first().click();
    const pickerDlg=p.locator('.entity-tree-picker-dialog[open]').first();
    const el=pickerDlg.locator('input').first();
    await el.waitFor({state:'visible'});
    await el.fill('测试');
    await p.locator('.entity-tree-picker-list button:visible').first().waitFor();
    await composition(p,el,'测试');
    await el.evaluate(e=>{
      e.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true,data:e.value}));
      e.closest('dialog').dispatchEvent(new Event('cancel',{cancelable:true}));
    });
    await wait(40);
    assert.ok(await pickerDlg.isVisible(),'cancel during composition closed EntityTreePicker');
    await el.evaluate(e=>{
      e.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:e.value}));
      e.closest('dialog').dispatchEvent(new Event('cancel',{cancelable:true}));
    });
    await wait(40);
    assert.equal(await pickerDlg.count(),0,'cancel after compositionend failed to close EntityTreePicker');
  });
}
async function stale({p,entry,check},preview){
  const url=p.url();
  if(!preview){
    await p.locator(selector).first().fill(draft);
    await p.locator(language).first().selectOption('ar',{force:true});
  }
  await check('manual recovery and cancel preserve state',async()=>{
    const banner=p.locator('.i18n-load-banner').first();
    await banner.waitFor({state:'visible'});
    await settle(p);
    const reload=banner.locator('button').filter({hasText:/reload|refresh/i}).first();
    await reload.waitFor({state:'visible'});
    assert.equal(entry.documents,1);
    assert.equal(await p.evaluate(()=>document.documentElement.lang),'en');
    await reload.click();
    await settle(p);await wait(300);
    const confirms=await p.evaluate(()=>window.__confirmations);
    assert.equal(confirms.length,1);assert.match(confirms[0],/draft|unsent/i);
    assert.match(confirms[0],/upload|attachment|file/i);
    assert.equal(p.url(),url);assert.equal(entry.documents,1);
    assert.equal(await p.evaluate(()=>localStorage.getItem('aw-locale')),null);
    if(!preview)assert.equal(await p.locator(selector).first().inputValue(),draft);
    else assert.ok(await p.locator('iframe').first().isVisible());
  });
}
async function matrix(){
  shell=await resource('/');
  assert.equal(shell.status??200,200);
  assert.match(shell.contentType,/text\/html/);
  const options=opts.chrome?{executablePath:opts.chrome}:{channel:'chrome'};
  isolatedDownloadsDir=fs.mkdtempSync(path.join(os.tmpdir(),'cohavero-pw-dl-'));
  browser=await chromium.launch({...options,headless:true,downloadsPath:isolatedDownloadsDir,args:['--disable-background-networking','--disable-sync',
    '--disable-component-update','--no-first-run']});
  report.browser=browser.version();
  const enJS=new Set();
  for(const viewport of [desktop,mobile]){
    const size=viewport.width;
    for(const lang of ['en','ru','ar','zh-CN']){
      await run(lang+'-'+size,viewport,lang==='en'?'/':'/?locale='+lang,async ctx=>{
        const {p,entry,check,js}=ctx;
        await check('lang, dir, overflow, diagnostic storage',async()=>{
          entry.layout=await layout(p,lang);assert.equal(entry.layout.saved,null);
        });
        if(lang==='en')for(const name of js)enJS.add(name);
        if(lang==='ar'){
          const extra=[...js].filter(n=>!enJS.has(n)&&/\/core-[\w-]+\.js$/.test(n));
          if(extra.length===1)arChunk=extra[0];
          await rtl(ctx,viewport===mobile);
        }
        if(lang==='zh-CN')await ime(ctx,'Composer');
      });
    }
    await run('pseudo-'+size,viewport,'/?locale=pseudo',async({p,entry,check})=>{
      const active=await p.evaluate(()=>document.body.innerText.includes('[!! ')||
        [...document.querySelectorAll('[aria-label]')].some(e=>e.getAttribute('aria-label').includes('[!! ')));
      if(!active&&!opts.pseudo){entry.unsupported='pseudo unavailable in this build';return;}
      await check('pseudo active and no overflow',async()=>{assert.ok(active);await layout(p,'en');});
    });
    for(const name of ['ProjectFoldersModal','EntityTreePicker','QuickSwitch']){
      await run('zh-CN-'+name+'-'+size,viewport,'/?locale=zh-CN',async ctx=>{
        await ctx.check('zh-CN',()=>layout(ctx.p,'zh-CN'));
        await ime(ctx,name);
      });
    }
  }
  await run('preview-ar',mobile,previewPath,async({p,check})=>{
    await check('preview isolated, filename and sandbox preserved',async()=>{
      assert.equal((await layout(p,'ar')).saved,null);
      assert.ok((await p.title()).includes('demo.html'));
      const sandbox=await p.locator('iframe').first().getAttribute('sandbox');
      assert.ok(sandbox!==null && !sandbox.includes('allow-same-origin'));
    });
  },{preview:true});
  for(const viewport of [desktop,mobile])await run('same-chat-'+viewport.width,viewport,'/',async({p,entry,check})=>{
    await check('en → ru → ar → zh-CN, zero API and SSE churn',async()=>{
      const el=p.locator(selector).first();
      await el.fill(draft);await settle(p);
      const before=await p.evaluate(()=>window.__streams), api=entry.api.length;
      const original=await el.elementHandle();
      assert.equal(before.length,1);assert.equal(before[0].closed,false);assert.ok(api>0);
      await layout(p,'en');
      for(const lang of ['ru','ar','zh-CN']){
        await switchTo(p,lang);
        assert.equal((await layout(p,lang)).saved,lang);
        assert.ok(await original.evaluate(e=>e.isConnected));
        assert.equal(await el.inputValue(),draft);
        assert.deepEqual(entry.api.slice(api),[]);
        assert.deepEqual(await p.evaluate(()=>window.__streams),before);
      }
    });
  });
  report.lazyLocale=arChunk;
  assert.ok(arChunk,'Could not identify the lazy Arabic core from the en/ar request difference');
  for(const fault of [200,404])for(const preview of [false,true]){
    await run('stale-'+fault+(preview?'-preview':'-main'),desktop,preview?previewPath:'/',
      ctx=>stale(ctx,preview),{fault,preview});
  }
}
try{await matrix();}catch(e){report.fatal=clip(e);}
finally{
  await browser?.close();
  if(isolatedDownloadsDir){try{fs.rmSync(isolatedDownloadsDir,{recursive:true,force:true});}catch{}}
  report.summary={pass:0,fail:0,unsupported:0};
  for(const row of cases)report.summary[row.status]++;
  if(report.fatal||report.summary.fail||!report.summary.pass)process.exitCode=1;
  process.stdout.write(JSON.stringify(report,null,2)+'\n');
}
