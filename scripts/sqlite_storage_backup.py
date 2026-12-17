"""Independent bounded verifier for SQLite content + exact native archive prefixes.

Only portable package members are opened. Original absolute paths are identity
keys; they are never a fallback source. Main snapshot remains authoritative.
"""
import hashlib,json,sqlite3,re,os,shutil
from pathlib import Path,PureWindowsPath
from collections import OrderedDict
from storage_backup import _require,_integer,_hex,_zstd_frames,_VerificationPaths
import struct,zlib

SOURCES=(('history_artifacts',('namespace','id'),'metadata_json'),('attachments',('id',),'data'),
 ('harness_native_sources',('id',),'data'),('events',('seq',),'body'),
 ('release_catalog',('release_id',),'metadata_json'),('release_catalog_files',('release_id','relative'),'content_ref_json'),
 ('history_native_archive_appends',('operation_id',),'ref_json'))
CHUNK=1048576
def encoded(value):return json.dumps(value,ensure_ascii=False,separators=(',',':')).encode('utf-8')
def digest(value):return hashlib.sha256(value).hexdigest()
def row_hash(column,key,raw):return digest(encoded({'column':column,'key':key,'value':raw}))
def exists(db,table):return db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",(table,)).fetchone() is not None

def node_file_identity(file):
    """Node/libuv uses the Win32 32-bit volume serial, Python 3.14 may use 64-bit st_dev."""
    with Path(file).open('rb') as stream:
        before=os.fstat(stream.fileno())
        if os.name!='nt':return {'dev':str(before.st_dev),'ino':str(before.st_ino)}
        import ctypes,msvcrt
        from ctypes import wintypes as w
        class Info(ctypes.Structure):
            _fields_=[('attrs',w.DWORD),('created',w.FILETIME),('access',w.FILETIME),('write',w.FILETIME),
                      ('volume',w.DWORD),('high',w.DWORD),('low',w.DWORD),('links',w.DWORD),('id_high',w.DWORD),('id_low',w.DWORD)]
        info=Info();call=ctypes.WinDLL('kernel32',use_last_error=True).GetFileInformationByHandle
        call.argtypes=[w.HANDLE,ctypes.POINTER(Info)];call.restype=w.BOOL
        if not call(msvcrt.get_osfhandle(stream.fileno()),ctypes.byref(info)):raise ctypes.WinError(ctypes.get_last_error())
        _require(not info.attrs&(0x10|0x400) and info.links==1,'restored archive is not one regular file')
        after=Path(file).stat();_require((before.st_dev,before.st_ino)==(after.st_dev,after.st_ino),'restored archive identity changed')
        return {'dev':str(info.volume),'ino':str((info.id_high<<32)|info.id_low)}
def retained_release_claim(value,at,allowed):
    return (allowed and at=='$["oldManifestClaim"]' and value.get('format')=='cohavero-independent-release' and
            isinstance(value.get('commit'),str) and re.fullmatch('[a-f0-9]{40}',value['commit']) is not None and
            isinstance(value.get('sha256'),str) and re.fullmatch('[a-f0-9]{64}',value['sha256']) is not None and
            not any(k in value for k in ('version','logicalBytes','logicalSha256','storeId','objectId','recipeId','contentId','archiveId','database','file','archiveOffset','archiveBytes')))

def walk(value,at='$',storage_slot=False,release_claim=False):
    if not isinstance(value,(dict,list)):return
    if isinstance(value,dict):
        format=value.get('format')
        if retained_release_claim(value,at,release_claim):
            pass # Original manifest provenance; recursion below is still mandatory.
        elif isinstance(format,str) and format.startswith('cohavero-'):
            _require(format in ('cohavero-blocks','cohavero-sqlite','cohavero-native-archive'),'unsupported retained storage format')
            if format in ('cohavero-sqlite','cohavero-native-archive'):yield at,value
        else:_require(not(storage_slot and value or 'storeId' in value and 'objectId' in value or 'logicalSha256' in value and any(k in value for k in ('contentId','recipeId','objectId','archiveId'))),'unclassified typed storage reference')
        storage=value.get('storage')
        if isinstance(storage,dict) and storage.get('format') in ('cohavero-sqlite','cohavero-native-archive'):
            size=value.get('sourceBytes',value.get('bytes',value.get('size')))
            if size is not None:_require(size==storage.get('logicalBytes'),'typed owner logical size')
            if value.get('sha256'):_require(value['sha256']==storage.get('logicalSha256'),'typed owner logical checksum')
    for key,child in (value.items() if isinstance(value,dict) else enumerate(value)):
        yield from walk(child,at+'['+json.dumps(str(key),ensure_ascii=False,separators=(',',':'))+']',key in ('storage','fullBodyStorage','contentStorage'),release_claim)
def roots(db):
    for table,keys,column in SOURCES:
        if not exists(db,table):continue
        filter=" WHERE EXISTS(SELECT 1 FROM json_tree(body) WHERE (key='format' AND type='text' AND atom GLOB 'cohavero-*') OR key IN ('storage','fullBodyStorage','contentStorage','storeId','contentId','recipeId','logicalSha256'))" if table=='events' else (" WHERE state<>'committed'" if table=='history_native_archive_appends' else '')
        for row in db.execute('SELECT '+','.join((*keys,column))+' FROM '+table+filter):
            raw=row[-1]
            if raw is None:continue
            key=[str(v) for v in row[:-1]]
            parsed=json.loads(raw)
            release_claim=table=='release_catalog' and isinstance(parsed,dict) and parsed.get('releaseFormat')=='observed-retained-snapshot' and parsed.get('releaseVerified') is False
            for at,ref in walk(parsed,release_claim=release_claim):
                if table=='release_catalog_files':
                    size,checksum=db.execute('SELECT bytes,sha256 FROM release_catalog_files WHERE release_id=? AND relative=?',key).fetchone()
                    _require(size==ref.get('logicalBytes') and checksum==ref.get('logicalSha256'),'cold release logical member identity')
                yield dict(table=table,key=key,keyColumns=list(keys),column=column,rowSha256=row_hash(column,key,raw),valueSha256=digest(raw.encode('utf-8')),jsonPath=at,ref=ref)
