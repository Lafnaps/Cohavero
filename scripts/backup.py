"""Publish a verified online snapshot; restore every published backup to local Cache."""
import argparse,hashlib,json,sqlite3,urllib.request,urllib.error,zipfile,uuid,os,datetime,sys,importlib.util,re,time
sys.dont_write_bytecode=True
from contextlib import closing,contextmanager
from pathlib import Path
from backup_storage import ScratchPath,atomic_json,cleanup,extract_checked,linked,publish_file
from backup_recovery import Attempt,recover
spec=importlib.util.spec_from_file_location('engine_archive',Path(__file__).with_name('engine-archive.py'));engine_archive=importlib.util.module_from_spec(spec);spec.loader.exec_module(engine_archive)
def digest(file):
    with file.open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()

@contextmanager
def verification_phase(name):
    """Bounded metadata-only stderr markers; diagnostics never replace failure."""
    started=time.monotonic()
    def emit(event,outcome=None):
        try:print(json.dumps({'backupPhase':name,'event':event,'outcome':outcome,'seconds':time.monotonic()-started}),file=sys.stderr,flush=True)
        except BaseException:pass
    emit('begin')
    try:yield
    except BaseException:
        emit('end','error');raise
    else:emit('end','ok')
def intentional_message_deletions(root,db,chats,work,messages):
    """Offline, inert evidence only. Never restore a deleted input or change DB state."""
    attempts={r[0]:(r[1],r[2],json.loads(r[2])) for r in db.execute('select id,work_id,data from workspace_attempts')}
    missing={w['messageId'] for w in work.values() if w.get('messageId') and w['messageId'] not in messages}
    missing.update(i for i in attempts if i not in messages)
    folder=root/'sessions'/'backup-reference-provenance';index=folder/'manifest.json'
    if not index.exists():
        if missing:raise ValueError('Missing work attempt message; intentional deletion provenance absent')
        return set(),{'workReferenceIntegrity':'complete','intentionallyDeletedMessageReferences':0}
    def read(name,expected=None):
        if not isinstance(name,str) or not re.fullmatch(r'[a-zA-Z][a-zA-Z0-9-]*\.json',name):raise ValueError('Deletion proof path invalid')
        file=folder/name
        if not file.is_file() or linked(file) or file.stat().st_size>4*1024*1024:raise ValueError('Deletion proof absent or oversized')
        raw=file.read_bytes()
        if expected is not None and hashlib.sha256(raw).hexdigest()!=expected:raise ValueError('Deletion proof hash mismatch')
        return json.loads(raw)
    manifest=read('manifest.json')
    if manifest.get('version')!=1 or manifest.get('kind')!='cohavero-backup-deletion-provenance':raise ValueError('Unknown deletion proof format')
    bound=manifest.get('files',{})
    if set(bound)!={'authority.json','references.json','deleted-metadata.json','cleanup-readback.json','cleanup-acceptance.json','transformation.json','PRESERVE-DELETION-DECISION.json'} or {f.name for f in folder.iterdir()}!=set(bound)|{'manifest.json'}:raise ValueError('Deletion proof closure invalid')
    if any(not isinstance(value,str) or not re.fullmatch(r'[a-f0-9]{64}',value) for value in bound.values()):raise ValueError('Deletion proof hash pin invalid')
    evidence={name:read(name,sha) for name,sha in bound.items()}
    authority=evidence['authority.json'];projection=evidence['deleted-metadata.json'];refs=evidence['references.json'];transform=evidence['transformation.json']
    cleanup=manifest.get('cleanupId');source=manifest.get('sourceTargetManifestSha256')
    if not isinstance(cleanup,str) or not cleanup or not re.fullmatch(r'[a-f0-9]{64}',str(source)):raise ValueError('Deletion source binding invalid')
    if authority.get('version')!=1 or authority.get('kind')!='cohavero-backup-deletion-authority' or authority.get('decision')!='preserve-intentional-deletion' or authority.get('cleanupId')!=cleanup or authority.get('sourceTargetManifestSha256')!=source:raise ValueError('Deletion authority invalid')
    decision=evidence['PRESERVE-DELETION-DECISION.json']
    if authority.get('managementDecisionFile')!='PRESERVE-DELETION-DECISION.json' or authority.get('managementDecisionSha256')!=bound['PRESERVE-DELETION-DECISION.json'] or authority.get('actualAcceptanceSha256')!=bound['cleanup-acceptance.json']:raise ValueError('Deletion management decision binding invalid')
    if decision.get('kind')!='cohavero-management-preserve-intentional-deletion-v1' or decision.get('decision')!='PRESERVE_EXISTING_INTENTIONAL_DELETION_WITH_INERT_BACKUP_PROVENANCE' or decision.get('basis',{}).get('historicalCleanup')!=cleanup or decision.get('basis',{}).get('targetManifestSha256')!=source or decision.get('basis',{}).get('actualAcceptanceSha256')!=bound['cleanup-acceptance.json']:raise ValueError('Deletion management decision invalid')
    for value,kind in [(projection,'cohavero-deleted-message-metadata'),(refs,'cohavero-deleted-work-references'),(transform,'cohavero-deletion-metadata-transformation')]:
        if value.get('version')!=1 or value.get('kind')!=kind or value.get('cleanupId')!=cleanup or value.get('sourceTargetManifestSha256')!=source:raise ValueError('Deletion evidence binding invalid')
    if transform.get('projectionSha256')!=bound['deleted-metadata.json'] or transform.get('readbackSha256')!=bound['cleanup-readback.json'] or transform.get('rawDeletedContentIncluded') is not False:raise ValueError('Deletion transformation invalid')
    # The reviewed authority attests the projection from the original cleanup manifest.
    # Its deleted text is deliberately absent; original SHA and actual readback remain evidence.
    if evidence['cleanup-readback.json'].get('inputHashes',{}).get('targets')!=source:raise ValueError('Deletion readback source mismatch')
    deleted=projection.get('entries');entries=refs.get('entries')
    if not isinstance(deleted,list) or not isinstance(entries,list):raise ValueError('Deletion inventory invalid')
    if any(set(r)!={'messageId','conversationId','workId','originalMessageSha256'} for r in deleted) or any(set(r)!={'messageId','conversationId','workId','originalMessageSha256','workSha256','attemptSha256'} for r in entries):raise ValueError('Deletion metadata fields invalid')
    by_id={r['messageId']:r for r in deleted};by_ref={r['messageId']:r for r in entries}
    if len(by_id)!=len(deleted) or len(by_ref)!=len(entries) or set(by_ref)!=missing:raise ValueError('Deletion reference inventory mismatch')
    if transform.get('projectedCount')!=len(deleted) or authority.get('sourceTargetRows')!=len(deleted) or authority.get('confirmedMissingAttemptReferences')!=len(entries):raise ValueError('Deletion projection count mismatch')
    # The compatibility view can hide a journal row whose History join is broken.
    # Expected deletion is physical absence, never absence only from that view.
    ids=list(missing)
    for table,column in [('message_journal','id'),('history_messages','id'),('history_message_versions','message_id'),('history_message_heads','message_id')]:
        if not db.execute("select 1 from sqlite_master where type='table' and name=?",(table,)).fetchone():continue
        for start in range(0,len(ids),400):
            chunk=ids[start:start+400]
            if db.execute('select 1 from '+table+' where '+column+' in ('+','.join('?' for _ in chunk)+') limit 1',chunk).fetchone():raise ValueError('Deleted reference physically present in '+table)
    for w in work.values():
        if w.get('messageId') in missing and (by_ref[w['messageId']]['workId']!=w['id'] or by_ref[w['messageId']]['conversationId']!=w.get('conversationId')):raise ValueError('Deleted current Work input binding mismatch')
    chat_by_id={c['id']:c for c in chats};work_raw={r[0]:r[1] for r in db.execute('select id,data from workspace_work')}
    sha=lambda value:hashlib.sha256(value.encode('utf-8')).hexdigest()
    for ident,r in by_ref.items():
        original=by_id.get(ident);attempt=attempts.get(ident);w=work.get(r.get('workId'));c=chat_by_id.get(r.get('conversationId'))
        if original is None or attempt is None or w is None or c is None:raise ValueError('Deleted reference dependency absent')
        wid,raw,a=attempt
        if not re.fullmatch(r'[a-f0-9]{64}',str(r.get('originalMessageSha256'))) or any(original.get(k)!=r.get(k) for k in ['messageId','workId','conversationId','originalMessageSha256']):raise ValueError('Deleted original binding mismatch')
        if wid!=r['workId'] or a.get('id')!=ident or a.get('workId')!=wid or a.get('conversationId')!=r['conversationId'] or w.get('id')!=wid or w.get('conversationId')!=r['conversationId']:raise ValueError('Deleted Work attempt binding mismatch')
        if sha(raw)!=r.get('attemptSha256') or sha(work_raw[wid])!=r.get('workSha256'):raise ValueError('Deleted reference state changed')
        if w.get('status') not in ('completed','cancelled') or a.get('status') not in ('completed','interrupted','owner_reconciled'):raise ValueError('Deleted reference is not terminal')
        execution=c.get('currentExecution') or {}
        if execution.get('inputId')==ident and execution.get('phase')!='finished':raise ValueError('Deleted reference has current execution')
        if (c.get('executionBinding') or {}).get('inputId')==ident:raise ValueError('Deleted reference has execution binding')
    return missing,{'workReferenceIntegrity':'faithful-with-intentional-deletions','intentionallyDeletedMessageReferences':len(missing),'deletionProvenanceSha256':digest(index),'deletionCleanupId':cleanup,'deletedInputsRestored':False}
