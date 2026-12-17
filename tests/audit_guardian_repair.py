"""Live private guardian repairs; no profiles, devices or real Scheduler."""
import json,os,subprocess,sys,time,unittest
from pathlib import Path
import audit_maintenance_rollback as fixture
from audit_maintenance_rollback import read,save,until,NODE
sys.path.insert(0,str(Path(__file__).resolve().parent.parent/'scripts'))
from recovery_process import exact,identity
from supervision import maintenance_holds

class Repair(unittest.TestCase):
 def setUp(self):self.t=fixture.Rollback();self.t.setUp()
 def tearDown(self):self.t.tearDown()
 def metadata(self):return read(Path(self.t.cfg['runtime'])/'manager-process.json')
 def stop_guardian(self):self.t.original.kill();self.t.original.wait(timeout=5)
 def launch_bad_node(self):
  self.stop_guardian();self.t.cfg['node']=str(self.t.root/'missing-node.exe');save(self.t.config,self.t.cfg);g=self.t.launch()
  until(lambda:self.metadata().get('reason')=='launch_error');return g
 def test_config_fixed_after_missing_binary_is_used_by_same_guardian(self):
  g=self.launch_bad_node();self.t.cfg['node']=str(NODE);save(self.t.config,self.t.cfg)
  until(lambda:self.t.health().get('ok'));self.assertEqual(self.metadata()['guardianPid'],g.pid);self.assertIsNone(g.poll())
 def test_invalid_config_during_retry_waits_then_recovers_without_new_guardian(self):
  g=self.launch_bad_node();self.t.config.write_text('{partial')
  until(lambda:self.metadata().get('reason')=='configuration_unavailable')
  self.t.cfg['node']=str(NODE);save(self.t.config,self.t.cfg)
  until(lambda:self.t.health().get('ok'));self.assertEqual(self.metadata()['guardianPid'],g.pid)
 def test_runtime_move_does_not_escape_lease_and_restoring_config_recovers(self):
  g=self.launch_bad_node();moved=self.t.root/'other-runtime';moved.mkdir();cfg=dict(self.t.cfg,runtime=str(moved),node=str(NODE));save(self.t.config,cfg)
  until(lambda:self.metadata().get('reason')=='configuration_unavailable');self.assertEqual(list(moved.iterdir()),[])
  self.t.cfg['node']=str(NODE);save(self.t.config,self.t.cfg);until(lambda:self.t.health().get('ok'));self.assertEqual(self.metadata()['guardianPid'],g.pid)
 def test_missing_application_dependency_recovers_after_file_repair(self):
  self.stop_guardian();dependency=self.t.source/'src'/'late-dependency.mjs';entry=self.t.source/'src'/'manager.ts'
  entry.write_text("import './late-dependency.mjs';\n"+entry.read_text());g=self.t.launch()
  until(lambda:self.metadata().get('restarts',0)>=2)
  dependency.write_text('export const ready = true;')
  until(lambda:self.t.health().get('ok'));self.assertEqual(self.metadata()['guardianPid'],g.pid)
 def test_healthy_child_is_not_killed_to_reload_owner_configuration(self):
  before=self.metadata();changed=dict(self.t.cfg,node=str(self.t.root/'missing-node.exe'));save(self.t.config,changed)
  time.sleep(.4);self.assertTrue(self.t.health()['ok']);self.assertEqual(self.metadata()['pid'],before['pid'])
 def test_armed_intent_blocks_unsolicited_scheduler_retry_without_overwriting_metadata(self):
  self.t.start_worker();until(lambda:self.t.original.poll() is not None)
  before=(Path(self.t.cfg['runtime'])/'manager-process.json').read_bytes();candidate=self.t.launch();candidate.wait(timeout=5)
  self.assertEqual(candidate.returncode,0);self.assertEqual((Path(self.t.cfg['runtime'])/'manager-process.json').read_bytes(),before)
  self.assertTrue(maintenance_holds(self.t.cfg['runtime'],'manager'))
  self.assertFalse(maintenance_holds(self.t.cfg['runtime'],'web'))
 def test_child_crash_during_armed_intent_is_not_restarted_before_compensation(self):
  self.t.start_worker(stop=False);captured=read(self.t.plan)['roles']['manager'];exact(captured['child'],stop=True)
  until(lambda:self.t.original.poll() is not None)
  self.t.wait_deadline();first=self.t.tick();self.assertEqual(first['Receipt']['recovery']['state'],'awaiting_start')
  until(lambda:self.t.health().get('ok'));self.assertEqual(self.t.tick()['Receipt']['recovery']['state'],'recovered')

if __name__=='__main__':unittest.main()