def root_key(row):return row['table'],tuple(row['key']),row['column'],row['jsonPath']
def select_path(value,at):
    _require(isinstance(at,str) and at.startswith('$'),'typed reference JSON path')
    offset=1
    while offset<len(at):
        _require(at[offset]=='[','typed path token');key,end=json.JSONDecoder().raw_decode(at,offset+1)
        _require(type(key) is str and end<len(at) and at[end]==']','typed path key')
        value=value[int(key)] if isinstance(value,list) else value[key];offset=end+1
    return value

class ContentReader:
    def __init__(self,file,store_id):
        # Package members are completed standalone snapshots, never live WAL DBs.
        self.db=sqlite3.connect(Path(file).as_uri()+'?mode=ro&immutable=1',uri=True)
        try:
            self.db.execute('PRAGMA query_only=ON');self.cache=OrderedDict();self.cache_bytes=0
            metadata=dict(self.db.execute('SELECT key,value FROM content_meta'))
            _require(metadata.get('format')=='1','content format');_require(metadata.get('storeId')==store_id,'content UUID')
        except BaseException:self.db.close();raise
    def close(self):self.db.close()
    def chunk(self,sha,size):
        old=self.cache.get(sha)
        if old is not None:_require(len(old)==size,'cached chunk length');self.cache.move_to_end(sha);return old
        row=self.db.execute('SELECT bytes,codec,stored_sha256,data FROM content_chunks WHERE sha256=?',(sha,)).fetchone()
        _require(row is not None and row[0]==size and _integer(size,1) and size<=CHUNK,'content chunk bounds')
        _,codec,stored_sha,data=row
        _require(isinstance(data,bytes) and 0<len(data)<=CHUNK and digest(data)==stored_sha,'stored content checksum')
        _require(codec in ('raw','zstd'),'content chunk codec')
        raw=data if codec=='raw' else _zstd_frames(data,size)
        _require(len(raw)==size and digest(raw)==sha,'decoded content checksum')
        while self.cache and self.cache_bytes+len(raw)>32*1024*1024:self.cache_bytes-=len(self.cache.popitem(last=False)[1])
        self.cache[sha]=raw;self.cache_bytes+=len(raw);return raw
    def verify(self,ref):
        _require(ref.get('version')==4 and ref.get('format')=='cohavero-sqlite' and _hex(ref.get('objectId')) and ref['objectId']==ref.get('logicalSha256'),'content typed identity')
        _require(_integer(ref.get('logicalBytes')) and ref['logicalBytes']<=1000000000,'content object bound')
        row=self.db.execute('SELECT bytes,sha256,recipe_sha256,parts FROM content_objects WHERE id=?',(ref['objectId'],)).fetchone()
        _require(row is not None and row[0]==ref['logicalBytes'] and row[1]==ref['logicalSha256'] and _integer(row[3]) and row[3]<=15259,'published content object')
        parts=[dict(zip(('ordinal','offset','bytes','sha256'),p)) for p in self.db.execute('SELECT ordinal,offset,bytes,sha256 FROM content_parts WHERE object_id=? ORDER BY ordinal',(ref['objectId'],))]
        _require(len(parts)==row[3] and digest(encoded(parts))==row[2],'content recipe checksum')
        end=0;sha=hashlib.sha256()
        for ordinal,p in enumerate(parts):
            _require(p['ordinal']==ordinal and p['offset']==end and _integer(p['bytes'],1) and p['bytes']<=CHUNK and _hex(p['sha256']),'content recipe bounds')
            raw=self.chunk(p['sha256'],p['bytes']);sha.update(raw);end+=len(raw)
        _require(end==ref['logicalBytes'] and sha.hexdigest()==ref['logicalSha256'],'whole content checksum')
        return end

