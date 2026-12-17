import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {geminiPromptContent,geminiImageIdentity,geminiContentEvent,GEMINI_IMAGE_BYTES} from '../src/gemini-content.ts';
import type {Attachment,Message} from '../src/types.ts';

import {jpeg,samsungTail} from './fixtures/samsung-capture.ts';
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
const webp=Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA','base64');

function setup(t:test.TestContext) {
  assert(process.env.AW_TEST_ROOT);const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'universal-image-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return (bytes:Buffer,mime='image/jpeg')=>{
    const id=randomUUID(),file=path.join(root,id);fs.writeFileSync(file,bytes);
    const a:Attachment={id,path:file,name:'anonymous.img',mime,size:bytes.length,sha256:hash(bytes),createdAt:'2026-01-01T00:00:00Z'};
    const m:Message={id:randomUUID(),conversationId:'private',role:'user',text:'Inspect',attachments:[id],status:'queued',nativeTurnId:null,createdAt:a.createdAt};
    return {a,m};
  };
}

function buildSamsungCameraUltraHdrJpeg(): Buffer {
  // Primary JPEG + Secondary Ultra HDR Gain Map JPEG (MPF) + Samsung Camera SEF ver 107
  const makeRec = (type: number, name: string, val: Buffer) => {
    const nb = Buffer.from(name, 'ascii');
    const rec = Buffer.alloc(8 + nb.length + val.length);
    rec.writeUInt16LE(0, 0);
    rec.writeUInt16LE(type, 2);
    rec.writeUInt32LE(nb.length, 4);
    nb.copy(rec, 8);
    val.copy(rec, 8 + nb.length);
    return {type, rec};
  };
  const recs = [
    makeRec(0x0a01, 'Image_UTC_Data', Buffer.from('1796031177465', 'ascii')),
    makeRec(0x0aa1, 'MCC_Data', Buffer.from('424', 'ascii')),
    makeRec(0x0d21, 'Camera_Scene_Info', Buffer.from('2', 'ascii')),
    makeRec(0x0cc1, 'Color_Display_P3', Buffer.from([0x0c, 0x06, 0x06])),
    makeRec(0x0cd2, 'Photo_HDR_Info', Buffer.from([0x00])),
    makeRec(0x0c61, 'Camera_Capture_Mode_Info', Buffer.from('1', 'ascii')),
  ];
  const body = Buffer.concat(recs.map((r) => r.rec));
  const sefhLen = 12 + 12 * recs.length;
  const sefh = Buffer.alloc(sefhLen);
  sefh.write('SEFH', 0, 'ascii');
  sefh.writeUInt32LE(107, 4);
  sefh.writeUInt32LE(recs.length, 8);
  let cursor = 0;
  for (let i = 0; i < recs.length; i++) {
    const e = 12 + i * 12;
    sefh.writeUInt16LE(0, e);
    sefh.writeUInt16LE(recs[i].type, e + 2);
    sefh.writeUInt32LE(body.length - cursor, e + 4);
    sefh.writeUInt32LE(recs[i].rec.length, e + 8);
    cursor += recs[i].rec.length;
  }
  const footer = Buffer.alloc(8);
  footer.writeUInt32LE(sefhLen, 0);
  footer.write('SEFT', 4, 'ascii');
  return Buffer.concat([jpeg, jpeg, body, sefh, footer]);
}

test('Universal JPEG/PNG/WebP containers across all device trailers retain original bytes and receipt identity',async t=>{
  const file=setup(t);
  // Progressive SOF2 + RST0 restart marker + padded 0xFF before EOI
  const progressiveRstJpeg = Buffer.from([
    0xff,0xd8,
    0xff,0xc2,0x00,0x0b,0x08,0x00,0x01,0x00,0x01,0x01,0x01,0x11,0x00,
    0xff,0xda,0x00,0x08,0x01,0x01,0x00,0x00,0x3f,0x00,
    0x12,0xff,0x00,0x34,0xff,0xd0,0x56,0xff,0xff,0xd9,
  ]);
  // Google/Android Motion Photo (JPEG + MP4 ftyp trailer)
  const motionPhotoJpeg = Buffer.concat([jpeg, Buffer.from([0,0,0,16,0x66,0x74,0x79,0x70,0x6d,0x70,0x34,0x32,0,0,0,0])]);
  // Apple/Pixel MPF Ultra HDR (2 concatenated JPEGs) + zero-padded JPEG
  const mpfJpeg = Buffer.concat([jpeg, jpeg]);
  const zeroPaddedJpeg = Buffer.concat([jpeg, Buffer.alloc(16, 0)]);

  const validSamples: Array<{label: string; mime: string; bytes: Buffer}> = [
    {label: 'ordinary JPEG', mime: 'image/jpeg', bytes: jpeg},
    {label: 'Samsung Capture SEF screenshot', mime: 'image/jpeg', bytes: Buffer.concat([jpeg, samsungTail().bytes])},
    {label: 'Samsung Camera Ultra HDR (Gain Map + Camera SEF)', mime: 'image/jpeg', bytes: buildSamsungCameraUltraHdrJpeg()},
    {label: 'MPF multi-JPEG (Apple/Pixel Ultra HDR)', mime: 'image/jpeg', bytes: mpfJpeg},
    {label: 'Motion Photo (JPEG + MP4 trailer)', mime: 'image/jpeg', bytes: motionPhotoJpeg},
    {label: 'Zero-padded hardware encoder JPEG', mime: 'image/jpeg', bytes: zeroPaddedJpeg},
    {label: 'Progressive JPEG with RST0 & FF fill', mime: 'image/jpeg', bytes: progressiveRstJpeg},
    {label: 'PNG with trailing metadata/padding after IEND', mime: 'image/png', bytes: Buffer.concat([png, Buffer.alloc(8, 0)])},
    {label: 'WebP with trailing padding after RIFF size', mime: 'image/webp', bytes: Buffer.concat([webp, Buffer.alloc(4, 0)])},
  ];

  for(const sample of validSamples) {
    const {a,m}=file(sample.bytes,sample.mime),before=fs.statSync(a.path,{bigint:true});
    const prompt=await geminiPromptContent(m,[a],true),image=prompt[1];
    assert.equal(image.type,'image',sample.label);
    if(image.type!=='image')throw Error('Image missing');
    assert.equal(image.mimeType,sample.mime,sample.label);
    assert(Buffer.from(image.data,'base64').equals(sample.bytes),'no stripping or re-encoding: '+sample.label);
    const identity={mimeType:a.mime,bytes:a.size,sha256:a.sha256};
    assert.deepEqual(geminiImageIdentity(image),identity,sample.label);
    const echo=geminiContentEvent({params:{update:{content:image}}});
    assert.deepEqual(echo.params.update.content.identity,identity,sample.label);
    assert.equal(echo.params.update.content.data,undefined);
    assert.equal(JSON.stringify(echo).includes('anonymous'),false);
    assert(fs.readFileSync(a.path).equals(sample.bytes));
    assert.equal(fs.statSync(a.path,{bigint:true}).mtimeNs,before.mtimeNs);
  }
});