def native_logical(file,compressed):
    # Independent streaming decoder: never consult source homes or reading Cache.
    from compression import zstd
    h=hashlib.sha256();size=0;header=bytearray();row=None
    with (zstd.open(file,'rb') if compressed else file.open('rb')) as stream:
        while block:=stream.read(1024*1024):
            h.update(block);size+=len(block)
            if row is None:
                end=block.find(b'\n');part=block if end<0 else block[:end]
                if len(header)+len(part)>128*1024:raise ValueError('Native header exceeds verification limit')
                header.extend(part)
                if end>=0:row=json.loads(header)
    if row is None:raise ValueError('Native header incomplete')
    return h.hexdigest(),size,row
def verify_native_family(root,receipt,engine,native_id,prefix):
    files=receipt.get('files');family=receipt.get('family')
    if not isinstance(files,list) or not files or not isinstance(family,list) or native_id not in family or len(set(family))!=len(family):raise ValueError('Native family coverage missing')
    groups={};seen=set()
    for item in files:
        rel=item.get('relative');source=item.get('sourceRelative')
        if not isinstance(rel,str) or not isinstance(source,str) or rel!=prefix+source or '\\' in rel or ':' in rel or any(p in ('','..','.') for p in rel.split('/')) or rel in seen:raise ValueError('Native representation path invalid')
        seen.add(rel);file=(root/rel).resolve()
        if not file.is_relative_to(root.resolve()) or not file.is_file() or linked(file):raise ValueError('Native representation absent')
        if type(item.get('bytes')) is not int or file.stat().st_size!=item['bytes'] or digest(file)!=item.get('sha256'):raise ValueError('Native original hash mismatch')
        if engine!='codex':continue  # Claude opaque sidecars retain their raw-byte contract.
        ident=item.get('nativeId');fmt=item.get('format')
        if not isinstance(ident,str) or not re.fullmatch(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}',ident) or fmt not in ('jsonl','jsonl.zst') or not file.name.endswith('-'+ident+'.'+fmt):raise ValueError('Native representation identity invalid')
        decoded_hash,decoded_size,header=native_logical(file,fmt=='jsonl.zst')
        payload=header.get('payload') or {};parent=payload.get('parent_thread_id') or ((payload.get('source') or {}).get('subagent',{}).get('thread_spawn',{}).get('parent_thread_id') if isinstance(payload.get('source'),dict) else None)
        if header.get('type')!='session_meta' or payload.get('id')!=ident or parent!=item.get('parent'):raise ValueError('Native decoded provenance mismatch')
        if decoded_hash!=item.get('decodedSha256') or decoded_size!=item.get('decodedBytes'):raise ValueError('Native decoded hash mismatch')
        reps=groups.setdefault(ident,[])
        if any(r[0]==fmt for r in reps):raise ValueError('Duplicate native representation')
        if reps and any(r[1:]!=(decoded_hash,decoded_size,parent) for r in reps):raise ValueError('Divergent native representations')
        reps.append((fmt,decoded_hash,decoded_size,parent))
    if engine=='codex':
        if set(groups)!=set(family):raise ValueError('Native family file coverage mismatch')
        reachable={native_id}
        while True:
            next_ids={ident for ident,reps in groups.items() if reps[0][3] in reachable}
            if next_ids.issubset(reachable):break
            reachable.update(next_ids)
        if reachable!=set(family):raise ValueError('Native family parent closure mismatch')
    elif family!=[native_id] or not any(Path(r).name==native_id+'.jsonl' for r in seen):raise ValueError('Native root absent')
    return seen
