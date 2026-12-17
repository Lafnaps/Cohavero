import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {stripTypeScriptTypes} from 'node:module';

// Exercise the private bounded reader without exporting it or constructing an app.
// The only supplied filesystem capability is an in-memory, read-only FileHandle.
function reader(initial: Buffer) {
  let bytes=initial, revision=1, inode=1, opens=0, closes=0;
  const source=fs.readFileSync(new URL('../src/chat-context.ts',import.meta.url),'utf8');
  const body=source.slice(source.indexOf('const identity ='),source.indexOf('async function childFiles('))
    .replace('export function indexContextRow','function indexContextRow');
  // Pinned Node 24 supports transform; newer declaration files expose only strip.
  const code=(stripTypeScriptTypes as unknown as (code:string,options:{mode:'transform'})=>string)(`(()=>{const indexes=new Map();${body};return readIndex;})()`,{mode:'transform'});
  const api=new vm.Script(code).runInNewContext({Buffer,fs:{promises:{async open(_file:string,flags:string){
    assert.equal(flags,'r');opens++;
    return {async stat(){return {size:bytes.length,mtimeMs:revision,ino:inode,birthtimeMs:inode};},
      async read(buffer:Buffer,offset:number,length:number,position:number){const n=bytes.copy(buffer,offset,position,position+length);return {bytesRead:n,buffer};},
      async close(){closes++;}};
  }}}});
  return {
    async read(kind='primary'){const ix=await api('fixture','Author',kind,'parent');return JSON.parse(JSON.stringify({...ix,messages:[...ix.messages],tasks:[...ix.tasks],turns:[...ix.turns]}));},
    append(value:string){bytes=Buffer.concat([bytes,Buffer.from(value)]);revision++;},
    replace(value:Buffer){bytes=value;revision++;inode++;},
    get bytes(){return bytes;},
    closed(){assert.equal(opens,closes);},
  };
}
const header=(timestamp:any='2026-10-20T12:00:00Z',child=false)=>({type:'session_meta',payload:{id:child?'child':'parent',timestamp,
  ...(child?{source:{subagent:{thread_spawn:{parent_thread_id:'parent'}}}}:{})}});
const item=(id:string,timestamp:any='2026-10-20T12:01:00Z',child=false)=>({type:'event_msg',timestamp,payload:{type:'item_completed',thread_id:child?'child':'parent',turn_id:'turn',item:{type:'AgentMessage',id,phase:'commentary'}}});
const line=(v:any)=>JSON.stringify(v);
const ids=(ix:any)=>ix.messages.map(([id]:any)=>id);

for(const eol of ['\n','\r\n'])test(`native reader preserves order, blank/invalid lines and unfinished tail (${JSON.stringify(eol)})`,async()=>{
  const text=[line(header()),'',line(item('first')),'{invalid "event_msg"',line(item('second')),'',line(item('unfinished'))].join(eol);
  const f=reader(Buffer.from(text)),ix=await f.read();
  assert.deepEqual(ids(ix),['native-first','native-second']);assert.equal(ix.partial,false);
  assert.equal(ix.offset,Buffer.from(text).lastIndexOf(10)+1);
  assert.deepEqual(ix.messages[0][1],{author:'Author',kind:'primary',turnId:'turn',phase:'commentary'});
  f.append(eol);const completed=await f.read();assert.deepEqual(ids(completed),['native-first','native-second','native-unfinished']);
  assert.equal(completed.offset,f.bytes.length);f.closed();
});

test('empty body and repeated trailing empty lines retain complete byte offsets',async()=>{
  for(const body of ['', '\n', '\n\n', '\r\n\r\n']){
    const f=reader(Buffer.from(line(header())+'\n'+body)),ix=await f.read();
    assert.deepEqual(ids(ix),[]);assert.equal(ix.offset,f.bytes.length);assert.equal(ix.partial,false);f.closed();
  }
});