def _cvo_archive_index(file,enc,logical_bytes,logical_sha256):
    size=file.stat().st_size
    _require(size==enc.get('storedBytes') and size>=64 and enc.get('codec') in ('gzip','zstd') and _hex(enc.get('indexSha256')) and _hex(enc.get('physicalSha256')),'compressed archive metadata')
    with file.open('rb') as stream:
        _require(hashlib.file_digest(stream,'sha256').hexdigest()==enc['physicalSha256'],'compressed archive physical checksum')
        stream.seek(0);_require(stream.read(8)==b'CVOB0001','compressed archive header')
        stream.seek(size-56);footer=stream.read(56);_require(footer[:8]==b'CVIX0001','compressed archive footer')
        offset,length=struct.unpack('<QQ',footer[8:24])
        _require(offset>=8 and 0<length<=16*1024*1024 and offset+length==size-56,'compressed archive index bounds')
        stream.seek(offset);raw_idx=stream.read(length)
        _require(digest(raw_idx)==footer[24:].hex()==enc['indexSha256'],'compressed archive index checksum')
        idx=json.loads(raw_idx)
        _require(idx.get('version')==1 and idx.get('format')=='cohavero-blocks' and idx.get('codec')==enc['codec'] and idx.get('logicalBytes')==logical_bytes and idx.get('logicalSha256')==logical_sha256,'compressed archive index shape')
        whole=hashlib.sha256();raw_pos=0;phys_pos=8
        for b in idx['blocks']:
            _require(b['rawOffset']==raw_pos and b['offset']==phys_pos and phys_pos+b['bytes']<=offset,'compressed archive block continuity')
            stream.seek(b['offset']);eb=stream.read(b['bytes']);_require(digest(eb)==b['sha256'],'compressed archive block hash')
            rb=zlib.decompress(eb,31,b['rawBytes']+1) if idx['codec']=='gzip' else _zstd_frames(eb,b['rawBytes'])
            _require(len(rb)==b['rawBytes'] and digest(rb)==b['rawSha256'],'compressed archive decoded block hash')
            whole.update(rb);raw_pos+=len(rb);phys_pos+=b['bytes']
        _require(raw_pos==logical_bytes and phys_pos==offset and whole.hexdigest()==logical_sha256,'compressed archive whole logical checksum')
        return idx

def _read_cvo_range(file,idx,start,size):
    blocks=idx['blocks'];lo=0;hi=len(blocks)
    while lo<hi:
        mid=(lo+hi)//2
        if blocks[mid]['rawOffset']+blocks[mid]['rawBytes']<=start:lo=mid+1
        else:hi=mid
    sha=hashlib.sha256();done=0
    with file.open('rb') as stream:
        for i in range(lo,len(blocks)):
            if done>=size:break
            b=blocks[i]
            if b['rawOffset']>=start+size:break
            stream.seek(b['offset']);eb=stream.read(b['bytes'])
            rb=zlib.decompress(eb,31,b['rawBytes']+1) if idx['codec']=='gzip' else _zstd_frames(eb,b['rawBytes'])
            s=max(start,b['rawOffset'])-b['rawOffset'];e=min(start+size,b['rawOffset']+b['rawBytes'])-b['rawOffset']
            sha.update(rb[s:e]);done+=(e-s)
    _require(done==size,'compressed archive range short read')
    return sha.hexdigest()

COLD_MAX_RAW=4*1024*1024
LOCATOR_PREFIX='@locator:'
def _canonical_json(value):return json.dumps(value,ensure_ascii=False,separators=(',',':'),sort_keys=True)
def _cold_refs_sha(refs):
    ordered=sorted(refs,key=lambda r:r[0]+'\0'+r[1])
    return digest(encoded([[r[0],r[1],r[2]] for r in ordered]))
def _extract_cold_refs(value):
    found={}
    def add(kind,key,payload):
        ident=kind+'\0'+key
        if ident not in found:found[ident]=(kind,key,_canonical_json(payload))
    def walk_obj(v):
        if isinstance(v,list):
            for item in v:walk_obj(item)
            return
        if not isinstance(v,dict):return
        fmt=v.get('format')
        if fmt=='cohavero-sqlite' and v.get('version')==4 and isinstance(v.get('storeId'),str) and isinstance(v.get('objectId'),str):
            add('v4',f"{v['storeId']}:{v['objectId']}",v)
        elif fmt=='cohavero-native-archive' and v.get('version')==5 and isinstance(v.get('archiveId'),str):
            add('v5',f"{v['archiveId']}:{v.get('archiveOffset',0)}:{v.get('logicalBytes',0)}:{v.get('logicalSha256','')}",v)
        elif isinstance(fmt,str) and fmt.startswith('cohavero-'):
            add('raw_file',f"{fmt}:{v.get('logicalSha256') or v.get('file') or ''}",v)
        for col in ('blocks_json','payload_json','body','metadata_json'):
            raw=v.get(col)
            if isinstance(raw,str) and len(raw)>2 and any(tok in raw for tok in ('cohavero-','artifact','Artifact','objectId','fullBody')):
                try:walk_obj(json.loads(raw))
                except Exception:pass
        for field in ('payloadArtifact','artifact','sourceArtifact','attachmentArtifact','rawPayloadRef'):
            ref=v.get(field)
            if isinstance(ref,dict) and isinstance(ref.get('namespace'),str) and isinstance(ref.get('id'),str) and ref['namespace'] and ref['id']:
                add('artifact',encoded([ref['namespace'],ref['id']]).decode('utf-8'),{'namespace':ref['namespace'],'id':ref['id']})
        fb=v.get('fullBody')
        if isinstance(fb,str) and re.fullmatch(r'/api/conversations/[0-9a-f-]{36}/event-body/[0-9a-f-]{36}',fb,re.I):
            add('event_body',fb,{'url':fb})
        for child in v.values():
            if isinstance(child,(dict,list)):walk_obj(child)
    walk_obj(value)
    return sorted(found.values(),key=lambda r:r[0]+'\0'+r[1])

def _resolve_cold_locator(token,cold_db,binding,registrations_by_id):
    if not isinstance(token,str) or not token.startswith(LOCATOR_PREFIX):return token
    rest=token[len(LOCATOR_PREFIX):]
    colon=rest.find(':');_require(colon>0,'malformed cold locator token')
    kind,tail=rest[:colon],rest[colon+1:]
    if kind=='v4_store':
        if binding and binding.get('store_id')==tail:return binding['database_path']
        row=cold_db.execute("SELECT physical_path FROM cold_locators WHERE locator_kind='v4_store' AND logical_id=?",(tail,)).fetchone()
        _require(row is not None,'unresolved cold v4_store locator');return row[0]
    if kind=='v5_archive':
        reg=registrations_by_id.get(tail)
        if reg:return reg['file']
        row=cold_db.execute("SELECT physical_path FROM cold_locators WHERE locator_kind='v5_archive' AND logical_id=?",(tail,)).fetchone()
        _require(row is not None,'unresolved cold v5_archive locator');return row[0]
    raise ValueError('Canonical storage: unsupported cold locator kind')

