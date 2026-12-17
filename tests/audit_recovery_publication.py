"""Process interruption across actual guarded rename and candidate startup."""
import json,time,unittest
from pathlib import Path
import audit_maintenance_rollback as fixture
from audit_maintenance_rollback import read,save,until,recovery

class PublicationRecovery(unittest.TestCase):
 def setUp(self):self.t=fixture.Rollback();self.t.setUp()
 def tearDown(self):self.t.tearDown()
 def test_kill_between_renames_recovers_missing_entry_from_sealed_controller(self):
  t=self.t;t.start_worker(gap=True);self.assertFalse(t.code.exists())
  t.wrapper.kill();t.wrapper.wait(timeout=5);t.wait_deadline()
  first=t.tick();self.assertEqual(first['Receipt']['recovery']['state'],'awaiting_start')
  until(lambda:t.health().get('ok'));self.assertEqual(t.health()['version'],'version-1')
  self.assertEqual(t.code.read_bytes(),t.before[str(t.code)])
  self.assertEqual(t.tick()['Receipt']['recovery']['state'],'recovered')
  self.assertEqual(read(t.planwork/'maintenance-result.json')['state'],'running')
  t.accepted('Interrupted exact-handle move; sealed controller restores HTTP without worker replay',dict(first=first))
 def test_missing_receipt_after_healthy_publication_is_observed_not_rolled_back(self):
  t=self.t;spec=read(t.spec);spec['deadlineSeconds']=15;save(t.spec,spec)
  t.start_worker();until(lambda:t.original.poll() is not None)
  recovery.publish(t.plan,t.sha);newer=t.launch();until(lambda:t.health().get('ok'))
  until(lambda:read(Path(t.cfg['runtime'])/'manager-process.json')['state']=='healthy')
  self.assertEqual(t.health()['version'],'version-2');t.wrapper.kill();t.wrapper.wait(timeout=5)
  t.wait_deadline=lambda:until(lambda:time.time()>read(t.planwork/'recovery-state.json')['deadline']+.05,18)
  t.wait_deadline();first=t.tick()
  self.assertEqual(first['Receipt']['recovery']['state'],'installed_unconfirmed');self.assertEqual(first['Starts'],[])
  self.assertIsNone(newer.poll());self.assertEqual(t.code.read_bytes(),t.candidate.read_bytes())
  self.assertEqual(read(t.planwork/'maintenance-result.json')['state'],'running')
  self.assertTrue((Path(t.cfg['runtime'])/'maintenance-recovery.json').exists())
  second=t.tick();self.assertEqual(second['Receipt']['recovery']['state'],'installed_unconfirmed');self.assertEqual(second['Starts'],[])
  t.accepted('Healthy candidate with unknown worker outcome retained; no replay or invented success',dict(first=first,second=second))
 def test_identity_metadata_mismatch_does_not_confirm_a_live_candidate(self):
  t=self.t;previous=dict(guardian=dict(pid=-1,created='0'),generation='different')
  until(lambda:read(Path(t.cfg['runtime'])/'manager-process.json')['state']=='healthy')
  self.assertTrue(recovery.replacement_healthy(t.cfg,'manager',previous))
  file=Path(t.cfg['runtime'])/'manager-process.json';meta=read(file);meta['guardianCreated']='1';save(file,meta)
  self.assertFalse(recovery.replacement_healthy(t.cfg,'manager',previous));self.assertTrue(t.health()['ok'])
  t.accepted('HTTP alone cannot confirm a mismatched replacement generation')

if __name__=='__main__':unittest.main()
