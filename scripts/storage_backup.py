"""Canonical retained-object closure and independent bounded CVO verification.

No service or source mutation. Restore only rebases current retained locators;
sourcePath, offsets, hashes, URLs and historical provenance stay unchanged.
"""
import hashlib,json,struct,zlib,sqlite3,shutil,re,os,stat
from pathlib import Path, PureWindowsPath
from contextlib import closing,nullcontext

def _hash(data):return hashlib.sha256(data).hexdigest()
def _typed_storage(value):return isinstance(value,dict) and (value.get('version'),value.get('format')) in ((4,'cohavero-sqlite'),(5,'cohavero-native-archive'))
def _integer(value,minimum=0):return type(value) is int and minimum<=value<=2**53-1
def _hex(value):return isinstance(value,str) and len(value)==64 and all(c in '0123456789abcdef' for c in value)
def _require(value,message):
    if not value:raise ValueError('Canonical storage: '+message)

class _VerificationPaths:
    """One verification operation: reuse spelling, never stale path identity."""
    def __init__(self,root):
        self.root=Path(os.path.abspath(root));self.pins={};self.components={};self.relevant=set()
        self.checked(self.root)
    def __enter__(self):return self
    def __exit__(self,kind,error,tb):return False
    @staticmethod
    def stamp(path):
        try:value=path.lstat()
        except FileNotFoundError:return None
        attributes=getattr(value,'st_file_attributes',0)
        _require(not stat.S_ISLNK(value.st_mode) and not attributes&0x400,'linked verification path')
        identity=(value.st_dev,value.st_ino,stat.S_IFMT(value.st_mode),attributes)
        return identity if stat.S_ISDIR(value.st_mode) else identity+(value.st_size,value.st_mtime_ns,value.st_ctime_ns)
    def checked(self,path,within=None,allow_missing=False):
        target=self.lexical(path,within)
        key=str(target).lower()
        components=self.components.get(key)
        if components is None:
            components=tuple(reversed((target,*target.parents)));self.components[key]=components
        for component in components:
            stamp=self.stamp(component);part=str(component).lower()
            if part in self.pins:_require(self.pins[part][1]==stamp,'verification path identity changed')
            else:self.pins[part]=(component,stamp)
            self.relevant.add(part)
            _require(stamp is not None or allow_missing,'missing verification path')
        return target
    def lexical(self,path,within=None):
        target=Path(os.path.abspath(path));boundary=self.root if within is None else within
        _require(target.is_relative_to(self.root) and target.is_relative_to(boundary),'verification path escape')
        return target
    def begin_root(self):self.relevant.clear()
    def mark(self,path):
        for part in self.components[str(path).lower()]:self.relevant.add(str(part).lower())
    def checkpoint(self):
        for key in self.relevant:
            path,stamp=self.pins[key];_require(self.stamp(path)==stamp,'verification path identity changed')
    def inside(self,relative):
        _require(isinstance(relative,str) and not PureWindowsPath(relative).is_absolute(),'unsafe relative path')
        target=self.root.joinpath(*PureWindowsPath(relative).parts)
        _require(Path(os.path.abspath(target))!=self.root,'path escape')
        return self.checked(target,allow_missing=True)
    def finish(self):
        for path,stamp in self.pins.values():_require(self.stamp(path)==stamp,'verification path identity changed')

def _zstd_frames(encoded,expected_bytes):
    """Match the Node reader's complete concatenated frames, with a total cap."""
    from compression import zstd
    remaining=encoded;chunks=[];size=0
    while remaining:
        decoder=zstd.ZstdDecompressor(options={zstd.DecompressionParameter.window_log_max:26})
        raw=decoder.decompress(remaining,max_length=expected_bytes-size+1)
        while True:
            chunks.append(raw);size+=len(raw)
            _require(size<=expected_bytes,'zstd output limit')
            if decoder.eof:break
            _require(not decoder.needs_input,'zstd frame truncated')
            raw=decoder.decompress(b'',max_length=expected_bytes-size+1)
            _require(raw or decoder.eof or decoder.needs_input,'zstd decoder made no progress')
        tail=decoder.unused_data
        _require(len(tail)<len(remaining),'zstd frame made no progress')
        remaining=tail
    return b''.join(chunks)