test('line limit stays UTF-16 characters, including multibyte Unicode and surrogate pairs',async()=>{
  const exact:any={...item('exact'),extra:''};exact.extra='é'.repeat(256000-line(exact).length);
  assert.equal(line(exact).length,256000);assert(Buffer.byteLength(line(exact))>256000);
  const over={...exact,payload:{...exact.payload,item:{...exact.payload.item,id:'over'}}};
  over.extra+='éé';assert(line(over).length>256000);
  const unicode={...item('unicode'),extra:'é\u0301 漢字 🙂 𝄞\r escaped\\n'};
  const f=reader(Buffer.from([header(),exact,over,unicode].map(line).join('\n')+'\n')),ix=await f.read();
  assert.deepEqual(ids(ix),['native-exact','native-unicode']);assert.equal(ix.partial,true);assert.equal(ix.offset,f.bytes.length);f.closed();
});

test('8 MiB tail boundary keeps last records and partial status without decoding a different byte slice',async()=>{
  const f=reader(Buffer.from(line(header())+'\n'+line({...item('outside'),extra:'x'.repeat(9*1024*1024)})+'\n'+line(item('tail'))+'\n'));
  const ix=await f.read();assert.deepEqual(ids(ix),['native-tail']);assert.equal(ix.partial,true);assert.equal(ix.offset,f.bytes.length);f.closed();
});

const timestamps: {name:string;meta:unknown;expected:string[]}[]=[
  {name:'valid birth',meta:'2026-10-20T12:00:00Z',expected:['at','after','invalid']},
  {name:'NaN birth',meta:'not-a-date',expected:['before','at','after','invalid']},
  {name:'array NaN birth',meta:[],expected:['before','at','after','invalid']},
  {name:'object NaN birth',meta:{},expected:['before','at','after','invalid']},
  {name:'throwing conversion birth',meta:{toString:0},expected:[]},
  ...[undefined,null,false,0,''].map(meta=>({name:'falsy birth '+String(meta),meta,expected:[]})),
];
for(const c of timestamps)test('child timestamp filtering preserves '+c.name,async()=>{
  const rows=[item('before','2026-10-20T11:59:00Z',true),item('at','2026-10-20T12:00:00Z',true),item('after','2026-10-20T12:01:00Z',true),item('invalid','not-a-date',true),item('throwing',{toString:0},true),item('empty','',true),item('zero',0,true)];
  const h=header('ignored',true);h.payload.timestamp=c.meta;
  const f=reader(Buffer.from([h,...rows].map(line).join('\n')+'\n')),ix=await f.read('child');
  assert.deepEqual(ids(ix),c.expected.map(id=>'native-'+id));assert.equal(ix.offset,f.bytes.length);assert.equal(ix.partial,false);f.closed();
});

test('timestamp conversion remains lazy and per-row exceptions do not escape the reader',async()=>{
  for(const rows of [[],[item('falsy','',true)],[item('bad',{toString:0},true),item('good','2026-10-20T13:00:00Z',true)]]){
    const f=reader(Buffer.from([header({toString:0},true),...rows].map(line).join('\n')+'\n'));
    const ix=await f.read('child');assert.deepEqual(ids(ix),[]);assert.equal(ix.partial,false);f.closed();
  }
});

test('invalid headers keep their errors and close their handles',async()=>{
  for(const [text,pattern]of [['no newline',/Incomplete session header/],['{bad}\n',/JSON|Unexpected|property/i],[line({type:'session_meta',payload:{id:'foreign'}})+'\n',/Session binding changed/]] as const){
    const f=reader(Buffer.from(text));await assert.rejects(f.read(),pattern);f.closed();
  }
});

test('bounded map order and replacement identity retain the same eviction semantics',async()=>{
  const text=[header(),...Array.from({length:4002},(_,i)=>item(String(i)))].map(line).join('\n')+'\n';
  const f=reader(Buffer.from(text)),ix=await f.read();
  assert.equal(ix.messages.length,4000);assert.equal(ids(ix)[0],'native-2');assert.equal(ids(ix).at(-1),'native-4001');assert.equal(ix.partial,true);
  f.replace(Buffer.from(line(header())+'\n'+line(item('replacement'))+'\n'));
  const fresh=await f.read();assert.deepEqual(ids(fresh),['native-replacement']);assert.equal(fresh.partial,false);f.closed();
});