def _verify_cold_store(package,paths,closure,main,binding,registrations,readers,objects,archives,cvo_indexes,ranges):
    cold_binding=None
    if exists(main,'storage_cold_store'):
        previous=main.row_factory
        try:
            main.row_factory=sqlite3.Row
            row=main.execute('SELECT main_uuid,cold_uuid,database_path,generation,index_sha256,updated_at FROM storage_cold_store WHERE id=1').fetchone()
            cold_binding=dict(row) if row else None
        finally:main.row_factory=previous
    cs=closure.get('coldStore')
    if not cold_binding:
        _require(not cs and not closure.get('coldBinding'),'unexpected cold history closure')
        return {'coldHistory':'absent'}
    _require(closure.get('coldBinding')==cold_binding and isinstance(cs,dict),'missing or mismatched cold history binding')
    _require(cs.get('original')==cold_binding['database_path'] and cs.get('mainUuid')==cold_binding['main_uuid'] and cs.get('coldUuid')==cold_binding['cold_uuid'] and cs.get('generation')==cold_binding['generation'] and cs.get('indexSha256')==cold_binding['index_sha256'],'cold store closure metadata mismatch')
    cold_file=paths.inside(cs['relative']);_require(cold_file.is_file(),'missing cold history snapshot')
    import base64
    regs_by_id={r['archiveId']:r for r in registrations}
    cold_db=sqlite3.connect(cold_file.as_uri()+'?mode=ro&immutable=1',uri=True)
    cold_logical_bytes=0
    try:
        cold_db.execute('PRAGMA query_only=ON')
        _require(cold_db.execute('PRAGMA integrity_check').fetchall()==[('ok',)],'cold history integrity check failed')
        _require(not cold_db.execute('PRAGMA foreign_key_check').fetchall(),'cold history FK check failed')
        meta=dict(cold_db.execute('SELECT key,value FROM cold_meta'))
        _require(meta.get('format')=='1' and meta.get('kind')=='cohavero-cold-history' and meta.get('coldUuid')==cold_binding['cold_uuid'] and meta.get('mainUuid')==cold_binding['main_uuid'],'cold_meta UUID/main binding mismatch')
        gen=cold_binding['generation']
        blocks=list(cold_db.execute('SELECT block_id,kind,generation,codec,item_count,raw_bytes,raw_sha256,stored_sha256,refs_sha256,data FROM cold_blocks WHERE generation<=? ORDER BY block_id',(gen,)))
        idx_h=hashlib.sha256()
        for b in blocks:
            idx_h.update(b'B:');idx_h.update(encoded([b[0],b[1],b[2],b[3],b[4],b[5],b[6],b[7],b[8]]));idx_h.update(b'\n')
        for r in cold_db.execute('SELECT kind,key1,key2,key3,conv_ns,conv_id,aux_key,orig_rowid,generation,block_id,item_index,part_count,item_sha256 FROM cold_index WHERE generation<=? ORDER BY kind,key1,key2,key3',(gen,)):
            idx_h.update(b'I:');idx_h.update(encoded([r[0],r[1],r[2],r[3],r[4],r[5],r[6],r[7],r[8],r[9],r[10],r[11],r[12]]));idx_h.update(b'\n')
        _require(idx_h.hexdigest()==cold_binding['index_sha256'],'cold history index_sha256 mismatch')
        def _validate_cold_meta(m):
            _require(isinstance(m,list) and len(m)==7 and all(isinstance(m[i],str) for i in range(6)) and type(m[6]) is int,'cold item missing or malformed __coldMeta')
            return m
        def _assert_index_row(kind,cm,bgen,bid,item_idx,part_cnt,item_sha):
            row=cold_db.execute('SELECT conv_ns,conv_id,aux_key,orig_rowid,generation,block_id,item_index,part_count,item_sha256 FROM cold_index WHERE kind=? AND key1=? AND key2=? AND key3=? AND generation<=?',(kind,cm[0],cm[1],cm[2],gen)).fetchone()
            _require(row is not None and row==(cm[3],cm[4],cm[5],cm[6],bgen,bid,item_idx,part_cnt,item_sha),f'cold_index completeness/binding mismatch for {kind} {cm[0]}/{cm[1]}/{cm[2]}')
        multiparts={}
        all_cold_refs=[]
        total_verified_items=0
        for block_id,kind,bgen,codec,item_count,raw_bytes,raw_sha,stored_sha,refs_sha,data in blocks:
            _require(isinstance(data,bytes) and 1<=len(data)<=COLD_MAX_RAW and digest(data)==stored_sha,'cold block stored checksum')
            _require(_integer(raw_bytes,1) and raw_bytes<=COLD_MAX_RAW and codec in ('zstd','raw'),'cold block bounds')
            raw=data if codec=='raw' else _zstd_frames(data,raw_bytes)
            _require(len(raw)==raw_bytes and digest(raw)==raw_sha,'cold block decoded checksum')
            decoded=json.loads(raw.decode('utf-8'))
            _require(isinstance(decoded,list) and len(decoded)==item_count,'cold block item count')
            recorded=list(cold_db.execute('SELECT ref_kind,ref_key,ref_json FROM cold_references WHERE block_id=? ORDER BY ref_kind,ref_key',(block_id,)))
            _require(_cold_refs_sha(recorded)==refs_sha,'cold block refs_sha256 mismatch')
            if len(decoded)==1 and isinstance(decoded[0],dict) and '_multipart' in decoded[0]:
                mp=decoded[0]['_multipart']
                state=multiparts.setdefault(mp['itemKey'],{'kind':kind,'gen':bgen,'first':block_id,'total':mp['totalParts'],'sha':mp['itemSha256'],'meta':None,'parts':[None]*mp['totalParts']})
                pidx=mp['partIndex']
                _require(type(pidx) is int and 0<=pidx<state['total'] and state['parts'][pidx] is None,'duplicate or invalid cold multipart chunk')
                if pidx==0:
                    state['first']=block_id;state['gen']=bgen;state['meta']=_validate_cold_meta(mp.get('coldMeta'))
                state['parts'][pidx]=(block_id,bgen,base64.b64decode(mp['chunkBase64']))
                if pidx>0:_require(not recorded,'unexpected refs on non-first cold multipart chunk')
            else:
                extracted_map={}
                for i,entry in enumerate(decoded):
                    _require(isinstance(entry,dict),'cold item envelope must be object')
                    cm=_validate_cold_meta(entry.get('__coldMeta'))
                    payload=entry.get('payload')
                    _require(isinstance(payload,dict),'cold item payload missing')
                    item_sha=digest(_canonical_json(payload).encode('utf-8'))
                    _assert_index_row(kind,cm,bgen,block_id,i,1,item_sha)
                    for r in _extract_cold_refs(payload):extracted_map[r[0]+'\0'+r[1]]=r
                    total_verified_items+=1
                extracted=sorted(extracted_map.values(),key=lambda r:r[0]+'\0'+r[1])
                _require(recorded==extracted,'cold_references completeness mismatch for block '+str(block_id))
            all_cold_refs.extend(recorded)
        for item_key,state in multiparts.items():
            _require(state['meta'] is not None and all(p is not None for p in state['parts']),'incomplete cold multipart item')
            for pidx,(pbid,pbgen,_) in enumerate(state['parts']):
                _require(pbid==state['first']+pidx and pbgen==state['gen'],'non-contiguous cold multipart block sequence')
            full=b''.join(p[2] for p in state['parts']);_require(digest(full)==state['sha'],'corrupt cold multipart item')
            _assert_index_row(state['kind'],state['meta'],state['gen'],state['first'],0,state['total'],state['sha'])
            extracted=_extract_cold_refs(json.loads(full.decode('utf-8')))
            recorded=list(cold_db.execute('SELECT ref_kind,ref_key,ref_json FROM cold_references WHERE block_id=? ORDER BY ref_kind,ref_key',(state['first'],)))
            _require(recorded==extracted,'cold_references completeness mismatch for multipart item')
            total_verified_items+=1
        index_count=cold_db.execute('SELECT count(*) FROM cold_index WHERE generation<=?',(gen,)).fetchone()[0]
        _require(index_count==total_verified_items,f'cold_index row count mismatch: expected {total_verified_items}, got {index_count}')
        # Independently verify every v4 and v5 reference reachable from cold_references!
        for ref_kind,ref_key,ref_json in all_cold_refs:
            ref=json.loads(ref_json)
            if ref_kind=='v4':
                db_path=_resolve_cold_locator(ref.get('database'),cold_db,binding,regs_by_id)
                resolved={**ref,'database':db_path}
                key=(resolved['database'],resolved['storeId']);_require(key in readers,'unmapped cold content store')
                identity=(resolved['storeId'],resolved['objectId'])
                if identity not in objects:
                    size=readers[key].verify(resolved);cold_logical_bytes+=size;objects[identity]=size
                else:_require(resolved['logicalBytes']==objects[identity] and resolved['logicalSha256']==resolved['objectId'],'reused cold content identity differs')
            elif ref_kind=='v5':
                arc_path=_resolve_cold_locator(ref.get('file'),cold_db,binding,regs_by_id)
                resolved={**ref,'file':arc_path}
                key=(resolved['file'],resolved['archiveId']);_require(key in archives,'unmapped cold archive')
                row=archives[key];offset=resolved.get('archiveOffset');size=resolved.get('logicalBytes');bound=resolved.get('archiveBytes')
                _require(_integer(offset) and _integer(size) and _integer(bound) and offset+size<=bound<=row['bytes'] and _hex(resolved.get('logicalSha256')),'cold archive range bound')
                if resolved.get('sealed'):_require(bound==row['bytes'] and resolved.get('archiveSha256')==row['sha256'],'cold sealed archive identity')
                identity=(*key,offset,size,resolved['logicalSha256'])
                if identity in ranges:continue
                ranges.add(identity)
                if offset==0 and size==row['bytes']:_require(resolved['logicalSha256']==row['sha256'],'cold whole archive checksum');continue
                if key in cvo_indexes:_require(_read_cvo_range(paths.inside(row['relative']),cvo_indexes[key],offset,size)==resolved['logicalSha256'],'cold archive cvo range checksum');continue
                sha=hashlib.sha256();remaining=size
                with paths.inside(row['relative']).open('rb') as stream:
                    stream.seek(offset)
                    while remaining:
                        chunk=stream.read(min(1048576,remaining));_require(chunk,'cold archive range short read');sha.update(chunk);remaining-=len(chunk)
                _require(sha.hexdigest()==resolved['logicalSha256'],'cold archive range checksum')
        return {'coldHistory':'verified','coldBlocks':len(blocks),'coldReferences':len(all_cold_refs),'coldLogicalBytes':cold_logical_bytes}
    finally:cold_db.close()