def _decoded_blocks(file,storage):
    _require(type(storage.get('version')) is int and storage['version']==1 and storage.get('format')=='cohavero-blocks','descriptor version')
    size=file.stat().st_size
    _require(size==storage['storedBytes'] and size>=64,'physical size')
    with file.open('rb') as stream:
        _require(stream.read(8)==b'CVOB0001','header')
        stream.seek(size-56);footer=stream.read(56)
        _require(footer[:8]==b'CVIX0001','footer')
        offset,length=struct.unpack('<QQ',footer[8:24])
        _require(offset>=8 and 0<length<=16*1024*1024 and offset+length==size-56,'index bounds')
        stream.seek(offset);encoded_index=stream.read(length)
        _require(_hash(encoded_index)==footer[24:].hex()==storage['indexSha256'],'index hash')
        index=json.loads(encoded_index)
        _require(type(index.get('version')) is int and index['version']==1 and index.get('format')=='cohavero-blocks' and index.get('codec') in ['gzip','zstd'] and index.get('mode') in ['whole','chunked'],'index shape')
        _require(all(index.get(k)==storage.get(k) for k in ['codec','logicalBytes','logicalSha256']),'logical descriptor')
        blocks=index.get('blocks');block_limit=64*1024*1024 if index['mode']=='whole' else 4*1024*1024
        _require(_integer(index.get('logicalBytes')) and _hex(index.get('logicalSha256')) and _integer(index.get('blockBytes'),1) and index['blockBytes']<=block_limit and isinstance(blocks,list) and len(blocks)<=65536 and (index['mode']!='whole' or len(blocks)<=1),'block limits')
        raw_position=0;physical_position=8;whole=hashlib.sha256()
        for block in blocks:
            _require(all(_integer(block.get(k)) for k in ['rawOffset','rawBytes','offset','bytes']) and 0<block['rawBytes']<=index['blockBytes'] and 0<block['bytes']<=block['rawBytes']+65536 and _hex(block.get('sha256')) and _hex(block.get('rawSha256')),'block shape')
            _require(block['rawOffset']==raw_position and block['offset']==physical_position and physical_position+block['bytes']<=offset,'block continuity')
            stream.seek(block['offset']);encoded=stream.read(block['bytes'])
            _require(_hash(encoded)==block['sha256'],'encoded block hash')
            if index['codec']=='gzip':
                decoder=zlib.decompressobj(31);raw=decoder.decompress(encoded,block['rawBytes']+1)
                _require(decoder.eof and not decoder.unused_data and not decoder.unconsumed_tail,'gzip frame')
            else:
                raw=_zstd_frames(encoded,block['rawBytes'])
            _require(len(raw)==block['rawBytes'] and _hash(raw)==block['rawSha256'],'logical block hash')
            whole.update(raw);raw_position+=len(raw);physical_position+=block['bytes']
            yield raw
        _require(physical_position==offset and raw_position==index['logicalBytes'] and whole.hexdigest()==index['logicalSha256'],'logical whole hash')

def verify_encoded(file,storage,path_proofs=None):
    # All logical hashes remain complete; namespace checks precede root success.
    own=path_proofs is None
    if own:path_proofs=_VerificationPaths(file.parent)
    with path_proofs if own else nullcontext(path_proofs):
        path_proofs.begin_root();file=path_proofs.checked(file)
        whole=hashlib.sha256();length=0
        for raw in _decoded_blocks(file,storage):whole.update(raw);length+=len(raw)
        _require(length==storage.get('logicalBytes') and whole.hexdigest()==storage.get('logicalSha256'),'logical whole hash')
        path_proofs.checkpoint()
        if own:path_proofs.finish()
        return {'bytes':length,'sha256':whole.hexdigest()}

def verify_canonical(root):
    with _VerificationPaths(root) as paths:return _verify_canonical(root,paths)

