"""Synthetic backup failure injection; never calls the production manager."""
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
import backup
import restore
from backup_storage import ScratchPath


class BackupFailures(unittest.TestCase):
    def setUp(self):
        assert os.environ.get('AW_TEST_ROOT'), 'Use an isolated AW_TEST_ROOT'
        self.base=Path(tempfile.mkdtemp(prefix='audit-python-backup-',dir=os.environ['AW_TEST_ROOT']))
        self.cfg={key:str(self.base/key) for key in ['runtime','work','cache','userRoot','backupRoot','projects','kit']}
        self.cfg['managerPort']=1  # urlopen is replaced, even on failure paths.
        for value in self.cfg.values():
            if isinstance(value,str):Path(value).mkdir()
        self.root=Path(self.cfg['work'])/'backup-exports'/'synthetic-export'
        self.root.mkdir(parents=True)
        with contextlib.closing(sqlite3.connect(self.root/'workspace.sqlite')) as db:
            db.executescript('CREATE TABLE conversations(id TEXT PRIMARY KEY,data TEXT); CREATE TABLE messages(id TEXT,data TEXT); CREATE TABLE attachments(id TEXT,data TEXT);')
            db.execute('insert into conversations values (?,?)',('fixture-chat',json.dumps({'id':'fixture-chat','status':'running','nativeId':'synthetic-native','profile':'mock','engine':'codex'})))
            db.commit()
        for folder in ['source','web']:
            (self.root/folder).mkdir();(self.root/folder/'fixture.txt').write_text('synthetic',encoding='utf-8')
        (self.root/'config.json').write_text(json.dumps(self.cfg),encoding='utf-8')
        self.manifest()
        self.previous={'accepted':True,'completedAt':'2026-01-01T00:00:00Z','archive':'prior-good'}
        self.receipt=Path(self.cfg['runtime'])/'last-backup.json'
        self.receipt.write_text(json.dumps(self.previous),encoding='utf-8')
        self.sentinel=Path(self.cfg['work'])/'backup-exports'/'prior-export';self.sentinel.mkdir()
        (self.sentinel/'keep').write_text('preserve',encoding='utf-8')

    def manifest(self):
        rows=[]
        for file in self.root.rglob('*'):
            if file.is_file() and file.name!='manifest.json':
                rows.append({'path':file.relative_to(self.root).as_posix(),'bytes':file.stat().st_size,'sha256':backup.digest(file)})
        (self.root/'manifest.json').write_text(json.dumps({'version':1,'files':rows}),encoding='utf-8')

    def publish(self):
        response=io.BytesIO(json.dumps({'root':str(self.root)}).encode())
        with patch.object(backup.urllib.request,'urlopen',return_value=response),contextlib.redirect_stdout(io.StringIO()):
            backup.publish(self.cfg)

    def assert_clean_failure(self):
        self.assertFalse(self.root.exists(),'partial export remains')
        self.assertEqual(list(Path(self.cfg['backupRoot']).iterdir()),[],'unverified archive/upload remains')
        cache=Path(self.cfg['cache'])/'backup-restore'
        self.assertFalse(cache.exists() and list(cache.iterdir()),'partial restore remains')
        self.assertEqual(json.loads(self.receipt.read_text()),self.previous)
        self.assertEqual((self.sentinel/'keep').read_text(),'preserve')

    def test_export_validation_failure_is_cleaned(self):
        with patch.object(backup,'verify',side_effect=ValueError('injected validation failure')):
            with self.assertRaisesRegex(ValueError,'injected'):self.publish()
        self.assert_clean_failure()

    def test_zip_write_failure_is_cleaned(self):
        original=zipfile.ZipFile.write
        def fail(z,*args,**kwargs):
            original(z,*args,**kwargs)
            raise OSError('injected zip failure')
        with patch.object(zipfile.ZipFile,'write',fail):
            with self.assertRaisesRegex(OSError,'injected'):self.publish()
        self.assert_clean_failure()

    def test_verification_failure_never_publishes_zip_or_success(self):
        verify=backup.verify
        def fail_second(root):
            if root==self.root:return verify(root)
            raise ValueError('injected restore verification failure')
        with patch.object(backup,'verify',side_effect=fail_second):
            with self.assertRaisesRegex(ValueError,'injected'):self.publish()
        self.assert_clean_failure()

    def test_success_keeps_verified_archive_and_removes_only_scratch(self):
        self.publish()
        receipt=json.loads(self.receipt.read_text())
        self.assertTrue(receipt['accepted']);self.assertTrue(receipt['verificationCacheRemoved'])
        archive=Path(receipt['archive']);self.assertTrue(archive.is_file())
        self.assertEqual(backup.digest(archive),receipt['archiveSha256'])
        self.assertEqual(json.loads(archive.with_suffix('.receipt.json').read_text()),receipt)
        self.assertFalse(self.root.exists());self.assertFalse(Path(receipt['restored']).exists())
        self.assertEqual((self.sentinel/'keep').read_text(),'preserve')

    def make_archive(self):
        file=self.base/'fixture.zip'
        with zipfile.ZipFile(file,'x') as z:
            for member in self.root.rglob('*'):
                if member.is_file():z.write(member,member.relative_to(self.root))
        return file

    def run_restore(self,archive,destination):
        with patch.object(sys,'argv',['restore.py','--archive',str(archive),'--destination',str(destination)]),contextlib.redirect_stdout(io.StringIO()):
            restore.main()

    def test_invalid_restore_removes_new_staging_and_preserves_archive(self):
        (self.root/'web'/'fixture.txt').write_text('changed after manifest',encoding='utf-8')
        archive=self.make_archive();before=backup.digest(archive);destination=self.base/'stage'
        with self.assertRaisesRegex(ValueError,'mismatch'):self.run_restore(archive,destination)
        self.assertFalse(destination.exists(),'failed stage remains')
        self.assertEqual(backup.digest(archive),before)

    def test_preexisting_stage_is_never_changed_or_removed(self):
        archive=self.make_archive();destination=self.base/'existing';destination.mkdir()
        (destination/'keep').write_text('preserve',encoding='utf-8')
        with self.assertRaises(ValueError):self.run_restore(archive,destination)
        self.assertEqual((destination/'keep').read_text(),'preserve')

    def test_successful_restore_is_paused_and_self_contained(self):
        archive=self.make_archive();destination=self.base/'stage';self.run_restore(archive,destination)
        cfg=json.loads((destination/'runtime'/'config.json').read_text())
        self.assertFalse(cfg['dispatcherEnabled']);self.assertFalse(cfg['backupScheduleEnabled'])
        self.assertTrue(Path(cfg['projects']).is_relative_to(destination),'restored config points to original projects')
        self.assertTrue(Path(cfg['kit']).is_relative_to(destination),'restored config points to original RUN kit')
        with contextlib.closing(sqlite3.connect(destination/'runtime'/'workspace.sqlite')) as db:
            chat=json.loads(db.execute('select data from conversations').fetchone()[0])
        self.assertEqual(chat['status'],'paused_by_owner');self.assertTrue(chat['released'])
        self.assertTrue((destination/'restore-receipt.json').is_file())

    def test_prior_archive_is_not_overwritten(self):
        archive=Path(self.cfg['backupRoot'])/(self.root.name+'.zip');archive.write_bytes(b'prior accepted backup')
        with self.assertRaises(FileExistsError):self.publish()
        self.assertEqual(archive.read_bytes(),b'prior accepted backup')
        self.assertEqual(json.loads(self.receipt.read_text()),self.previous)
        self.assertFalse(self.root.exists())

    def test_preexisting_upload_and_restore_are_not_owned_by_retry(self):
        for kind in ['upload','restore']:
            with self.subTest(kind=kind):
                if not self.root.exists():
                    self.setUp()
                if kind=='upload':
                    target=Path(self.cfg['backupRoot'])/(self.root.name+'.upload');target.write_bytes(b'keep')
                else:
                    target=Path(self.cfg['cache'])/'backup-restore'/self.root.name;target.mkdir(parents=True)
                    (target/'keep').write_bytes(b'keep')
                with self.assertRaises(FileExistsError):self.publish()
                self.assertEqual((target if kind=='upload' else target/'keep').read_bytes(),b'keep')
                self.assertEqual(json.loads(self.receipt.read_text()),self.previous)

    def test_unsafe_and_duplicate_members_rejected_without_staging_leak(self):
        for members in [['../escape'],['C:/escape'],['a/../escape'],['file','FILE'],['a','a/b'],['a/b','a'],['a:stream']]:
            with self.subTest(members=members):
                archive=self.base/('unsafe-'+str(len(list(self.base.glob('unsafe-*'))))+'.zip')
                with zipfile.ZipFile(archive,'x') as z:
                    for member in members:z.writestr(member,b'fixture')
                destination=self.base/'unsafe-stage'
                with self.assertRaisesRegex(ValueError,'ZIP'):self.run_restore(archive,destination)
                self.assertFalse(destination.exists())
                self.assertFalse((self.base/'escape').exists())

    def test_cleanup_refuses_replaced_directory(self):
        stage=self.base/'owned';stage.mkdir();owned=ScratchPath(stage,self.base)
        stage.rename(self.base/'original');stage.mkdir();(stage/'keep').write_text('foreign',encoding='utf-8')
        with self.assertRaisesRegex(ValueError,'changed'):owned.remove()
        self.assertEqual((stage/'keep').read_text(),'foreign')

    def test_receipt_write_failure_preserves_prior_success_and_verified_zip(self):
        original=backup.atomic_json
        def fail_last(file,value):
            if file==self.receipt:raise OSError('injected receipt failure')
            original(file,value)
        with patch.object(backup,'atomic_json',side_effect=fail_last):
            with self.assertRaisesRegex(OSError,'injected'):self.publish()
        self.assertEqual(json.loads(self.receipt.read_text()),self.previous)
        archive=Path(self.cfg['backupRoot'])/(self.root.name+'.zip')
        accepted=json.loads(archive.with_suffix('.receipt.json').read_text())
        self.assertEqual(backup.digest(archive),accepted['archiveSha256'])
        self.assertFalse(self.root.exists());self.assertFalse(archive.with_suffix('.upload').exists())


if __name__=='__main__':unittest.main(verbosity=2)