def verify_local_native(root,chats):
    mapping=json.loads((root/'restore-map.json').read_text(encoding='utf-8'))
    if 'localNativeVersion' not in mapping:return {'localNativeSnapshots':0,'localNativeContract':'legacy-unverified'}
    if mapping['localNativeVersion']!=2:raise ValueError('Unknown local native coverage format')
    receipts=mapping.get('localNative');local={c['id']:c for c in chats if c.get('nativeId') and not c.get('executionHostId')}
    if not isinstance(receipts,list) or len(receipts)!=len(local) or {r.get('chatId') for r in receipts}!=set(local):raise ValueError('Local native conversation coverage mismatch')
    covered=set();families=0;representations=0
    for r in receipts:
        c=local[r['chatId']]
        if r.get('version')!=2 or r.get('nativeId')!=c['nativeId'] or r.get('engine')!=c['engine'] or r.get('target')!=c['profile']:raise ValueError('Local native provenance mismatch')
        source=r.get('source');target=r['target']
        if not all(isinstance(p,str) and re.fullmatch(r'[a-zA-Z0-9_.-]{1,100}',p) and p not in ('.','..') for p in (source,target)):raise ValueError('Local native profile invalid')
        if source!=target:
            try:binding=json.loads(c.get('canonicalBinding') or '')
            except ValueError:raise ValueError('Local native source binding absent')
            if c.get('runFile') or c.get('nativePath') or not isinstance(binding,list) or len(binding)<3 or binding[1:3]!=[c['nativeId'],source]:raise ValueError('Local native source binding mismatch')
        represented=verify_gemini_native(root,r,c) if c['engine']=='gemini' else verify_native_family(root,r,c['engine'],c['nativeId'],'native/'+target+'/')
        covered.update(represented);families+=len(r['family']);representations+=len(r['files'])
    native_formats=('.jsonl','.jsonl.zst','.db','.db-wal','.db-shm')
    actual={f.relative_to(root).as_posix() for f in (root/'native').rglob('*') if f.is_file() and f.name.endswith(native_formats)}
    if {p for p in covered if p.endswith(native_formats)}!=actual:raise ValueError('Unbound local native history file')
    return {'localNativeSnapshots':len(local),'localNativeContract':'v2-original-and-decoded-family','localNativeFamilyMemberships':families,'localNativeRepresentations':representations,'localNativeSqliteSnapshots':sum(c['engine']=='gemini' for c in local.values())}