def verify_sqlite_storage(package,closure,main):
    expected=list(roots(main))
    binding=None
    if exists(main,'storage_content_store'):
        previous=main.row_factory
        try:
            main.row_factory=sqlite3.Row
            row=main.execute('SELECT * FROM storage_content_store WHERE id=1').fetchone();binding=dict(row) if row else None
        finally:main.row_factory=previous
    has_cold=exists(main,'storage_cold_store') and main.execute('SELECT 1 FROM storage_cold_store WHERE id=1').fetchone() is not None
    if not closure:
        _require(not expected and not(binding and binding['store_id']) and not has_cold and not(exists(main,'history_native_archives') and main.execute('SELECT 1 FROM history_native_archives').fetchone()),'missing SQLite/archive closure')
        return {'sqliteStorage':'absent'}
    _require(closure.get('version')==1,'SQLite closure version')
    _require(closure.get('binding')==binding,'main content binding differs')
    references=closure.get('references',[])
    _require(digest(encoded(references))==closure.get('rootSetSha256'),'typed root set checksum')
    observed={root_key(r):r for r in references};required={root_key(r):r for r in expected}
    _require(len(observed)==len(references) and observed==required,'typed main reference closure differs')
    stores={};archives={};readers={};objects={};ranges=set();logical_bytes=0
    with _VerificationPaths(package) as paths:
        try:
            for row in closure.get('stores',[]):
                key=(row['original'],row['storeId']);_require(key not in stores,'duplicate content snapshot')
                _require(binding and binding['database_path']==row['original'] and binding['store_id']==row['storeId'],'snapshot not bound by main')
                file=paths.inside(row['relative']);_require(file.is_file(),'missing content snapshot')
                readers[key]=ContentReader(file,row['storeId']);stores[key]=row
            _require(len(stores)==(1 if binding and binding['store_id'] else 0),'bound content snapshot missing')
            cvo_indexes={}
            for row in closure.get('archives',[]):
                key=(row['original'],row['archiveId']);_require(key not in archives,'duplicate native archive')
                file=paths.inside(row['relative']);_require(file.is_file() and _integer(row.get('bytes')) and _hex(row.get('sha256')),'archive snapshot bound')
                if row.get('encoded') is not None:
                    _require(row.get('sealed') is True and row['relative'].endswith('.cvo'),'compressed archive must be sealed .cvo')
                    cvo_indexes[key]=_cvo_archive_index(file,row['encoded'],row['bytes'],row['sha256'])
                else:
                    _require(file.stat().st_size==row['bytes'],'archive snapshot size bound')
                    with file.open('rb') as stream:_require(hashlib.file_digest(stream,'sha256').hexdigest()==row['sha256'],'archive snapshot checksum')
                archives[key]=row
            for item in references:
                ref=item['ref']
                _require(type(ref.get('version')) is int,'typed storage version')
                if ref.get('version')==4:
                    _require(ref.get('format')=='cohavero-sqlite' and isinstance(ref.get('database'),str) and PureWindowsPath(ref['database']).is_absolute() and isinstance(ref.get('storeId'),str) and re.fullmatch('[a-f0-9-]{36}',ref['storeId']) is not None,'content descriptor shape')
                    key=(ref['database'],ref['storeId']);_require(key in readers,'unmapped content store')
                    identity=(ref['storeId'],ref['objectId'])
                    if identity not in objects:
                        size=readers[key].verify(ref);logical_bytes+=size;objects[identity]=size
                    else:_require(ref['logicalBytes']==objects[identity] and ref['logicalSha256']==ref['objectId'],'reused content identity differs')
                else:
                    _require(ref.get('version')==5 and ref.get('format')=='cohavero-native-archive','archive descriptor version')
                    key=(ref['file'],ref['archiveId']);_require(key in archives,'unmapped archive')
                    row=archives[key];offset=ref.get('archiveOffset');size=ref.get('logicalBytes');bound=ref.get('archiveBytes')
                    _require(isinstance(ref.get('file'),str) and PureWindowsPath(ref['file']).is_absolute() and isinstance(ref.get('archiveId'),str) and re.fullmatch('[a-zA-Z0-9_-]{1,128}',ref['archiveId']) is not None and type(ref.get('sealed')) is bool,'archive descriptor shape')
                    _require(_integer(offset) and _integer(size) and _integer(bound) and offset+size<=bound<=row['bytes'] and _hex(ref.get('logicalSha256')) and ('archiveSha256' not in ref or _hex(ref['archiveSha256'])),'archive range bound')
                    if ref.get('sealed'):_require(bound==row['bytes'] and ref.get('archiveSha256')==row['sha256'],'sealed archive identity')
                    identity=(*key,offset,size,ref['logicalSha256'])
                    if identity in ranges:continue
                    ranges.add(identity)
                    if offset==0 and size==row['bytes']:
                        _require(ref['logicalSha256']==row['sha256'],'whole archive reference checksum');continue
                    # Each retained range stays independently exact; no original file fallback.
                    if key in cvo_indexes:
                        _require(_read_cvo_range(paths.inside(row['relative']),cvo_indexes[key],offset,size)==ref['logicalSha256'],'archive range checksum')
                        continue
                    sha=hashlib.sha256();remaining=size
                    with paths.inside(row['relative']).open('rb') as stream:
                        stream.seek(offset)
                        while remaining:
                            data=stream.read(min(1048576,remaining));_require(data,'archive range short read');sha.update(data);remaining-=len(data)
                    _require(sha.hexdigest()==ref['logicalSha256'],'archive range checksum')
            registrations=closure.get('registrations',[])
            if exists(main,'history_native_archives'):
                rows=list(main.execute('SELECT archive_id,source_id,generation,engine,profile,session_id,file,confirmed_bytes,sealed,sha256,revision,file_identity_json FROM history_native_archives ORDER BY archive_id'))
                _require(len(rows)==len(registrations),'archive registration closure')
                for values,entry in zip(rows,registrations):
                    value=dict(zip(('archiveId','sourceId','generation','engine','profile','sessionId','file','confirmedBytes','sealed','sha256','revision','fileIdentity'),values));value['sealed']=bool(value['sealed']);value['fileIdentity']=json.loads(value['fileIdentity'])
                    _require(value==entry,'archive registry snapshot differs')
                    archived=archives.get((entry['file'],entry['archiveId']));_require(archived is not None and archived['bytes']>=entry['confirmedBytes'],'missing committed archive prefix')
                    if entry['sealed']:_require(archived['bytes']==entry['confirmedBytes'] and archived['sha256']==entry['sha256'],'sealed registry checksum')
            else:_require(not registrations,'unexpected archive registry')
            operations=[]
            if exists(main,'history_native_archive_appends'):
                for row in main.execute("SELECT operation_id,archive_id,source_json,archive_revision,before_bytes,bytes,sha256,state,ref_json FROM history_native_archive_appends WHERE state<>'committed' ORDER BY archive_id,before_bytes"):
                    operation=dict(zip(('operationId','archiveId','source','archiveRevision','beforeBytes','bytes','sha256','state','ref'),row))
                    operation['source']=json.loads(operation['source']);operation['ref']=json.loads(operation['ref']) if operation['ref'] else None;operations.append(operation)
            _require({r['operationId']:r for r in operations}=={r['operationId']:r for r in closure.get('appendOperations',[])} and len(operations)==len(closure.get('appendOperations',[])),'pending operation snapshot differs')
            pending={r['operationId']:r for r in operations if r['state']!='committed'}
            captures={r['operationId']:r for r in closure.get('pendingCaptures',[])}
            _require(set(pending)==set(captures) and len(captures)==len(closure.get('pendingCaptures',[])),'pending extent closure')
            registry={r['archiveId']:r for r in registrations}
            for operation_id,pending_row in pending.items():
                registered=registry.get(pending_row['archiveId']);_require(registered is not None and not registered['sealed'],'pending archive registration')
                _require(pending_row['beforeBytes']==registered['confirmedBytes'] and pending_row['archiveRevision']==registered['revision'],'pending snapshot boundary')
                archive=archives[(registered['file'],registered['archiveId'])];capture=captures[operation_id]
                if capture['status']=='absent':
                    _require(pending_row['ref'] is None and archive['bytes']==pending_row['beforeBytes'],'absent pending extent differs');continue
                _require(capture['status']=='captured' and _integer(pending_row['bytes'],1) and _hex(pending_row['sha256']),'pending capture descriptor')
                _require(pending_row['beforeBytes']+pending_row['bytes']<=archive['bytes'],'pending extent missing')
                identity=(registered['file'],registered['archiveId'],pending_row['beforeBytes'],pending_row['bytes'],pending_row['sha256'])
                if identity in ranges:continue
                ranges.add(identity)
                if pending_row['beforeBytes']==0 and pending_row['bytes']==archive['bytes']:
                    _require(pending_row['sha256']==archive['sha256'],'pending whole extent checksum');continue
                sha=hashlib.sha256();remaining=pending_row['bytes']
                with paths.inside(archive['relative']).open('rb') as stream:
                    stream.seek(pending_row['beforeBytes'])
                    while remaining:
                        data=stream.read(min(1048576,remaining));_require(data,'pending extent short read');sha.update(data);remaining-=len(data)
                _require(sha.hexdigest()==pending_row['sha256'],'pending extent checksum')
            cold_proof=_verify_cold_store(package,paths,closure,main,binding,registrations,readers,objects,archives,cvo_indexes,ranges)
            logical_bytes+=cold_proof.get('coldLogicalBytes',0)
            paths.finish()
        finally:
            for reader in readers.values():reader.close()
    return {'sqliteStorage':'verified','contentStores':len(stores),'contentObjects':len(objects),'contentLogicalBytes':logical_bytes,'nativeWholeArchives':len(archives),'typedReferences':len(references),**cold_proof}