def _verify_canonical(root,paths):
    restore=json.loads((root/'restore-map.json').read_text(encoding='utf-8'))
    closure=restore.get('canonicalStorage')
    if closure is None:
        from sqlite_storage_backup import verify_sqlite_storage
        with closing(sqlite3.connect((root/'workspace.sqlite').as_uri()+'?mode=ro',uri=True)) as db:typed=verify_sqlite_storage(root,restore.get('sqliteStorage'),db)
        return {'canonicalStorage':'legacy_unrecorded',**typed}
    _require(closure.get('version')==1,'closure version')
    files={item['original']:item for item in closure['files']}
    _require(len(files)==len(closure['files']),'duplicate file identity')
    norm=lambda value:str(PureWindowsPath(value)).lower()
    physical_files={norm(item['original']):item for item in closure['files']}
    _require(len(physical_files)==len(files),'duplicate normalized file identity')
    encoded=0;logical={}
    for item in files.values():
        file=paths.inside(item['relative'])
        _require(file.is_file() and file.stat().st_size==item['bytes'],'missing physical object')
        with file.open('rb') as stream:
            digest=hashlib.file_digest(stream,'sha256').hexdigest();_require(digest==item['sha256'],'physical object hash')
    for item in files.values():
        file=paths.inside(item['relative'])
        logical[str(PureWindowsPath(item['original'])).lower()]=verify_encoded(file,item['storage'],paths) if item.get('storage') else {'bytes':item['bytes'],'sha256':item['sha256']}
        if item.get('storage'):encoded+=1
    expected=set();actual=set()
    for item in closure['locators']:
        target=paths.inside(item['relative'])
        actual.add((item['ref']['namespace'],item['ref']['id'],item['field'],item['original']))
        if item.get('directory'):_require(target.is_dir(),'missing original directory')
        elif item['field'].endswith('storage.file'):_require(item['original'] in files,'missing encoded member')
        elif item['original'] not in files:
            _require(any(f.get('storage') and str(f['original'])==str(item['original'])+'.cvo' for f in files.values()),'missing logical object')
    cfg=json.loads((root/'config.json').read_text(encoding='utf-8'))
    data_root=PureWindowsPath(cfg.get('databasePath') or str(PureWindowsPath(cfg['runtime'])/'workspace.sqlite')).parent
    with closing(sqlite3.connect('file:'+str(root/'workspace.sqlite').replace('\\','/')+'?mode=ro',uri=True)) as db:
        from sqlite_storage_backup import verify_sqlite_storage
        typed=verify_sqlite_storage(root,restore.get('sqliteStorage'),db)
        # Older backups predate encoded operational attachments. A descriptor
        # can never be accepted through that legacy absence of closure metadata.
        attachment_serialized={ident:data for ident,data in db.execute('SELECT id,data FROM attachments')} if db.execute("SELECT 1 FROM sqlite_master WHERE name='attachments'").fetchone() else {}
        attachment_rows={ident:json.loads(data) for ident,data in attachment_serialized.items() if not _typed_storage(json.loads(data).get('storage'))}
        attachments=closure.get('attachments')
        if attachments is None:
            _require(not any(a.get('storage') for a in attachment_rows.values()),'encoded attachment closure missing')
        else:
            _require(isinstance(attachments,list) and len(attachments)==len(attachment_rows),'attachment closure count')
            seen=set()
            for item in attachments:
                ident=item['id'];_require(ident not in seen and ident in attachment_rows,'attachment closure identity');seen.add(ident)
                a=attachment_rows[ident];_require(a.get('id')==ident and norm(item['original'])==norm(a['path']),'attachment row binding')
                if 'rowSha256' in item:_require(_hex(item['rowSha256']) and _hash(attachment_serialized[ident].encode('utf-8'))==item['rowSha256'],'attachment full row binding')
                _require(item.get('storage')==a.get('storage'),'attachment descriptor binding')
                expected_relative=PureWindowsPath('attachments')/ident/a['name']
                _require(norm(item['locatorRelative'])==norm(expected_relative),'attachment logical path binding')
                physical=a.get('storage',{}).get('file',a['path']);member=physical_files.get(norm(physical))
                _require(member is not None and norm(member['relative'])==norm(item['relative']),'attachment physical binding')
                _require(member.get('storage')==a.get('storage'),'attachment member descriptor')
                proof=logical.get(norm(physical))
                _require(proof=={'bytes':a['size'],'sha256':a['sha256']} and proof=={'bytes':item['logicalBytes'],'sha256':item['logicalSha256']},'attachment logical proof')
        event_rows=closure.get('eventBodies');_require(isinstance(event_rows,list),'event body closure missing')
        main_events={}
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='history_artifacts'").fetchone():
            for value, in db.execute("SELECT metadata_json FROM history_artifacts WHERE kind='event_body'"):
                meta=json.loads(value)
                if meta.get('storage') is not None:
                    if meta['path'] in main_events:_require(main_events[meta['path']]==meta['storage'],'ambiguous main event mapping')
                    main_events[meta['path']]=meta['storage']
        expected_events={(seq,conversation,url) for seq,conversation,url,storage in db.execute("SELECT seq,conversation_id,json_extract(body,'$.fullBody'),json_extract(body,'$.fullBodyStorage') FROM events WHERE json_type(body,'$.fullBody')='text'") if not _typed_storage(main_events.get(url,json.loads(storage) if storage else None))}
        observed_events=set()
        for event in event_rows:
            observed_events.add((event['seq'],event['conversationId'],event['url']))
            match=re.fullmatch(r'/api/conversations/([0-9a-f-]{36})/event-body/([0-9a-f-]{36})',event['url'],re.I)
            _require(match is not None and match[1]==event['conversationId'],'event conversation identity')
            expected_original=data_root/'event-bodies'/match[1]/(match[2]+'.json')
            _require(norm(event['original'])==norm(expected_original),'event URL storage binding')
            physical=event.get('storage',{}).get('file',event['original']);proof=logical.get(str(PureWindowsPath(physical)).lower())
            expected_physical=str(expected_original)+('.cvo' if event.get('storage') else '')
            member=physical_files.get(norm(physical))
            expected_relative=PureWindowsPath('runtime-state')/'event-bodies'/match[1]/(match[2]+'.json'+('.cvo' if event.get('storage') else ''))
            _require(norm(physical)==norm(expected_physical) and member is not None and norm(member['relative'])==norm(event['relative'])==norm(expected_relative),'event physical binding')
            _require(member.get('storage')==event.get('storage'),'event descriptor binding')
            _require(proof=={'bytes':event['logicalBytes'],'sha256':event['logicalSha256']},'event logical proof')
            _require(paths.inside(event['relative']).is_file(),'event physical member')
        _require(observed_events==expected_events and len(observed_events)==len(event_rows),'event reference closure mismatch')
        present=bool(db.execute("SELECT 1 FROM sqlite_master WHERE name='history_artifacts'").fetchone())
        _require(present==closure['present'],'canonical presence')
        if present:
            for ns,ident,kind,value in db.execute('SELECT namespace,id,kind,metadata_json FROM history_artifacts'):
                m=json.loads(value);field=None;source=None
                for slot in ['nativeSnapshot','nativeAppend','legacyAttachment']:
                    if slot in m:source=m[slot];field=slot+('.path' if slot=='legacyAttachment' else '.file');break
                if source is None and kind=='source_snapshot' and m.get('file'):source=m;field='file'
                if source is not None and not _typed_storage(source.get('storage')):
                    original=source['path' if field.endswith('.path') else 'file'];expected.add((ns,ident,field,original))
                    if source.get('storage'):expected.add((ns,ident,field.rsplit('.',1)[0]+'.storage.file' if '.' in field else 'storage.file',source['storage']['file']))
                    physical=source.get('storage',{}).get('file',original);proof=logical.get(str(PureWindowsPath(physical)).lower())
                    _require(proof is not None,'unrecorded retained file')
                    if source.get('sha256'):_require(proof['sha256']==source['sha256'],'artifact logical SHA')
                    expected_bytes=source.get('sourceBytes',source.get('bytes',source.get('size')))
                    if expected_bytes is not None:_require(proof['bytes']==expected_bytes,'artifact logical length')
                if kind=='event_body' and m.get('path') and not _typed_storage(m.get('storage')):
                    match=re.fullmatch(r'/api/conversations/([0-9a-f-]{36})/event-body/([0-9a-f-]{36})',m['path'],re.I)
                    _require(match is not None,'event URL')
                    original=str(data_root/'event-bodies'/match[1]/(match[2]+'.json'))
                    # Windows path spelling may vary in original metadata; compare canonical form below.
                    expected.add((ns,ident,'eventBody',original))
                    if m.get('storage'):expected.add((ns,ident,'storage.file',m['storage']['file']))
                if m.get('legacyCollection',{}).get('original_root'):expected.add((ns,ident,'legacyCollection.original_root',m['legacyCollection']['original_root']))
    normalize=lambda rows:{(ns,ident,field,str(PureWindowsPath(original)).lower()) for ns,ident,field,original in rows}
    required=normalize(expected);observed=normalize(actual)
    # Dynamic complete event sidecars may precede optional catalog storage metadata.
    _require(required.issubset(observed) and all(x in required or x[2]=='storage.file' for x in observed),'locator closure mismatch')
    paths.finish()
    return {'canonicalStorage':'verified','canonicalFiles':len(files),'encodedObjects':encoded,'canonicalLocators':len(actual),'eventBodyReferences':len(event_rows),**typed}