def verify_gemini_native(root,receipt,chat):
    """Independent standalone SQLite verification; never open a source profile."""
    native_id=chat.get('nativeId');profile=chat.get('profile');binding=chat.get('profileBinding')
    if not isinstance(native_id,str) or not re.fullmatch(r'[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}',native_id):raise ValueError('Gemini native UUID invalid')
    if not isinstance(binding,dict) or set(binding)!={'id','path','appDataDir'} or binding.get('id')!=profile:raise ValueError('Gemini profile binding absent')
    configured=json.loads((root/'config.json').read_text(encoding='utf-8')).get('geminiProfiles',[])
    selected=[p for p in configured if p.get('id')==profile]
    if len(selected)!=1 or selected[0].get('appDataDir')!=binding['appDataDir'] or not isinstance(binding.get('path'),str) or not os.path.isabs(binding['path']) or os.path.normcase(os.path.normpath(selected[0].get('path','')))!=os.path.normcase(os.path.normpath(binding['path'])):raise ValueError('Gemini configured backup binding mismatch')
    execution=chat.get('executionBinding') or {}
    if execution.get('profileBinding')!=binding or execution.get('nativeSessionId')!=native_id or execution.get('engine')!='gemini' or execution.get('profile')!=profile or execution.get('executionHostId'):raise ValueError('Gemini execution backup binding mismatch')
    app=binding.get('appDataDir')
    if not isinstance(app,str) or not app or re.search(r'[\\/:<>"|?*]',app) or app.rstrip(' .')!=app:raise ValueError('Gemini appDataDir invalid')
    relative=f'native/{profile}/{app}/conversations/{native_id}.db'
    if receipt.get('sourceRoot')!=binding['path'] or receipt.get('sourceFile')!=str(Path(binding['path'])/app/'conversations'/(native_id+'.db')):raise ValueError('Gemini source path provenance mismatch')
    files=receipt.get('files')
    if receipt.get('source')!=profile or receipt.get('target')!=profile or receipt.get('profileBinding')!=binding or receipt.get('family')!=[native_id] or not isinstance(files,list) or len(files)!=1:raise ValueError('Gemini original coverage invalid')
    item=files[0]
    if item.get('format')!='sqlite' or item.get('nativeId')!=native_id or item.get('parent') is not None or item.get('relative')!=relative or item.get('sourceRelative')!=f'{app}/conversations/{native_id}.db' or item.get('consistency')!='sqlite-backup-read-transaction' or item.get('integrity')!='ok':raise ValueError('Gemini SQLite provenance invalid')
    file=(root/relative).resolve()
    if not file.is_relative_to(root.resolve()) or not file.is_file() or linked(file) or any(Path(str(file)+s).exists() for s in ('-wal','-shm','-journal')):raise ValueError('Gemini original is not a standalone SQLite file')
    if type(item.get('bytes')) is not int or item['bytes']!=file.stat().st_size or item.get('sha256')!=digest(file) or receipt.get('bytes')!=item['bytes'] or receipt.get('sha256')!=item['sha256']:raise ValueError('Gemini original hash mismatch')
    # Immutable applies only to this closed archive member, never the live source.
    with closing(sqlite3.connect(file.as_uri()+'?mode=ro&immutable=1',uri=True)) as db:
        if db.execute('PRAGMA integrity_check').fetchall()!=[('ok',)]:raise ValueError('Gemini original SQLite integrity failed')
    return {relative}
def verify_remote_native(root,chats):
    mapping=json.loads((root/'restore-map.json').read_text(encoding='utf-8'))
    if mapping.get('version')==1:return 0  # Old archives retain their historical contract.
    if mapping.get('version')!=2:raise ValueError('Unknown native restore map format')
    receipts=mapping.get('remoteNative')
    if not isinstance(receipts,list):raise ValueError('Remote native coverage missing')
    if not receipts:
        if (root/'remote-native').exists() and any(f.is_file() for f in (root/'remote-native').rglob('*')):
            raise ValueError('Unbound remote native file')
        return 0
    remote={c['id']:c for c in chats if c.get('nativeId') and c.get('executionHostId')}
    if len(receipts)!=len(remote) or {r.get('chatId') for r in receipts}!=set(remote):raise ValueError('Remote native coverage mismatch')
    safe=lambda s:isinstance(s,str) and re.fullmatch(r'[a-zA-Z0-9_.-]{1,100}',s) and s not in ('.','..') and not s.endswith('.')
    covered=set()
    for r in receipts:
        c=remote[r['chatId']]
        if r.get('version') not in (1,2):raise ValueError('Remote receipt version')
        for receipt_key,chat_key in [('hostId','executionHostId'),('installationId','installationId'),('workspaceBindingId','workspaceBindingId'),('engine','engine'),('profile','profile'),('nativeId','nativeId')]:
            if r.get(receipt_key)!=c.get(chat_key) or not safe(r.get(receipt_key)):raise ValueError('Remote provenance mismatch')
        if not re.fullmatch(r'[a-f0-9]{64}',str(r.get('binding',''))) or not isinstance(r.get('sourceRoot'),str) or not r['sourceRoot'].startswith('\\\\'):raise ValueError('Remote source provenance missing')
        datetime.datetime.fromisoformat(r['acquiredAt'].replace('Z','+00:00'))
        files=r.get('files')
        if not isinstance(files,list) or not files:raise ValueError('Remote native files missing')
        prefix='/'.join(['remote-native',r['hostId'],r['installationId'],r['profile'],r['nativeId']])+'/'
        if r['version']==2:
            covered.update(verify_native_family(root,r,c['engine'],c['nativeId'],prefix))
            continue
        seen=set();has_root=False
        for item in files:
            rel=item.get('relative');source_rel=item.get('sourceRelative')
            if not isinstance(rel,str) or not isinstance(source_rel,str) or '\\' in rel or rel!=prefix+source_rel or any(p in ('','..','.') for p in rel.split('/')) or ':' in rel or rel in seen:raise ValueError('Remote native path invalid')
            seen.add(rel);covered.add(rel)
            file=(root/rel).resolve()
            if not file.is_relative_to(root.resolve()) or not file.is_file() or linked(file):raise ValueError('Remote native file absent')
            if type(item.get('bytes')) is not int or item['bytes']<0 or file.stat().st_size!=item['bytes'] or digest(file)!=item.get('sha256'):raise ValueError('Remote native provenance hash mismatch')
            if item.get('nativeId')==c['nativeId'] and (file.name.endswith('-'+c['nativeId']+'.jsonl') if c['engine']=='codex' else file.name==c['nativeId']+'.jsonl'):has_root=True
        if not has_root:raise ValueError('Remote root transcript absent')
    actual={f.relative_to(root).as_posix() for f in (root/'remote-native').rglob('*') if f.is_file()}
    if covered!=actual:raise ValueError('Unbound remote native file')
    return len(remote)
