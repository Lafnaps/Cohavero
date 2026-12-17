"""Verify external immutable release archives and S5 versioned engines referenced by a workspace backup."""
import json,hashlib,zipfile,shutil
from pathlib import Path

def verify_s5_engines(root,destination=None):
    manifest_path=root/'engines'/'s5-manifest.json';receipts=[]
    if not manifest_path.exists():return receipts
    manifest=json.loads(manifest_path.read_text(encoding='utf-8'))
    if manifest.get('version')!=1 or not isinstance(manifest.get('engines'),list):
        raise ValueError('Invalid S5 engine backup manifest')
    s5_root=(root/'engines'/'s5').resolve()
    dest_root=destination.resolve() if destination else None
    for entry in manifest['engines']:
        engine=entry.get('engine')
        if engine not in ('codex','claude','gemini'):raise ValueError('Invalid S5 engine name')
        files=entry.get('files')
        if not isinstance(files,list) or not files:raise ValueError('Empty S5 engine file list')
        prefix=f'engines/s5/{engine}/'
        verified_rels=set()
        for row in files:
            rel=row.get('path','')
            if not isinstance(rel,str) or not rel.startswith(prefix):raise ValueError('Unsafe S5 engine relative path')
            p=Path(rel)
            if p.is_absolute() or '..' in p.parts:raise ValueError('Unsafe S5 engine path parts')
            src=(root/p).resolve()
            if not src.is_relative_to(s5_root) or not src.is_file():raise ValueError('Missing S5 engine payload file')
            with src.open('rb') as f:
                if src.stat().st_size!=row['bytes'] or hashlib.file_digest(f,'sha256').hexdigest()!=row['sha256']:
                    raise ValueError('S5 engine payload checksum mismatch')
            verified_rels.add(rel)
        # R2-P1-01 / R3-P2-01: Verify current.json pointer, manifest activeVersion, and archived executable all agree BEFORE restore!
        active_ver=entry.get('activeVersion')
        if active_ver is not None and (not isinstance(active_ver,str) or not active_ver.strip()):
            raise ValueError('Invalid S5 manifest activeVersion')
        ptr_rel=f'engines/s5/{engine}/current.json'
        if ptr_rel in verified_rels:
            ptr_data=json.loads((root/ptr_rel).read_text(encoding='utf-8'))
            ptr_ver=ptr_data.get('version')
            ptr_exe=ptr_data.get('executable')
            if not isinstance(ptr_ver,str) or not ptr_ver or '/' in ptr_ver or '\\' in ptr_ver or '..' in ptr_ver:
                raise ValueError('Invalid S5 current.json version')
            if not isinstance(ptr_exe,str) or not ptr_exe.strip():
                raise ValueError('Invalid S5 current.json executable')
            if active_ver!=ptr_ver:
                raise ValueError('S5 manifest activeVersion mismatches current.json')
            exe_parts=Path(ptr_exe.replace('\\','/'))
            if exe_parts.is_absolute() or '..' in exe_parts.parts:
                raise ValueError('Unsafe S5 current.json executable path')
            expected_exe_rel=f'engines/s5/{engine}/{ptr_ver}/{exe_parts.as_posix()}'
            if expected_exe_rel not in verified_rels:
                raise ValueError('S5 active pointer executable missing from backup archive')
        elif active_ver is not None:
            raise ValueError('S5 manifest activeVersion present without current.json')
        if dest_root is not None:
            for row in files:
                rel=row['path']
                src=(root/Path(rel)).resolve()
                sub=Path(rel[len('engines/s5/'):])
                target=(dest_root/sub).resolve()
                if not target.is_relative_to(dest_root):raise ValueError('Unsafe S5 engine restore destination')
                target.parent.mkdir(parents=True,exist_ok=True)
                shutil.copyfile(src,target)
        receipts.append({'id':f"s5:{engine}:{active_ver or 'default'}",'engine':engine,'version':active_ver,'files':len(files)})
    return receipts

def verify_engines(root,destination=None):
    index=root/'engines'/'index.json';receipts=[]
    if index.exists():
        for ref in json.loads(index.read_text(encoding='utf-8')):
            ident=ref['id']
            if '/' in ident or '\\' in ident or '..' in ident:raise ValueError('Unsafe engine ID')
            manifest=json.loads((root/'engines'/ident/'engine-manifest.json').read_text(encoding='utf-8'))
            if manifest['id']!=ident or manifest['engine']!=ref['engine']:raise ValueError('Engine reference mismatch')
            archive=Path(ref['archive'])
            with archive.open('rb') as f:
                if hashlib.file_digest(f,'sha256').hexdigest()!=ref['sha256']:raise ValueError('Engine archive checksum mismatch')
            expected={r['path']:r for r in manifest['files']}
            with zipfile.ZipFile(archive) as z:
                if set(z.namelist())!=set(expected)|{'engine-manifest.json'} or len(z.namelist())!=len(expected)+1:raise ValueError('Engine archive file set mismatch')
                if json.loads(z.read('engine-manifest.json'))!=manifest:raise ValueError('Engine archive manifest mismatch')
                for name,row in expected.items():
                    if Path(name).is_absolute() or '..' in Path(name).parts:raise ValueError('Unsafe engine archive member')
                    with z.open(name) as f:
                        if z.getinfo(name).file_size!=row['bytes'] or hashlib.file_digest(f,'sha256').hexdigest()!=row['sha256']:raise ValueError('Engine payload mismatch')
                if destination:
                    target=destination/ident
                    target.mkdir(parents=True,exist_ok=False)
                    for name in z.namelist():
                        if not (target/name).resolve().is_relative_to(target.resolve()):raise ValueError('Unsafe engine destination')
                    z.extractall(target)
            receipts.append({'id':ident,'engine':ref['engine'],'entrypoint':manifest['entrypoint'],'files':len(expected)})
    receipts.extend(verify_s5_engines(root,destination))
    return receipts