def restore_canonical(package,runtime,work,db):
    closure=json.loads((package/'restore-map.json').read_text(encoding='utf-8')).get('canonicalStorage')
    if not closure:return set()
    if (package/'canonical-artifacts').exists():shutil.copytree(package/'canonical-artifacts',runtime/'canonical-artifacts')
    def destination(relative):
        parts=PureWindowsPath(relative).parts
        if parts[0]=='runtime-state':return runtime.joinpath(*parts[1:])
        if parts[0]=='attachments':return work.joinpath(*parts)
        _require(parts[0]=='canonical-artifacts','unsupported restore object root')
        return runtime.joinpath(*parts)
    grouped={}
    for locator in closure['locators']:grouped.setdefault((locator['ref']['namespace'],locator['ref']['id']),[]).append(locator)
    files={item['original']:item for item in closure['files']}
    for item in closure.get('attachments',[]):
        row=db.execute('SELECT data FROM attachments WHERE id=?',(item['id'],)).fetchone();_require(row is not None,'restore attachment missing')
        a=json.loads(row[0]);_require(a.get('id')==item['id'] and a['path']==item['original'] and a.get('storage')==item.get('storage'),'restore attachment identity changed')
        a['path']=str(destination(item['locatorRelative']))
        if item.get('storage'):a['storage']={**item['storage'],'file':str(destination(item['relative']))}
        db.execute('UPDATE attachments SET data=? WHERE id=?',(json.dumps(a,separators=(',',':')),item['id']))
    for ref,locators in grouped.items():
        row=db.execute('SELECT metadata_json FROM history_artifacts WHERE namespace=? AND id=?',ref).fetchone();_require(row is not None,'restore artifact missing')
        m=json.loads(row[0])
        for locator in locators:
            field=locator['field'];target=str(destination(locator['relative']))
            if field=='eventBody':continue # URL is the logical address, never a filesystem path.
            parts=field.split('.');current=m
            for part in parts[:-1]:
                if part not in current:
                    _require(part=='storage' and locator['original'] in files,'missing storage descriptor')
                    current[part]=dict(files[locator['original']]['storage'])
                current=current[part]
            _require(current.get(parts[-1])==locator['original'],'restore locator identity changed')
            current[parts[-1]]=target
            if field=='legacyCollection.original_root':
                nested=m['legacyCollection'].get('metadata_json')
                if nested:
                    metadata=json.loads(nested)
                    if metadata.get('originalRoot')==locator['original']:metadata['originalRoot']=target
                    m['legacyCollection']['metadata_json']=json.dumps(metadata,separators=(',',':'))
        db.execute('UPDATE history_artifacts SET metadata_json=? WHERE namespace=? AND id=?',(json.dumps(m,separators=(',',':')),*ref))
    db.commit()
    return {item['id'] for item in closure.get('attachments',[])}