def verify_manifest(root):
    """Physical closure before ZIP and again after extraction; no logical reuse."""
    if linked(root) or linked(root/'manifest.json'):raise ValueError('Linked backup path')
    manifest=json.loads((root/'manifest.json').read_text(encoding='utf-8'))
    for file in root.rglob('*'):
        if linked(file):raise ValueError('Linked backup member')
    expected={row['path'] for row in manifest['files']}
    actual={file.relative_to(root).as_posix() for file in root.rglob('*') if file.is_file() and file!=root/'manifest.json'}
    if expected!=actual or len(expected)!=len(manifest['files']):raise ValueError('Manifest file set mismatch')
    for row in manifest['files']:
        file=(root/row['path']).resolve()
        if not file.is_relative_to(root.resolve()):raise ValueError('Unsafe manifest path')
        if file.stat().st_size!=row['bytes'] or digest(file)!=row['sha256']:raise ValueError('Backup mismatch: '+row['path'])
    return manifest

def verify_baselines(root):
    map_file=root/'restore-map.json'
    mapping=json.loads(map_file.read_text(encoding='utf-8')) if map_file.exists() else {}
    entry=mapping.get('baselines') or {'present':False}
    db_file=root/'baselines.sqlite'
    if not entry.get('present') and not db_file.exists():
        return {'baselinesVerified':False,'baselineSnapshots':0,'baselineBlobs':0}
    if not entry.get('present') or not db_file.is_file() or linked(db_file):
        raise ValueError('Baselines backup coverage mismatch')
    if entry.get('file')!='baselines.sqlite' or type(entry.get('bytes')) is not int or db_file.stat().st_size!=entry['bytes'] or digest(db_file)!=entry.get('sha256'):
        raise ValueError('Baselines SQLite digest mismatch')
    from compression import zstd
    with closing(sqlite3.connect(db_file.as_uri()+'?mode=ro&immutable=1',uri=True)) as db:
        if db.execute('PRAGMA application_id').fetchone()[0]!=0x43484253 or db.execute('PRAGMA user_version').fetchone()[0]!=1:
            raise ValueError('Baselines SQLite header mismatch')
        if db.execute('PRAGMA integrity_check').fetchall()!=[('ok',)] or db.execute('PRAGMA foreign_key_check').fetchall():
            raise ValueError('Baselines SQLite integrity failed')
        blobs={}
        for sha,logical_bytes,codec,payload in db.execute('SELECT sha256,logical_bytes,codec,payload FROM baseline_blobs'):
            raw_bytes=bytes(payload)
            if codec=='raw':
                decoded=raw_bytes
            elif codec=='zstd-3':
                dctx=zstd.ZstdDecompressor()
                decoded=dctx.decompress(raw_bytes,max_length=4*1024*1024+1)
                if len(decoded)>4*1024*1024:raise ValueError('Baselines blob exceeds 4 MiB decompression limit')
            else:
                raise ValueError('Unsupported baselines blob codec: '+str(codec))
            if len(decoded)!=logical_bytes or hashlib.sha256(decoded).hexdigest()!=sha:
                raise ValueError('Baselines blob hash mismatch: '+str(sha))
            blobs[sha]=logical_bytes
        snaps=db.execute('SELECT chat_id,manifest_json FROM baseline_snapshots').fetchall()
        for chat_id,manifest_json in snaps:
            manifest=json.loads(manifest_json)
            if not isinstance(manifest,dict):raise ValueError('Baselines manifest invalid')
            for rel,meta in manifest.items():
                sha=meta.get('sha256');size=meta.get('bytes')
                if sha not in blobs or blobs[sha]!=size:
                    raise ValueError(f'Baselines snapshot {chat_id} missing or mismatched blob for {rel}')
    if entry.get('snapshots')!=len(snaps) or entry.get('blobs')!=len(blobs):
        raise ValueError('Baselines counts mismatch')
    return {'baselinesVerified':True,'baselineSnapshots':len(snaps),'baselineBlobs':len(blobs)}

