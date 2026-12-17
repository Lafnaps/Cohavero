import path from 'node:path';
import {deflateSync} from 'node:zlib';
import fs from 'node:fs';
import {createHash} from 'node:crypto';

/** No installed-instance config or provider home is read by browser fixtures. */
export function browserTestConfig(root:string):any {
  return {runtime:path.join(root,'runtime'),work:path.join(root,'work'),cache:path.join(root,'cache'),
    projects:path.join(root,'projects'),userRoot:path.join(root,'profiles'),kit:path.resolve('scripts'),
    node:process.execPath,python:process.env.AW_TEST_PYTHON || 'python',powershell:process.env.AW_TEST_PWSH || 'pwsh',
    codex:'codex',claude:'claude',gemini:'agy',manualMode:true,automaticIntervention:false};
}

/** Generated PNGs keep image tests independent of private attachment archives. */
export function fixturePng(width=32,height=24) {
  const chunk=(type:string,data:Buffer)=>{
    const body=Buffer.concat([Buffer.from(type),data]);let crc=0xffffffff;
    for(const byte of body){crc^=byte;for(let n=0;n<8;n++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}
    const size=Buffer.alloc(4),sum=Buffer.alloc(4);size.writeUInt32BE(data.length);sum.writeUInt32BE((crc^0xffffffff)>>>0);
    return Buffer.concat([size,body,sum]);
  };
  const header=Buffer.alloc(13);header.writeUInt32BE(width);header.writeUInt32BE(height,4);header[8]=8;header[9]=2;
  const pixels=Buffer.alloc((width*3+1)*height,128);for(let row=0;row<height;row++)pixels[row*(width*3+1)]=0;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]);
}

export function writeBrowserArchive(work:string) {
  const archive='example-archive',session='1111111111111111';
  const root=path.join(work,'sessions/history-archives',archive);
  fs.mkdirSync(path.join(root,'sessions'),{recursive:true});fs.mkdirSync(path.join(root,'images'),{recursive:true});
  const image=fixturePng(320,180),imageName=createHash('sha256').update(image).digest('hex')+'.png';
  fs.writeFileSync(path.join(root,'images',imageName),image);
  const sessions=Array.from({length:5},(_,group)=>{
    const id=group===0?session:String(group+1).repeat(16);
    const rows=Array.from({length:group===0?1474:12},(_,index)=>({id:`sample-${group}-${index}`,role:index%2?'assistant':'user',
      text:index===0?'Read the plan':index===32?'Stock GPU - synthetic search marker':'Sample message '+index,
      images:index===40?[imageName]:[]}));
    const bytes=Buffer.from(JSON.stringify(rows));fs.writeFileSync(path.join(root,'sessions',id+'.json'),bytes);
    return {id,project:'UtilityDemo',kind:group===0?'main':'helper',title:group===0?'Example archive':'Helper branch '+group,
      messages:rows.length,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  });
  fs.writeFileSync(path.join(root,'index.json'),JSON.stringify({schema:1,id:archive,label:'Example archive',sessions}));
  return {archive,session};
}
