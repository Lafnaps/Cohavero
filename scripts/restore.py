"""Restore a backup into a NEW staging directory; never touch live profiles or services."""
import argparse,json,sqlite3,zipfile,shutil,re
from pathlib import Path, PureWindowsPath
from datetime import datetime, timezone
from contextlib import closing
from backup import verify,engine_archive
from backup_storage import ScratchPath,extract_checked
def main():
    ap=argparse.ArgumentParser();ap.add_argument('--archive',required=True);ap.add_argument('--destination',required=True);args=ap.parse_args()
    dest=Path(args.destination).resolve()
    if dest.exists():raise ValueError('Restore requires a new empty destination')
    dest.mkdir(parents=True);owned=ScratchPath(dest,dest.parent)
    try:restore_archive(Path(args.archive),dest)
    except BaseException:
        owned.remove();raise

def restore_archive(archive,dest):
    package=dest/'package';package.mkdir()
    with zipfile.ZipFile(archive) as z:extract_checked(z,package)
    proof=verify(package);old=json.loads((package/'config.json').read_text(encoding='utf-8'))
    runtime=dest/'runtime';work=dest/'work';cache=dest/'cache';homes=dest/'homes';projects=dest/'projects';kit=dest/'kit'
    for d in [runtime,work,cache,homes,projects,kit]:d.mkdir()
    for name in ['attachments','sessions']:
        if (package/name).exists():shutil.copytree(package/name,work/name)
    shutil.copytree(package/'source',dest/'source');shutil.copytree(package/'web',work/'web')
    if (package/'native').exists():shutil.copytree(package/'native',homes,dirs_exist_ok=True)
    if (package/'runtime-state').exists():shutil.copytree(package/'runtime-state',runtime,dirs_exist_ok=True)
    dbfile=runtime/'workspace.sqlite';shutil.copyfile(package/'workspace.sqlite',dbfile)
    baselines_file=runtime/'baselines.sqlite'
    if (package/'baselines.sqlite').exists():
        shutil.copyfile(package/'baselines.sqlite',baselines_file)
    engine_root=dest/'engines'
    engine_receipts=engine_archive.verify_engines(package,engine_root)
    restored_engines={r['id']:r for r in engine_receipts}
    defaults={}
    protected_storage=set()
    # Explicit Gemini data roots need their own mapping before broader Work/UserRoot
    # prefixes. Restoring never points a paused chat at the source instance's DB.
    gemini_profiles=old.get('geminiProfiles',[])
    if not isinstance(gemini_profiles,list) or any(not isinstance(p,dict) or not isinstance(p.get('id'),str) or not re.fullmatch(r'\.gemini(?:-[A-Za-z0-9_-]+)?',p['id']) or not isinstance(p.get('path'),str) or not (Path(p['path']).is_absolute() or PureWindowsPath(p['path']).is_absolute()) for p in gemini_profiles) or len({p['id'] for p in gemini_profiles})!=len(gemini_profiles):raise ValueError('Invalid Gemini restore profile inventory')
    gemini_roots=[(p['path'],str(homes/p['id'])) for p in gemini_profiles]
    gemini_roots.sort(key=lambda item:len(item[0]),reverse=True)
    def remap(value):
        if isinstance(value,str):
            for before,after in gemini_roots+[(old.get('attachmentsPath'),str(work/'attachments')),(str(PureWindowsPath(old['databasePath']).parent) if old.get('databasePath') else None,str(runtime)),(old['work'],str(work)),(old['runtime'],str(runtime)),(old['userRoot'],str(homes)),(old.get('projects'),str(projects)),(old.get('kit'),str(kit))]:
                if not before:continue
                try:relative=PureWindowsPath(value).relative_to(PureWindowsPath(before))
                except ValueError:continue
                return str(Path(after).joinpath(*relative.parts))
            return value
        if isinstance(value,list):return [remap(v) for v in value]
        if isinstance(value,dict):
            if value.get('format') in ('cohavero-sqlite','cohavero-native-archive'):
                if json.dumps(value,sort_keys=True,ensure_ascii=False) not in protected_storage:raise ValueError('Unregistered typed storage during restore remap')
                return value
            return {k:remap(v) for k,v in value.items()}
        return value
    with closing(sqlite3.connect(dbfile)) as db:
        from storage_backup import restore_canonical
        from sqlite_storage_backup import restore_sqlite_storage
        typed=restore_sqlite_storage(package,runtime,dest/'archive'/'native',db)
        protected_storage.update(json.dumps(ref,sort_keys=True,ensure_ascii=False) for ref in typed['protectedRefs'])
        canonical_attachments=restore_canonical(package,runtime,work,db)
        for table in ['conversations','attachments']:
            for ident,serialized in db.execute('select id,data from '+table).fetchall():
                original=json.loads(serialized);data=remap(original)
                if table=='attachments' and ident in canonical_attachments:
                    # These exact fields were already restored from authenticated
                    # closure locators. Destinations may themselves be below the
                    # old Work root; remapping them again would nest that root.
                    data['path']=original['path']
                    if original.get('storage'):data['storage']=original['storage']
                if table=='conversations':data.update(status='paused_by_owner',released=True,runFile=None,retryAt=None,error='Restored into an isolated staging directory. Verify profiles, paths, and previous ownership before resuming.')
                db.execute('update '+table+' set data=? where id=?',(json.dumps(data),ident))
        db.commit()
    if baselines_file.exists():
        with closing(sqlite3.connect(baselines_file)) as bdb:
            for chat_id,old_root in bdb.execute('SELECT chat_id,root FROM baseline_snapshots').fetchall():
                bdb.execute('UPDATE baseline_snapshots SET root=? WHERE chat_id=?',(remap(old_root),chat_id))
            bdb.commit()
    with closing(sqlite3.connect(dbfile)) as db:
        if db.execute("select 1 from sqlite_master where name='engine_updates'").fetchone():
            for ident,serialized in db.execute('select id,data from engine_updates').fetchall():
                state=json.loads(serialized);state.update(autoCheck=False,autoApply=False,paused=True,error='Restored separately; verify profiles before enabling updates');state.pop('job',None)
                state['releases']=[r for r in state['releases'] if r['id'] in restored_engines]
                for r in state['releases']:
                    r['directory']=str(engine_root/r['id']);r['executable']=str(engine_root/r['id']/r['entrypoint'])
                    if r['id']==state.get('baseline'):defaults[ident]=r['executable']
                for p in state['profiles'].values():p.pop('checkpoint',None);p['reason']='Restored separately'
                db.execute('update engine_updates set data=? where id=?',(json.dumps(state),ident))
            db.commit()
        if db.execute("select 1 from sqlite_master where name='worker_runs'").fetchone():
            restored_at=datetime.now(timezone.utc).isoformat().replace('+00:00','Z')
            db.execute(
                "update worker_runs set status='cancelled', worktree_path=NULL, "
                "error_message=coalesce(error_message,'Restored into an isolated staging directory; worker cancelled without automatic replay'), "
                "finished_at=coalesce(finished_at,?) "
                "where status in ('queued','running','stopping')",
                (restored_at,),
            )
            # Detach all persisted host worktree paths so staging startup never touches original host trees (P1-08).
            db.execute("update worker_runs set worktree_path=NULL where worktree_path is not null")
            if db.execute("select 1 from sqlite_master where name='worker_batches'").fetchone():
                db.execute(
                    "update worker_batches set status='cancelled', wake_state='skipped', finished_at=coalesce(finished_at,?) "
                    "where status in ('running','stopping')",
                    (restored_at,),
                )
                db.execute("update worker_batches set wake_state='skipped' where wake_state in ('none','pending')")
            db.commit()
    # Allowlist safe portable fields instead of copying arbitrary live paths or private policies.
    allowed_restore_keys=(
        'node','python','powershell','codex','claude','gemini',
        'localHostId','localHostLabel','ownerLanguage',
        'eventBodyCompression','attachmentMaxMiB','historyReadConcurrency',
        'codexRpcTimeoutMs','geminiPromptAckTimeoutMs','geminiPromptSilenceTimeoutMs',
        'geminiToolSilenceTimeoutMs','accountRpcTimeoutMs','terminalRpcTimeoutMs',
        'webProxyHeaderTimeoutMs','webProxyIdleTimeoutMs',
        'backupRetentionDaily','backupRetentionWeekly',
    )
    cfg={k:old[k] for k in allowed_restore_keys if k in old}
    cfg.update({
        'runtime':str(runtime),
        'work':str(work),
        'cache':str(cache),
        'userRoot':str(homes),
        'projects':str(projects),
        'kit':str(kit),
        'quotaStateFile':str(runtime/'ai-quotas-state.json'),
        'assets':str(work/'web'),
        'host':'127.0.0.1',
        'port':47852,
        'managerPort':47853,
        'backupRoot':str(dest/'backups'),
        'dispatcherEnabled':False,
        'backupScheduleEnabled':False,
    })
    legacy_external_removed='externalDelivery' in old
    archive_external_removed='externalDeliveryArchive' in old
    rmap_path=package/'restore-map.json'
    rmap=json.loads(rmap_path.read_text(encoding='utf-8')) if rmap_path.exists() else {}
    source_strict_policy=(
        old.get('storagePolicyMode')=='strict'
        or bool(old.get('storagePolicyFile'))
        or bool(old.get('storagePathsFile'))
        or bool(old.get('restorePendingEnvironmentConfirm'))
        or rmap.get('sourceStorageMode')=='strict'
    )
    if source_strict_policy:
        # Preserve strict posture without inheriting live host paths; operator must rebind explicitly.
        cfg['storagePolicyMode']='strict'
        cfg['restorePendingEnvironmentConfirm']=True
    old_hc=old.get('historyCatalog')
    restored_hc=old_hc if isinstance(old_hc,dict) and old_hc.get('mode')=='retired' else str(runtime/'history-catalog.sqlite')
    cfg.update(databasePath=str(dbfile),attachmentsPath=str(work/'attachments'),logsPath=str(runtime/'logs'),historyCatalog=restored_hc)
    if 'sqliteStorageWrites' in old:cfg['sqliteStorageWrites']=False
    cfg.update(engineUpdatesEnabled=False,engineRoot=str(engine_root),**defaults)
    if 'geminiProfiles' in old:cfg['geminiProfiles']=[{**p,'path':str(homes/p['id'])} for p in gemini_profiles]
    (runtime/'config.json').write_text(json.dumps(cfg,indent=2),encoding='utf-8')
    receipt={
        'accepted':True,
        'stageOnly':True,
        'destination':str(dest),
        'allChatsPaused':True,
        'requiresProfileLoginAndPathReview':True,
        'projectPathsIsolated':True,
        'projectFilesIncluded':False,
        'externalDeliveryStripped':True,
        'legacyExternalDeliveryRemoved':legacy_external_removed,
        'externalDeliveryArchiveRemoved':archive_external_removed,
        'strictPolicyRebindRequired':source_strict_policy,
        'sourceStoragePolicyStripped':bool(old.get('storagePolicyFile') or old.get('storagePathsFile')),
        **proof,
    }
    (dest/'restore-receipt.json').write_text(json.dumps(receipt,indent=2),encoding='utf-8');print(json.dumps(receipt))
if __name__=='__main__':main()
