import json,os,sys,tempfile,unittest,uuid,subprocess
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
import backup_recovery as recovery

class Recovery(unittest.TestCase):
    def setUp(self):
        assert os.environ.get('AW_TEST_ROOT')
        self.base=Path(tempfile.mkdtemp(prefix='recovery-unit-',dir=os.environ['AW_TEST_ROOT']))
        self.cfg={k:str(self.base/k) for k in ['runtime','work','cache','backupRoot']}
        for value in self.cfg.values():Path(value).mkdir()
        self.root=Path(self.cfg['work'])/'backup-exports'/'owned';self.root.mkdir(parents=True)
        (self.root/'fixture').write_text('disposable',encoding='utf-8')
        self.owner={'id':str(uuid.uuid4()),'pid':os.getpid()}
        self.attempt=recovery.Attempt(self.cfg,self.owner,self.root)
        self.upload=Path(self.cfg['backupRoot'])/'owned.upload';self.upload.write_text('partial',encoding='utf-8');self.attempt.add('upload',self.upload)
        self.restore=Path(self.cfg['cache'])/'backup-restore'/'owned';self.restore.mkdir(parents=True);self.attempt.add('restore',self.restore)

    def save(self):self.attempt.file.write_text(json.dumps(self.attempt.record),encoding='utf-8')
    def recover_dead(self):
        with patch.object(recovery,'alive',return_value=False):return recovery.recover(self.cfg)

    def test_alive_probe_preserves_current_and_recognizes_a_real_exited_child(self):
        self.assertTrue(recovery.alive(os.getpid()));self.assertTrue(recovery.alive(None));self.assertTrue(recovery.alive(0))
        child=subprocess.Popen([sys.executable,'-c','pass'],creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0));child.wait()
        self.assertFalse(recovery.alive(child.pid))

    def test_live_publisher_is_not_reclaimed(self):
        result=recovery.recover(self.cfg);self.assertEqual(result['recovered'],[]);self.assertTrue(self.root.exists());self.assertTrue(self.upload.exists())

    def test_live_exporter_is_not_reclaimed_even_after_publisher_dies(self):
        self.attempt.record.update(exporting=True,exporterPid=os.getpid(),publisherPid=999999);self.save()
        with patch.object(recovery,'alive',side_effect=lambda pid:pid==os.getpid()):result=recovery.recover(self.cfg)
        self.assertEqual(result['recovered'],[]);self.assertTrue(self.root.exists())

    def test_dead_attempt_only_reclaims_journaled_scratch(self):
        legacy=self.root.parent/'legacy';legacy.mkdir();(legacy/'keep').write_text('keep')
        final=Path(self.cfg['backupRoot'])/'owned.zip';final.write_text('verified')
        untracked=Path(self.cfg['backupRoot'])/'untracked.upload';untracked.write_text('unknown')
        result=self.recover_dead();self.assertEqual(result['recovered'],[self.owner['id']]);self.assertFalse(self.root.exists());self.assertFalse(self.upload.exists());self.assertFalse(self.restore.exists())
        self.assertEqual((legacy/'keep').read_text(),'keep');self.assertEqual(final.read_text(),'verified');self.assertEqual(untracked.read_text(),'unknown')

    def test_replaced_export_preserves_all_resources_and_receipt(self):
        self.root.rename(self.root.with_name('moved'));self.root.mkdir();(self.root/'keep').write_text('new owner')
        result=self.recover_dead();self.assertEqual(result['recovered'],[]);self.assertEqual(len(result['retained']),1)
        self.assertTrue(self.upload.exists());self.assertTrue(self.restore.exists());self.assertEqual((self.root/'keep').read_text(),'new owner');self.assertTrue(self.attempt.file.exists())

    def test_final_zip_and_outside_paths_cannot_be_claimed_as_upload(self):
        final=Path(self.cfg['backupRoot'])/'owned.zip';final.write_text('verified')
        self.attempt.record['resources']['upload']=recovery.identity(final);self.save()
        result=self.recover_dead();self.assertEqual(result['recovered'],[]);self.assertTrue(final.exists());self.assertTrue(self.root.exists())

    def test_unknown_and_malformed_journals_do_not_break_new_backup(self):
        directory=self.attempt.file.parent
        (directory/'unknown.json').write_text('null');(directory/'broken.json').write_text('{')
        result=recovery.recover(self.cfg);self.assertEqual(result['recovered'],[]);self.assertTrue(self.root.exists());self.assertTrue((directory/'unknown.json').exists())

if __name__=='__main__':unittest.main(verbosity=2)