def verify(root):
    manifest=verify_manifest(root)
    with closing(sqlite3.connect('file:'+str(root/'workspace.sqlite').replace('\\','/')+'?mode=ro',uri=True)) as db:
        if db.execute('pragma integrity_check').fetchone()[0]!='ok':raise ValueError('SQLite integrity failed')
        chats=[json.loads(r[0]) for r in db.execute('select data from conversations')]
        references={a[0] for a in db.execute('select id from attachments')}
        for row in db.execute('select data from messages'):
            if not set(json.loads(row[0])['attachments']).issubset(references):raise ValueError('Missing attachment reference')
        if db.execute("select 1 from sqlite_master where type='table' and name='terminal_messages'").fetchone():
            for row in db.execute('select data from terminal_messages'):
                if not set(json.loads(row[0])['attachments']).issubset(references):raise ValueError('Missing Terminal attachment reference')
        work_count=0;reference_proof={'workReferenceIntegrity':'complete','intentionallyDeletedMessageReferences':0}
        if db.execute("select 1 from sqlite_master where type='table' and name='workspace_work'").fetchone():
            identities={r[0] for r in db.execute('select id from workspace_entities')}
            work={r[0]:{**json.loads(r[2]),'status':r[1]} for r in db.execute('select id,status,data from workspace_work')}
            messages={r[0] for r in db.execute('select id from messages')}
            deleted_messages,reference_proof=intentional_message_deletions(root,db,chats,work,messages)
            conversations={c['id'] for c in chats}
            for item in work.values():
                if item.get('origin')=='chat':
                    cid=item.get('conversationId');address='chat:'+str(cid)
                    if cid not in conversations or item['from']!=address or (item['to'] not in identities and item['to']!=address):raise ValueError('Missing owner task identity')
                elif item['to'] not in identities or (item['from'] not in identities and item['from']!='owner'):raise ValueError('Missing work identity')
                if item['root'] not in work or item.get('parent') and item['parent'] not in work:raise ValueError('Missing work parent/root')
                if item.get('replyTo') and item['replyTo'] not in work:raise ValueError('Missing replied work')
                if item.get('causedBy') and item['causedBy'] not in work:raise ValueError('Missing causation work')
                if item.get('conversationId') and item['conversationId'] not in conversations:raise ValueError('Missing work conversation')
                if item.get('messageId') and item['messageId'] not in messages and item['messageId'] not in deleted_messages:raise ValueError('Missing work attempt message')
                attachment_links=set(item['attachments'])|set(item.get('resultAttachments',[]))|set((item.get('report') or {}).get('attachments',[]))
                if not attachment_links.issubset(references):raise ValueError('Missing work attachment reference')
            for ident,target in db.execute('select id,work_id from workspace_attempts'):
                if ident not in messages and ident not in deleted_messages or target not in work:raise ValueError('Missing workspace attempt reference')
            for target, in db.execute('select entity_id from workspace_aliases'):
                if target not in identities:raise ValueError('Missing workspace alias identity')
            work_count=len(work)
    from storage_backup import verify_canonical
    canonical=verify_canonical(root)
    baselines_proof=verify_baselines(root)
    remote_count=verify_remote_native(root,chats)
    local_proof=verify_local_native(root,chats)
    engines=engine_archive.verify_engines(root)
    return {'files':len(manifest['files']),'conversations':len(chats),'workItems':work_count,'engineReleases':len(engines),'remoteNativeSnapshots':remote_count,'nativeIds':[c['nativeId'] for c in chats if c.get('nativeId')],**local_proof,**canonical,**baselines_proof,**reference_proof}
def main():
    ap=argparse.ArgumentParser();ap.add_argument('--config',required=True);ap.add_argument('--managed',action='store_true',help='Explicit manager or selected-generation request');ap.add_argument('--prune-only',action='store_true',help='Apply backup retention policy without creating a new backup');ap.add_argument('--dry-run',action='store_true',help='Used with --prune-only to preview deletions');args=ap.parse_args();cfg=json.loads(Path(args.config).read_text(encoding='utf-8-sig'))
    if args.prune_only:
        from guardian import Lease
        lease=Lease(str(Path(cfg['runtime'])/'backup-process.lock'))
        try:
            protect=()
            last_path=Path(cfg['runtime'])/'last-backup.json'
            if last_path.is_file():
                try:
                    last_arch=json.loads(last_path.read_text(encoding='utf-8')).get('archive')
                    if isinstance(last_arch,str) and last_arch:protect=(Path(last_arch).name,)
                except Exception:pass
            keep_daily=max(0,int(cfg.get('backupRetentionDaily',7)))
            keep_weekly=max(0,int(cfg.get('backupRetentionWeekly',4)))
            if cfg.get('backupRetentionEnabled',True) is False or (keep_daily==0 and keep_weekly==0):
                print(json.dumps({'enabled':False,'kept':[],'removed':[],'errors':[]}));return
            result=prune_old_backups(cfg['backupRoot'],keep_daily=keep_daily,keep_weekly=keep_weekly,protect_names=protect,dry_run=args.dry_run)
            print(json.dumps(result));return
        finally:lease.close()
    deadline=producer_deadline()
    from supervision import legacy_generation_allowed
    if not args.managed and not legacy_generation_allowed(cfg['runtime']):
        print(json.dumps({'skipped':True,'reason':'selected_generation_controls_scheduled_backup'}));return
    from guardian import Lease
    lease=Lease(str(Path(cfg['runtime'])/'backup-process.lock'))
    try:
        recovery=recover(cfg)
        if recovery['recovered'] or recovery['retained']:print(json.dumps({'backupRecovery':recovery}),file=sys.stderr)
        publish(cfg,deadline)
    finally:lease.close()
