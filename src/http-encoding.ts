import fs from 'node:fs';
import path from 'node:path';
import {brotliCompress,constants,gzip} from 'node:zlib';

export type HttpEncoding='br'|'gzip';
function encodingWeights(header:string|string[]|undefined) {
  const weights=new Map<string,number>();
  for(const part of (Array.isArray(header)?header.join(','):header||'').split(',')) {
    const [token,...parameters]=part.trim().toLowerCase().split(';');
    if(!token)continue;
    let q=1;
    for(const parameter of parameters) {
      const match=parameter.trim().match(/^q\s*=\s*(.*)$/);
      if(match)q=/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(match[1])?Number(match[1]):0;
    }
    weights.set(token,q);
  }
  return weights;
}
export function identityAllowed(header:string|string[]|undefined) {
  const weights=encodingWeights(header);
  return weights.has('identity') ? weights.get('identity')!>0 : weights.get('*')!==0;
}
export function acceptedEncoding(header:string|string[]|undefined,available:HttpEncoding[]=['br','gzip']):HttpEncoding|null {
  if(!header)return null;
  const weights=encodingWeights(header);
  const quality=(name:string)=>weights.get(name)??weights.get('*')??0;
  const preferred=available.map((encoding,index)=>({encoding,q:quality(encoding),index})).filter(x=>x.q>0).sort((a,b)=>b.q-a.q||a.index-b.index)[0];
  if(!preferred || (weights.get('identity')??0)>preferred.q)return null;
  return preferred.encoding;
}
export function encodeBuffer(bytes:Buffer,encoding:HttpEncoding):Promise<Buffer> {
  return new Promise((resolve,reject)=>{
    const done=(error:Error|null,result:Buffer)=>error?reject(error):resolve(result);
    if(encoding==='br')brotliCompress(bytes,{params:{[constants.BROTLI_PARAM_QUALITY]:4}},done);
    else gzip(bytes,{level:6},done);
  });
}
export function varyEncoding(value:string|string[]|number|undefined) {
  const fields=(Array.isArray(value)?value.join(','):String(value||'')).split(',').map(x=>x.trim()).filter(Boolean);
  if(fields.some(x=>x==='*'||x.toLowerCase()==='accept-encoding'))return fields.join(', ');
  return [...fields,'Accept-Encoding'].join(', ');
}
function inside(root:string,file:string) {
  const relative=path.relative(root,file);
  return !!relative && relative!=='..' && !relative.startsWith('..'+path.sep) && !path.isAbsolute(relative);
}
/** Both the public asset and its optional compressed sibling must stay in the real asset root. */
export function resolveStaticAsset(root:string,pathname:string,accept:string|string[]|undefined) {
  const base=path.resolve(root),requested=path.resolve(base,'.'+pathname);
  if(requested!==base && !inside(base,requested))throw Object.assign(Error('Invalid path'),{status:403});
  const isFile=fs.existsSync(requested)&&fs.statSync(requested).isFile();
  const reqRel=path.relative(base,requested).replaceAll('\\','/');
  if(!isFile && (/^assets\//i.test(reqRel) || /\.(?:js|mjs|css|map)$/i.test(reqRel))) {
    throw Object.assign(Error('Asset not found'),{status:404});
  }
  const selected=isFile?requested:path.join(base,'index.html');
  if(!fs.existsSync(selected))throw Object.assign(Error('UI has not been built yet'),{status:503});
  const realRoot=fs.realpathSync(base),realFile=fs.realpathSync(selected);
  if(!inside(realRoot,realFile))throw Object.assign(Error('File is outside the UI directory'),{status:403});
  const extension=path.extname(selected).toLowerCase(),relative=path.relative(base,selected).replaceAll('\\','/');
  const compressible=['.js','.css','.svg'].includes(extension);
  const variants=new Map<HttpEncoding,string>();
  if(compressible)for(const [encoding,suffix] of [['br','.br'],['gzip','.gz']] as const) {
    const paired=selected+suffix;
    if(!fs.existsSync(paired)||!fs.statSync(paired).isFile())continue;
    const realPair=fs.realpathSync(paired);
    if(!inside(realRoot,realPair))throw Object.assign(Error('File is outside the UI directory'),{status:403});
    variants.set(encoding,realPair);
  }
  const encoding=acceptedEncoding(accept,[...variants.keys()]),file=encoding?variants.get(encoding)!:realFile;
  if(!encoding&&!identityAllowed(accept))throw Object.assign(Error('No acceptable response encoding'),{status:406});
  const mime:Record<string,string>={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.webmanifest':'application/manifest+json; charset=utf-8','.json':'application/json; charset=utf-8','.ico':'image/x-icon'};
  const immutable=/^assets\/.+-[A-Za-z0-9_-]{8}\.(?:js|css|svg)$/.test(relative);
  const noCache=['index.html','manifest.webmanifest'].includes(path.basename(selected));
  return {file,encoding,length:fs.statSync(file).size,contentType:mime[extension]||'application/octet-stream',vary:compressible,
    cacheControl:noCache?'no-cache':immutable?'public, max-age=31536000, immutable':'public, max-age=3600'};
}
