import {startStallDiagnostics,closeStallDiagnostics,diagnosticRequest,diagnosticStatus} from './stall-diagnostics.ts';
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { readConfig } from "./config.ts";
import { json } from "./http.ts";
import {DocumentReadError, readDocument, readDocumentImage} from './document-reader.ts';
import {WebShutdown} from './web-shutdown.ts';
import {markServiceStopping} from './service-lifecycle.ts';
import {proxyApi,proxyTimeouts,readWebUiVersion,WEB_UI_VERSION_HEADER} from './web-proxy.ts';
import {resolveStaticAsset} from './http-encoding.ts';
import {checkWebRequestSecurity,isDirectLoopback,validateTlsPair,webSecurityHeaders} from './http-security.ts';
import {bindPane, createTerminal, terminalOriginAllowed} from './terminal-pane.ts';
const cfg = readConfig();
const isTls = validateTlsPair(cfg);
const terminal = process.argv[2] === '--terminal-pane' && process.send
  ? createTerminal(await bindPane(process.argv[3])) : undefined;
startStallDiagnostics({directory:path.join(cfg.runtime,'stall-diagnostics'),role:'web',enabled:!cfg.testMode});
const proxyLimits=proxyTimeouts(cfg);
const webUiVersion=readWebUiVersion(cfg.assets);
const webProxyHeaders=webUiVersion?{[WEB_UI_VERSION_HEADER]:webUiVersion}:undefined;
const listener: http.RequestListener = (req, res) => diagnosticRequest('web',req,res,() => {
  try {
    const sec = checkWebRequestSecurity(req, {
      isTls,
      trustProxy: !!cfg.trustProxy,
      allowedHosts: cfg.allowedHosts,
    });
    if (!sec.ok) {
      return json(res, sec.status, { error: sec.error, code: sec.code, errorKey: 'web.' + sec.code, errorParams: {} });
    }
    const url = new URL(req.url || "/", `${sec.effectiveProto}://${sec.host.raw}`);
    if (url.pathname === '/internal/shutdown') {
      void lifecycle.request(req, res);
      return;
    }
    if (url.pathname === '/internal/health') {
      if (!isDirectLoopback(req))
        return json(res,403,{error:'Local maintenance only',errorKey:'web.local',errorParams:{}});
      if (req.method !== 'GET') return json(res,405,{error:'GET required',errorKey:'web.get',errorParams:{}});
      res.setHeader('Cache-Control','no-store');
      return json(res,lifecycle.draining?503:200,{ok:!lifecycle.draining,pid:process.pid,service:'web',diagnostics:diagnosticStatus()});
    }
    if (!lifecycle.observe(req, res)) return;
    if (url.pathname === '/api/terminal') {
      res.setHeader('Cache-Control', 'no-store');
      if (!terminal || !terminalOriginAllowed(req, sec.expectedOrigin, cfg.allowedHosts))
        return req.method === 'GET' ? json(res, 200, {enabled: false}) : json(res, 404, {});
      void terminal.handle(req, res, sec.expectedOrigin).catch(() => json(res, 503, {}));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/document') {
      res.setHeader('Cache-Control','no-store');
      if (webUiVersion) res.setHeader(WEB_UI_VERSION_HEADER, webUiVersion);
      for (const [k,v] of Object.entries(webSecurityHeaders({isHtml:false,isTls:sec.effectiveProto==='https'}))) res.setHeader(k,v);
      try { return json(res,200,readDocument(cfg,url.searchParams.get('path')||'',url.searchParams.get('project')||'',url.searchParams.get('base')||'')); }
      catch(e:any) {
        if (e instanceof DocumentReadError) {
          return json(res,e.status,{
            error:e.message,
            code:e.code,
            errorKey:'document.'+e.code,
            errorParams:{},
            ...(typeof e.localPath==='string'?{localPath:e.localPath}:{}),
          });
        }
        return json(res,400,{error:e?.code ? 'Failed to open document' : (e?.message || 'Failed to open document'),errorKey:'web.document',errorParams:{}});
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/document/raw') {
      res.setHeader('Cache-Control','no-store');
      try {
        const img=readDocumentImage(cfg,url.searchParams.get('path')||'',url.searchParams.get('project')||'',url.searchParams.get('base')||'');
        const disposition=`${url.searchParams.get('download')==='1'?'attachment':'inline'}; filename*=UTF-8''${encodeURIComponent(img.name)}`;
        res.writeHead(200,{
          ...webSecurityHeaders({isHtml:false,isTls:sec.effectiveProto==='https'}),
          'Content-Type':img.mime,
          'Content-Length':String(img.bytes.length),
          'Content-Disposition':disposition,
          'Content-Security-Policy':"default-src 'none'; sandbox",
          'Cache-Control':'no-store',
        });
        res.end(img.bytes);
        return;
      } catch(e:any) {
        if (e instanceof DocumentReadError) {
          return json(res,e.status,{error:e.message,code:e.code,errorKey:'document.'+e.code,errorParams:{}});
        }
        return json(res,400,{error:e?.code ? 'Failed to open image' : (e?.message || 'Failed to open image'),errorKey:'web.image',errorParams:{}});
      }
    }
    // All remaining /api/* routes (including /progress, /context, /message-state,
    // /native-history, /history-archives, /entities/history) are owned by manager/one SQL writer.
    if (url.pathname.startsWith("/api/")) {
      proxyApi(req,res,cfg.managerPort,proxyLimits,webProxyHeaders);
      return;
    }
    if (!['GET','HEAD'].includes(req.method || '')) {
      res.setHeader('Allow','GET, HEAD');
      return json(res,405,{error:'Method not allowed for static asset',errorKey:'web.method',errorParams:{}});
    }
    const asset=resolveStaticAsset(cfg.assets,decodeURIComponent(url.pathname),
      req.headers['accept-encoding']);
    const isHtml=asset.contentType.toLowerCase().startsWith('text/html');
    const rawPreviewId = isHtml && url.pathname === '/' ? (url.searchParams.get('preview') || '') : '';
    const previewFrameSrc =
      /^[a-zA-Z0-9_-]{1,128}$/.test(rawPreviewId)
        ? `${sec.expectedOrigin}/api/files/${encodeURIComponent(rawPreviewId)}/preview`
        : undefined;
    res.writeHead(200,{
      ...webSecurityHeaders({isHtml,isTls:sec.effectiveProto==='https',previewFrameSrc}),
      'Content-Type':asset.contentType,'Cache-Control':asset.cacheControl,'Content-Length':asset.length,
      ...(isHtml && webUiVersion ? {[WEB_UI_VERSION_HEADER]: webUiVersion} : {}),
      ...(asset.vary?{Vary:'Accept-Encoding'}:{}),
      ...(asset.encoding?{'Content-Encoding':asset.encoding}:{}),
    });
    if(req.method==='HEAD'){res.end();return;}
    fs.createReadStream(asset.file).on('error',()=>res.destroy()).pipe(res);
  } catch (error:any) {
    if(!res.headersSent&&error.status===406){res.writeHead(406,{'Cache-Control':'no-store','Content-Length':0,Vary:'Accept-Encoding'});res.end();return;}
    if (!res.headersSent) json(res, error.status||400, { error: error.status?error.message:"Invalid address", ...(error.status?{}:{errorKey:'web.address',errorParams:{}}) });
    else res.end();
  }
});
const server =
  isTls
    ? https.createServer(
        {
          cert: fs.readFileSync(cfg.tlsCert!),
          key: fs.readFileSync(cfg.tlsKey!),
          minVersion: 'TLSv1.2',
        },
        listener,
      )
    : http.createServer(listener);
let webStopping = false;
const stopWeb = () => {
  if (webStopping) return;
  webStopping = true;
  markServiceStopping(cfg.runtime,'web');
  server.close(async () => {
    await closeStallDiagnostics();
    try {
      if (process.connected) process.disconnect?.();
    } catch {}
    process.exit(0);
  });
  server.closeIdleConnections();
  // SSE/read connections must not keep the guardian alive indefinitely.
  // In-flight writes/uploads are rejected before drain is admitted.
  setTimeout(() => server.closeAllConnections(), 2000).unref();
};
const lifecycle = new WebShutdown(stopWeb);
const launcherManaged = process.env.COHAVERO_LAUNCHER_MANAGED === '1' && typeof process.send === 'function';
process.on('SIGINT', () => {
  // When managed by run-cohavero.mjs, let the launcher coordinate graceful drain (honoring 409 active writes).
  if (launcherManaged && process.connected) return;
  stopWeb();
});
process.on('SIGTERM', () => {
  if (launcherManaged && process.connected) return;
  stopWeb();
});
process.on('message', (msg: any) => {
  if (msg === 'cohavero:shutdown' || (msg && typeof msg === 'object' && msg.type === 'cohavero:shutdown')) {
    const res = lifecycle.tryShutdown({deferStop: true});
    const payload = {
      type: 'cohavero:shutdown-ack',
      pid: process.pid,
      ok: res.ok,
      ...(res.ok ? {} : {code: res.code, error: res.error}),
    };
    if (res.ok) {
      let sent = false;
      try {
        if (typeof process.send === 'function') {
          sent = process.send(payload, () => res.commit());
        }
      } catch {}
      if (!sent) res.commit();
      else setTimeout(() => res.commit(), 250).unref();
    } else {
      try {
        process.send?.(payload);
      } catch {}
    }
  }
});
server.listen(cfg.port, cfg.host, () => {
  const ready = {
    service: "web",
    port: cfg.port,
    host: cfg.host,
    pid: process.pid,
    tls: isTls,
    webUiVersion: webUiVersion || null,
  };
  console.log(JSON.stringify(ready));
  try {
    process.send?.({type: 'cohavero:web-ready', ...ready, terminalCode: terminal?.code});
  } catch {}
});