def restore_sqlite_storage(package,runtime,archive_root,main):
    """Called after independent verify(package). Only this private main copy changes.

    Exact rows are checked again before rebasing. No old path is opened and no
    original package DB, active profile, source cursor or ACK is changed.
    """
    closure=json.loads((package/'restore-map.json').read_text(encoding='utf-8')).get('sqliteStorage')
    if not closure:return {'attachments':set(),'protectedRefs':[]}
    expected={root_key(r):r for r in roots(main)}
    _require(expected=={root_key(r):r for r in closure['references']},'restore main reference drift')
    manifest={r['path']:r for r in json.loads((package/'manifest.json').read_text(encoding='utf-8'))['files']}
    stores={};archives={};copied={}
    def copy(relative,target):
        target=Path(target)
        if relative in copied:_require(copied[relative]==target,'restore member has conflicting destination');return
        _require(not target.exists(),'restore destination already exists')
        with _VerificationPaths(package) as paths:
            source=paths.inside(relative);proof=manifest.get(relative);_require(proof is not None,'unbound restore physical member')
            target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(source,target)
            _require(target.stat().st_size==proof['bytes'],'restored member size')
            with target.open('rb') as stream:_require(hashlib.file_digest(stream,'sha256').hexdigest()==proof['sha256'],'restored member checksum')
            paths.finish()
        copied[relative]=target
    for row in closure['stores']:
        target=runtime/'content.sqlite';copy(row['relative'],target);stores[(row['original'],row['storeId'])]=str(target)
    for row in closure['archives']:
        target=archive_root/Path(row['relative']).name;copy(row['relative'],target);archives[(row['original'],row['archiveId'])]=str(target)
    groups={};protected=[];attachments=set()
    for row in closure['references']:groups.setdefault((row['table'],tuple(row['key']),row['column']),[]).append(row)
    allowed={(table,tuple(keys),column) for table,keys,column in SOURCES}
    for (table,key,column),members in groups.items():
        keys=members[0]['keyColumns'];_require((table,tuple(keys),column) in allowed,'restore reference table')
        where=' AND '.join(k+'=?' for k in keys)
        row=main.execute('SELECT '+column+' FROM '+table+' WHERE '+where,key).fetchone()
        _require(row is not None and row_hash(column,list(key),row[0])==members[0]['rowSha256'],'restore row identity changed')
        value=json.loads(row[0])
        for member in members:
            ref=select_path(value,member['jsonPath']);_require(ref==member['ref'],'restore typed reference changed')
            if ref['version']==4:ref['database']=stores[(ref['database'],ref['storeId'])]
            else:ref['file']=archives[(ref['file'],ref['archiveId'])]
            protected.append(dict(ref))
        after=encoded(value).decode('utf-8')
        changed=main.execute('UPDATE '+table+' SET '+column+'=? WHERE '+where+' AND '+column+'=?',(after,*key,row[0])).rowcount
        _require(changed==1,'restore typed row CAS')
        if table=='attachments':attachments.add(key[0])
    for row in closure.get('registrations',[]):
        target=archives[(row['file'],row['archiveId'])]
        identity=encoded(node_file_identity(target)).decode('utf-8')
        changed=main.execute('UPDATE history_native_archives SET file=?,file_identity_json=? WHERE archive_id=? AND file=? AND confirmed_bytes=? AND revision=?',
            (target,identity,row['archiveId'],row['file'],row['confirmedBytes'],row['revision'])).rowcount
        _require(changed==1,'restore native registry CAS')
    binding=closure.get('binding')
    if binding:
        changed=main.execute('UPDATE storage_content_store SET database_path=? WHERE id=1 AND main_uuid=? AND database_path=? AND store_id IS ?',
            (str(runtime/'content.sqlite'),binding['main_uuid'],binding['database_path'],binding['store_id'])).rowcount
        _require(changed==1,'restore main/content binding CAS')
    cold_store=closure.get('coldStore')
    cold_binding=closure.get('coldBinding')
    if cold_store and cold_binding:
        cold_target=runtime/'cold-history.sqlite'
        copy(cold_store['relative'],cold_target)
        # Rebase ONLY mutable cold_locators (immutable cold_blocks remain untouched byte-for-byte!)
        cold_db=sqlite3.connect(cold_target)
        try:
            for loc_kind,logical_id,old_path in list(cold_db.execute('SELECT locator_kind,logical_id,physical_path FROM cold_locators')):
                if loc_kind=='v4_store':
                    new_path=stores.get((old_path,logical_id)) or str(runtime/'content.sqlite')
                elif loc_kind=='v5_archive':
                    new_path=archives.get((old_path,logical_id))
                    if new_path is None:
                        matches=[v for (orig,aid),v in archives.items() if aid==logical_id]
                        _require(len(matches)==1,'restore cold v5 locator ambiguous or missing')
                        new_path=matches[0]
                else:continue
                cold_db.execute('UPDATE cold_locators SET physical_path=? WHERE locator_kind=? AND logical_id=?',(new_path,loc_kind,logical_id))
            # Audit R4 P0-1: Rebind cold_meta physical main owner (path + inode) to this restored main DB!
            main_file=next((r[2] for r in main.execute('PRAGMA database_list') if r[1]=='main' and r[2]),str(runtime/'workspace.sqlite'))
            main_real=os.path.realpath(main_file)
            main_owner_path=main_real.lower() if os.name=='nt' else main_real
            main_owner_ino=str(os.lstat(main_real).st_ino)
            cold_db.execute("INSERT OR REPLACE INTO cold_meta(key,value) VALUES('ownerMainPath',?)",(main_owner_path,))
            cold_db.execute("INSERT OR REPLACE INTO cold_meta(key,value) VALUES('ownerMainIno',?)",(main_owner_ino,))
            cold_db.commit()
        finally:cold_db.close()
        changed=main.execute('UPDATE storage_cold_store SET database_path=? WHERE id=1 AND main_uuid=? AND cold_uuid=? AND generation=? AND index_sha256=?',
            (str(cold_target),cold_binding['main_uuid'],cold_binding['cold_uuid'],cold_binding['generation'],cold_binding['index_sha256'])).rowcount
        _require(changed==1,'restore main/cold binding CAS')
    return {'attachments':attachments,'protectedRefs':protected}