test('truncated, structurally damaged, or MIME-spoofed primary image containers still fail closed before submission',async t=>{
  const file=setup(t),tail=samsungTail();
  const badSamples: Array<{label: string; mime: string; bytes: Buffer}> = [
    {label: 'JPEG missing EOI with SEF glued on', mime: 'image/jpeg', bytes: Buffer.concat([jpeg.subarray(0,-2), tail.bytes])},
    {label: 'JPEG truncated inside header + SEF', mime: 'image/jpeg', bytes: Buffer.concat([jpeg.subarray(0,10), tail.bytes])},
    {label: 'JPEG missing SOF (SOI + SOS + EOI)', mime: 'image/jpeg', bytes: Buffer.from([0xff,0xd8,0xff,0xda,0x00,0x02,0x00,0xff,0xd9])},
    {label: 'JPEG missing SOS (SOI + SOF + EOI)', mime: 'image/jpeg', bytes: Buffer.from([0xff,0xd8,0xff,0xc0,0x00,0x08,0x08,0x00,0x01,0x00,0x01,0x01,0xff,0xd9])},
    {label: 'JPEG zero-width SOF', mime: 'image/jpeg', bytes: Buffer.from([0xff,0xd8,0xff,0xc0,0x00,0x08,0x08,0x00,0x01,0x00,0x00,0x01,0xff,0xda,0x00,0x02,0x01,0xff,0xd9])},
    {label: 'JPEG invalid 0x00 marker', mime: 'image/jpeg', bytes: Buffer.from([0xff,0xd8,0xff,0x00,0x00,0x02,0xff,0xd9])},
    {label: 'JPEG truncated scan ending on bare 0xFF', mime: 'image/jpeg', bytes: Buffer.from([0xff,0xd8,0xff,0xc0,0x00,0x08,0x08,0x00,0x01,0x00,0x01,0x01,0xff,0xda,0x00,0x02,0x11,0xff])},
    {label: 'HTML spoofed as JPEG', mime: 'image/jpeg', bytes: Buffer.from('<html>not a jpeg</html>')},
    {label: 'PNG spoofed as JPEG', mime: 'image/jpeg', bytes: png},
    {label: 'Truncated PNG before IEND', mime: 'image/png', bytes: png.subarray(0,-8)},
    {label: 'PNG with bad CRC32', mime: 'image/png', bytes: (()=>{const b=Buffer.from(png);b[20]^=0xff;return b;})()},
    {label: 'Truncated WebP', mime: 'image/webp', bytes: webp.subarray(0,-2)},
  ];
  for(const sample of badSamples){
    const {a,m}=file(sample.bytes,sample.mime);
    await assert.rejects(geminiPromptContent(m,[a],true),/Gemini image not submitted/,sample.label);
  }
});

test('Universal image allowance keeps source hash, canonical storage, capability, attachment binding and original-byte budget guards',async t=>{
  const {a,m}=setup(t)(buildSamsungCameraUltraHdrJpeg(),'image/jpeg');
  await assert.rejects(geminiPromptContent(m,[{...a,sha256:'0'.repeat(64)}],true),/byte identity/);
  await assert.rejects(geminiPromptContent(m,[{...a,size:a.size-1}],true),/size changed/);
  await assert.rejects(geminiPromptContent(m,[a],false),/capability/);
  await assert.rejects(geminiPromptContent({...m,attachments:['foreign']},[a],true),/binding/);
  await assert.rejects(geminiPromptContent(m,[{...a,size:GEMINI_IMAGE_BYTES+1}],true),/budget/);
  const changed={...a,storage:{logicalBytes:a.size,logicalSha256:'0'.repeat(64)}} as Attachment;
  await assert.rejects(geminiPromptContent(m,[changed],true),/canonical storage identity/);
});