class BackupRequestError(RuntimeError):pass

def producer_deadline():
    """Inherit the original producer budget; never create a later nested deadline."""
    now=time.time();value=os.environ.get('COHAVERO_BACKUP_DEADLINE_EPOCH_MS')
    if value is None:return now+40*60
    if not re.fullmatch(r'[0-9]{1,16}',value) or int(value)>2**53-1:
        raise BackupRequestError('Backup request failed: invalid producer deadline')
    return min(now+40*60,int(value)/1000)

def request_export(request,deadline=None):
    remaining=(producer_deadline() if deadline is None else deadline)-time.time()
    if remaining<=0:raise BackupRequestError('Backup request failed: original producer deadline expired')
    try:
        # One POST. The producer retains its outer hard40min deadline while
        # shared-object export may legitimately consume more than ten minutes.
        with urllib.request.urlopen(request,timeout=min(40*60,remaining)) as response:return json.load(response)
    except urllib.error.HTTPError as error:
        message='Backup request failed: HTTP '+str(error.code)
        try:
            with error:body=error.read(4097)
            value=json.loads(body) if len(body)<=4096 else None
            detail=value.get('error') if isinstance(value,dict) else None
            if isinstance(detail,str) and detail.strip():
                # Only the public error field, never headers/raw body or credential-bearing details.
                if re.search(r'(?i)\b(?:authorization|cookie|password|passwd|secret|token|credential|bearer|basic|api[-_ ]?key)\b|https?://[^/\s]+@',detail):
                    message+='; server error detail withheld'
                else:message+='; '+(' '.join(''.join(c if c.isprintable() else ' ' for c in detail).split())[:400])
        except Exception:pass  # Diagnostics must not replace the original HTTP status.
        raise BackupRequestError(message) from None
    except (urllib.error.URLError,TimeoutError,ConnectionError) as error:
        reason=error.reason if isinstance(error,urllib.error.URLError) else error
        kind=type(reason).__name__ if isinstance(reason,BaseException) else type(error).__name__
        code=getattr(reason,'errno',None)
        suffix=' (errno '+str(code)+')' if isinstance(code,int) else ''
        raise BackupRequestError('Backup request failed: transport '+kind+suffix) from None

class _HashingSequentialWriter:
    """Non-seekable sequential sink so ZipFile emits data descriptors without back-seeking,
    computing the exact archive SHA-256 in a single pass during upload."""
    def __init__(self,stream):
        self._stream=stream
        self._hasher=hashlib.sha256()
        self._pos=0
    def writable(self):return True
    def seekable(self):return False
    def tell(self):return self._pos
    def write(self,data):
        view=memoryview(data)
        written=self._stream.write(view)
        self._hasher.update(view[:written])
        self._pos+=written
        return written
    def flush(self):self._stream.flush()
    def hexdigest(self):return self._hasher.hexdigest()

_BACKUP_ARCHIVE_RE=re.compile(r'^(\d{4}-\d{2}-\d{2})T(\d{2}-\d{2}-\d{2}-\d{3}Z)-([0-9a-f-]+)\.zip$')

def parse_backup_archive_time(name):
    match=_BACKUP_ARCHIVE_RE.fullmatch(name)
    if not match:return None
    day,tpart,_=match.groups()
    hh,mm,ss,ms_z=tpart.split('-')
    try:return datetime.datetime.fromisoformat(f'{day}T{hh}:{mm}:{ss}.{ms_z[:-1]}+00:00')
    except ValueError:return None

def select_retained_backups(entries,keep_daily=7,keep_weekly=4,protect_names=()):
    """Keep newest backup per calendar day (up to keep_daily), plus newest per older ISO week
    (up to keep_weekly), plus protect_names. Never returns empty for non-empty entries."""
    ordered=sorted(entries,key=lambda item:(item[0],item[1]),reverse=True)
    protected_set=set(protect_names)
    keep={name for _,name in ordered if name in protected_set}
    seen_days=set()
    if keep_daily>0:
        for dt,name in ordered:
            day=dt.strftime('%Y-%m-%d')
            if day in seen_days:continue
            seen_days.add(day);keep.add(name)
            if len(seen_days)>=keep_daily:break
    seen_weeks={dt.isocalendar()[:2] for dt,name in ordered if name in keep}
    weekly_kept=0
    if keep_weekly>0:
        for dt,name in ordered:
            if name in keep:continue
            wk=dt.isocalendar()[:2]
            if wk in seen_weeks:continue
            seen_weeks.add(wk);keep.add(name);weekly_kept+=1
            if weekly_kept>=keep_weekly:break
    if ordered and not keep:keep.add(ordered[0][1])
    return keep

def prune_old_backups(destination,keep_daily=7,keep_weekly=4,protect_names=(),dry_run=False):
    dest=Path(destination)
    if not dest.is_dir() or linked(dest):
        return {'enabled':True,'kept':[],'removed':[],'errors':[]}
    entries=[]
    for item in dest.iterdir():
        if not item.is_file() or linked(item):continue
        dt=parse_backup_archive_time(item.name)
        if dt is not None:entries.append((dt,item.name))
    keep=select_retained_backups(entries,keep_daily=keep_daily,keep_weekly=keep_weekly,protect_names=protect_names)
    removed=[];errors=[]
    for _,name in sorted(entries,key=lambda item:(item[0],item[1]),reverse=True):
        if name in keep:continue
        archive_file=dest/name;receipt_file=dest/(name[:-4]+'.receipt.json')
        if dry_run:removed.append(name);continue
        try:
            archive_file.unlink();removed.append(name)
            if receipt_file.is_file() and not linked(receipt_file):
                try:receipt_file.unlink()
                except OSError as exc:errors.append(f'{receipt_file.name}: {exc}')
        except OSError as exc:
            errors.append(f'{name}: {exc}')
    return {'enabled':True,'kept':sorted(keep),'removed':removed,'errors':errors}

def publish(cfg,deadline=None):
    if deadline is None:deadline=producer_deadline()
    owner={'id':str(uuid.uuid4()),'pid':os.getpid()}
    headers={'Content-Type':'application/json'}
    trace=os.environ.get('COHAVERO_DIAGNOSTIC_TRACE_ID','')
    if re.fullmatch(r'[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}',trace):
        headers['X-Cohavero-Diagnostic-Trace']=trace
    request=urllib.request.Request('http://127.0.0.1:'+str(cfg['managerPort'])+'/internal/backup',data=json.dumps({'recoveryOwner':owner}).encode(),headers=headers)
    export=request_export(request,deadline)
    root=Path(os.path.abspath(export['root']));parent=Path(os.path.abspath(Path(cfg['work'])/'backup-exports'))
    if root.parent!=parent or linked(parent) or not root.resolve().is_relative_to(Path(cfg['work']).resolve()):
        raise ValueError('Export escaped app work')
    owned_root=ScratchPath(root,parent);owned_restore=None;owned_upload=None;attempt=None
    try:
        try:
            attempt=Attempt(cfg,owner,root)
            with verification_phase('verify_physical_export'):verify_manifest(root)
            destination=Path(cfg['backupRoot']);destination.mkdir(parents=True,exist_ok=True)
            if linked(destination):raise ValueError('Backup destination is linked')
            name=root.name;temporary=destination/(name+'.upload');archive=destination/(name+'.zip')
            if archive.exists():raise FileExistsError('Backup archive already exists')
            # Own the temporary file before ZIP writing can fail.
            with verification_phase('zip'):
                with temporary.open('xb') as stream:
                    owned_upload=ScratchPath(temporary,destination)
                    attempt.add('upload',temporary)
                    hashing_stream=_HashingSequentialWriter(stream)
                    with zipfile.ZipFile(hashing_stream,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=3) as z:
                        for file in root.rglob('*'):
                            if file.is_file():z.write(file,file.relative_to(root))
                    stream.flush();os.fsync(stream.fileno())
                    archive_sha256=hashing_stream.hexdigest()
            restore=Path(cfg['cache'])/'backup-restore'/name
            if linked(restore.parent):raise ValueError('Restore parent is linked')
            restore.parent.mkdir(parents=True,exist_ok=True);restore.mkdir()
            owned_restore=ScratchPath(restore,restore.parent)
            attempt.add('restore',restore)
            with verification_phase('extract'):
                with zipfile.ZipFile(temporary) as z:extract_checked(z,restore)
            with verification_phase('verify_restored'):
                proof=verify(restore)
                if proof.get('localNativeContract')!='v2-original-and-decoded-family':raise ValueError('New backup requires complete local native coverage')
            receipt={'accepted':True,'completedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'archive':str(archive),'archiveSha256':archive_sha256,'restored':str(restore),'verificationCacheRemoved':True,**proof}
        finally:
            with verification_phase('cleanup_export_restore'):cleanup(owned_restore,owned_root)
        # A final ZIP is visible only after restore verification and scratch cleanup.
        with verification_phase('publish'):
            owned_upload.check();publish_file(temporary,archive)
            atomic_json(destination/(name+'.receipt.json'),receipt)
            atomic_json(Path(cfg['runtime'])/'last-backup.json',receipt)
        if cfg.get('backupRetentionEnabled',True) is not False:
            try:
                keep_daily=max(0,int(cfg.get('backupRetentionDaily',7)))
                keep_weekly=max(0,int(cfg.get('backupRetentionWeekly',4)))
                if keep_daily>0 or keep_weekly>0:
                    with verification_phase('retention'):
                        ret=prune_old_backups(destination,keep_daily=keep_daily,keep_weekly=keep_weekly,protect_names=(archive.name,))
                    receipt['retention']={'keptCount':len(ret['kept']),'removedCount':len(ret['removed']),'errors':ret['errors']}
            except Exception as exc:
                print(json.dumps({'backupRetentionWarning':str(exc)}),file=sys.stderr,flush=True)
    finally:
        try:cleanup(owned_upload)
        finally:
            if attempt:attempt.finish()
    print(json.dumps(receipt))
if __name__=='__main__':
    try:main()
    except BackupRequestError as error:raise SystemExit(str(error)) from None
