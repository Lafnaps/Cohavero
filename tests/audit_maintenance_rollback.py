"""Actual private service, guardian, wrapper and immutable recovery controller."""
import hashlib,json,os,shutil,socket,subprocess,sys,tempfile,time,unittest
from pathlib import Path
import urllib.request

REPO=Path(__file__).resolve().parent.parent
sys.path.insert(0,str(REPO/'scripts'))
import maintenance_recovery as recovery
from recovery_process import exact

ROOT=Path(os.environ['AW_TEST_ROOT']);ROOT.mkdir(parents=True,exist_ok=True)
NODE=Path(os.environ.get('AW_TEST_NODE') or shutil.which('node') or 'node')
PYTHON=Path(sys.executable);PWSH=Path(os.environ.get('AW_TEST_POWERSHELL') or shutil.which('pwsh') or 'pwsh')
def freeport():
    with socket.socket() as s:s.bind(('127.0.0.1',0));return s.getsockname()[1]
def until(check,seconds=12):
    end=time.monotonic()+seconds
    while time.monotonic()<end:
        try:
            if check():return
        except (OSError,ValueError,KeyError):pass
        time.sleep(.06)
    raise AssertionError('Private rollback deadline')
def read(p):return json.loads(Path(p).read_text(encoding='utf-8-sig'))
def save(p,v):Path(p).write_text(json.dumps(v),encoding='utf8')

class Rollback(unittest.TestCase):
    def setUp(self):
        self.root=Path(tempfile.mkdtemp(prefix='rollback-',dir=ROOT));self.children=[];self.logs=[]
        self.source=self.root/'source';self.scripts=self.source/'scripts';self.scripts.mkdir(parents=True)
        self.config=self.root/'config.json'
        self.cfg=dict(testMode=True,node=str(NODE),python=str(PYTHON),powershell=str(PWSH),host='127.0.0.1',
            managerPort=freeport(),port=freeport(),_testRecoverySource=str(self.source),
            _testSupervision=dict(interval=.1,timeout=.1,startup=10,failures=20,backoff=.1,maxBackoff=.5,stable=1))
        for key in ('runtime','work','cache','projects','userRoot','kit','assets'):
            p=self.root/key;p.mkdir();self.cfg[key]=str(p)
        for name in ('guardian.py','supervision.py','maintenance_recovery.py','maintenance_recovery_validation.py','recovery_process.py','guarded_publication.py','Recover-WorkspaceServices.ps1','Workspace.Files.ps1','Workspace.Recovery.ps1','Workspace.Generations.ps1','Test-WorkspaceGeneration.ps1','scheduled_entry.py','bootstrap.mjs'):
            shutil.copyfile(REPO/'scripts'/name,self.scripts/name)
        (self.source/'src').mkdir();shutil.copyfile(REPO/'tests'/'maintenance-rollback-service.mjs',self.source/'src'/'manager.ts')
        # The Node loader requires tsx; the test links dependencies, never a runtime/profile.
        subprocess.run([str(NODE),'-e',"require('fs').symlinkSync(process.argv[1],process.argv[2],'junction')",str(REPO/'node_modules'),str(self.source/'node_modules')],check=True,creationflags=subprocess.CREATE_NO_WINDOW)
        save(self.config,self.cfg)
        self.planwork=Path(self.cfg['work'])/'intent';self.planwork.mkdir()
        self.asset=Path(self.cfg['assets'])/'index.html';self.asset.write_text('before asset')
        self.code=self.source/'src'/'manager.ts'
        self.candidate=self.planwork/'candidate.ts';self.candidate.write_text(self.code.read_text().replace("'version-1'","'version-2'"))
        self.candidate_asset=self.planwork/'candidate.html';self.candidate_asset.write_text('after asset')
        self.spec=self.planwork/'spec.json'
        protected=[self.scripts/n for n in ('guardian.py','supervision.py','bootstrap.mjs')]+[NODE,PYTHON,PYTHON.with_name('pythonw.exe')]
        save(self.spec,dict(config=str(self.config),work=str(self.planwork),key='private-rollback',deadlineSeconds=2,roles=['manager'],rollbackCompatible=True,
            files=[dict(path=str(self.code),candidate=str(self.candidate)),dict(path=str(self.asset),candidate=str(self.candidate_asset))],
            protected=[dict(path=str(p),sha256=recovery.digest(p)) for p in protected]))
        command=". $args[0];. $args[1];New-WorkspaceRecoveryController -Runtime $args[2] -Scripts $args[3]"
        # Use a local .ps1 to keep argument boundaries, including spaces, unchanged.
        cap=self.root/'capsule.ps1';cap.write_text('param($Scripts,$Runtime)\n. (Join-Path $Scripts "Workspace.Files.ps1")\n. (Join-Path $Scripts "Workspace.Recovery.ps1")\nNew-WorkspaceRecoveryController -Runtime $Runtime -Scripts $Scripts\n')
        self.controller=Path(self.ps(cap,'-Scripts',str(self.scripts),'-Runtime',self.cfg['runtime']).stdout.strip())
        spec=read(self.spec);spec['controller']=str(self.controller);save(self.spec,spec)
        self.before={str(self.code):self.code.read_bytes(),str(self.asset):self.asset.read_bytes(),str(self.config):self.config.read_bytes()}
        self.original=self.launch()
        until(lambda:self.health().get('ok'))

    def ps(self,file,*args,timeout=15):
        return subprocess.run([str(PWSH),'-NoProfile','-NonInteractive','-File',str(file),*args],capture_output=True,text=True,encoding='utf8',timeout=timeout,creationflags=subprocess.CREATE_NO_WINDOW,check=True)

    def launch(self):
        log=(self.root/f'guardian-{len(self.children)}.log').open('wb');self.logs.append(log)
        p=subprocess.Popen([str(PYTHON),'-B',str(self.scripts/'guardian.py'),'--config',str(self.config),'--role','manager'],stdout=log,stderr=subprocess.STDOUT,creationflags=subprocess.CREATE_NO_WINDOW)
        self.children.append(p);return p

    def health(self):
        with urllib.request.urlopen(f'http://127.0.0.1:{self.cfg["managerPort"]}/api/health',timeout=.3) as r:return json.load(r)

    def start_worker(self,partial=False,stop=True,gap=False):
        prepared=recovery.prepare(self.spec);self.plan=Path(prepared['plan']);self.sha=prepared['sha256']
        worker=self.planwork/'worker.py'
        body='import sys,time,http.client\nfrom pathlib import Path\n'
        body+=f'sys.path.insert(0,{str(self.controller)!r})\nimport maintenance_recovery as recovery\n'
        if stop:
            body+=f'c=http.client.HTTPConnection("127.0.0.1",{self.cfg["managerPort"]},timeout=3)\nc.request("POST","/internal/shutdown",body="{{}}")\nr=c.getresponse()\nassert r.status==200\nr.read();c.close()\n'
            body+='Path(__file__).with_name("stop-accepted").touch()\n'
        body+='Path(__file__).with_name("worker-ready").touch()\n'
        if partial or gap:
            body+=f'plan=recovery.obj({str(self.plan)!r})\n'
            body+='while recovery.exact(plan["roles"]["manager"]["guardian"]):time.sleep(.02)\n'
            if gap:
                body+='import guarded_publication as pub\noriginal=pub.rename_handle\ndef pause_after_move(k,h,target):\n original(k,h,target)\n if str(target).endswith(".old"):\n  Path(__file__).with_name("partial-published").touch()\n  time.sleep(90)\npub.rename_handle=pause_after_move\n'
            else:
                body+='original=recovery.replace_known\ndef pause_after_first(*args):\n original(*args)\n Path(__file__).with_name("partial-published").touch()\n time.sleep(90)\nrecovery.replace_known=pause_after_first\n'
            body+=f'recovery.publish({str(self.plan)!r},{self.sha!r})\n'
        body+='time.sleep(90)\n';worker.write_text(body,encoding='utf8')
        launch=self.planwork/'maintenance-launch.json'
        self.ps(REPO/'tests'/'maintenance-launch-fixture.ps1','-Script',str(worker),'-WorkDirectory',str(self.planwork),'-Key','private-rollback','-Config',str(self.config),'-RecoveryPlan',str(self.plan))
        self.assertEqual(read(launch)['recoveryPlanSha256'],self.sha)
        log=(self.root/'wrapper.log').open('wb');self.logs.append(log)
        self.wrapper=subprocess.Popen([str(PWSH),'-NoProfile','-NonInteractive','-File',str(REPO/'scripts'/'Invoke-WorkspaceMaintenance.ps1'),'-LaunchFile',str(launch)],stdout=log,stderr=subprocess.STDOUT,creationflags=subprocess.CREATE_NO_WINDOW)
        self.children.append(self.wrapper)
        until(lambda:(self.planwork/'worker-ready').exists())
        if partial or gap:until(lambda:(self.planwork/'partial-published').exists())

    def tick(self,case='start'):
        result=self.ps(REPO/'tests'/'recovery-tick-fixture.ps1','-Config',str(self.config),'-Scripts',str(self.scripts),'-Controller',str(self.controller),'-OnlyRole','manager','-Case',case,'-RealPrivateProcess')
        return json.loads(result.stdout)

    def wait_deadline(self):
        until(lambda:time.time()>read(self.planwork/'recovery-state.json')['deadline']+.05,5)

    def accepted(self,scenario,extra=None):
        save(self.root/'proof.json',dict(accepted=True,scenario=scenario,cloudCalls=0,realTasks=0,productionApplied=False,**(extra or {})))

    def test_m01_dead_wrapper_recovers_without_replaying_script(self):
        self.start_worker();self.wrapper.kill();self.wrapper.wait(timeout=5);self.wait_deadline()
        first=self.tick();self.assertEqual(first['Receipt']['recovery']['state'],'awaiting_start')
        until(lambda:self.health().get('ok'))
        self.assertEqual(self.health()['version'],'version-1')
        second=self.tick();self.assertEqual(second['Receipt']['recovery']['state'],'recovered')
        self.assertEqual(read(self.planwork/'maintenance-result.json')['state'],'running')
        self.assertEqual(self.config.read_bytes(),self.before[str(self.config)])
        self.accepted('M01 wrapper killed after accepted stop',dict(first=first,second=second,unknownWorkerRetained=True))

    def test_m02_hung_stop_deadline_terminates_only_captured_tree(self):
        self.original.kill();self.original.wait(timeout=5)
        self.cfg['hangStop']=True;save(self.config,self.cfg);self.original=self.launch();until(lambda:self.health().get('ok'))
        self.start_worker();self.wait_deadline()
        captured=read(self.plan)['roles']['manager'];self.assertTrue(exact(captured['guardian']))
        first=self.tick();self.assertEqual(first['Receipt']['recovery']['state'],'awaiting_start')
        self.assertFalse(exact(captured['guardian']));self.assertFalse(exact(captured['child']))
        until(lambda:self.health().get('ok'));second=self.tick()
        self.assertEqual(second['Receipt']['recovery']['state'],'recovered')
        self.assertIsNotNone(self.wrapper.poll())
        self.accepted('M02 accepted stop never exits; deadline recovers HTTP',dict(first=first,second=second))

    def test_partial_publication_rolls_back_from_immutable_capsule(self):
        self.start_worker(partial=True)
        self.assertNotEqual(self.code.read_bytes(),self.before[str(self.code)])
        self.assertEqual(self.asset.read_bytes(),self.before[str(self.asset)])
        # Simulate broken publishing-side helper; the scheduler still runs its sealed copy.
        (self.scripts/'maintenance_recovery.py').write_text('raise RuntimeError("partial publication")')
        self.wait_deadline();first=self.tick();self.assertEqual(first['Receipt']['recovery']['state'],'awaiting_start')
        until(lambda:self.health().get('ok'));self.assertEqual(self.health()['version'],'version-1')
        for p in (self.code,self.asset):self.assertEqual(p.read_bytes(),self.before[str(p)])
        self.assertEqual(self.tick()['Receipt']['recovery']['state'],'recovered')
        self.accepted('I01 interrupted multi-file publication; stable capsule restores before images',dict(first=first))

    def test_new_owner_source_is_preserved_and_not_started(self):
        self.start_worker();self.wrapper.kill();self.wrapper.wait(timeout=5)
        self.code.write_text('new owner source');self.wait_deadline();result=self.tick()
        self.assertEqual(result['Receipt']['recovery']['state'],'blocked');self.assertEqual(result['Starts'],[])
        self.assertEqual(self.code.read_text(),'new owner source')
        self.accepted('Owner source change blocks rollback and start',dict(result=result))

    def test_new_owner_config_is_preserved(self):
        self.start_worker();self.wrapper.kill();self.wrapper.wait(timeout=5);self.wait_deadline()
        cfg=read(self.config);cfg['ownerDecision']='new value';save(self.config,cfg)
        result=self.tick();self.assertEqual(result['Receipt']['recovery']['state'],'unknown');self.assertEqual(result['Starts'],[])
        self.assertEqual(read(self.config)['ownerDecision'],'new value')
        self.accepted('Owner configuration change blocks recovery without overwrite',dict(result=result))

    def test_no_stop_ack_never_terminates_a_healthy_service(self):
        self.start_worker(stop=False);self.wait_deadline();result=self.tick()
        self.assertEqual(result['Receipt']['recovery']['state'],'blocked');self.assertEqual(result['Starts'],[])
        self.assertTrue(self.health()['ok']);self.assertIsNone(self.original.poll())
        self.accepted('Unaccepted stop preserves the exact healthy generation',dict(result=result))

    def test_deadline_does_not_restart_services_prematurely(self):
        spec=read(self.spec);spec['deadlineSeconds']=15;save(self.spec,spec)
        self.start_worker();result=self.tick()
        self.assertEqual(result['Receipt']['recovery']['state'],'waiting_deadline');self.assertEqual(result['Starts'],[])
        self.assertIsNone(self.wrapper.poll())
        self.accepted('No compensation before the immutable deadline',dict(result=result))

    def test_changed_startup_dependency_is_preserved(self):
        self.start_worker();self.wrapper.kill();self.wrapper.wait(timeout=5);self.wait_deadline()
        dep=self.scripts/'guardian.py';dep.write_text('new owner guardian')
        result=self.tick();self.assertEqual(result['Receipt']['recovery']['state'],'unknown');self.assertEqual(result['Starts'],[])
        self.assertEqual(dep.read_text(),'new owner guardian')
        self.accepted('Unchanged startup closure is sealed; new owner dependency preserved',dict(result=result))

    def test_corrupt_rollback_image_is_not_used(self):
        self.start_worker();self.wrapper.kill();self.wrapper.wait(timeout=5);self.wait_deadline()
        backup=Path(read(self.plan)['files'][0]['before']);backup.write_text('corrupt backup')
        result=self.tick();self.assertEqual(result['Receipt']['recovery']['state'],'blocked');self.assertEqual(result['Starts'],[])
        self.assertEqual(self.code.read_bytes(),self.before[str(self.code)])
        self.accepted('Corrupt backup cannot be installed',dict(result=result))

    def test_owner_disabled_task_blocks_start(self):
        self.start_worker();self.wrapper.kill();self.wrapper.wait(timeout=5);self.wait_deadline()
        result=self.tick('disabled');self.assertEqual(result['Receipt']['recovery']['state'],'owner_task_changed');self.assertEqual(result['Starts'],[])
        self.accepted('Disabled owner task retained during compensation',dict(result=result))

    def test_new_process_generation_is_preserved(self):
        self.start_worker();self.wrapper.kill();self.wrapper.wait(timeout=5)
        until(lambda:self.original.poll() is not None)
        # Explicit external owner launch, not an unsolicited Scheduler retry.
        pointer=Path(self.cfg['runtime'])/'maintenance-recovery.json';saved=pointer.read_bytes();pointer.unlink()
        try:newer=self.launch();until(lambda:self.health().get('ok'))
        finally:pointer.write_bytes(saved)
        self.wait_deadline()
        result=self.tick();self.assertEqual(result['Receipt']['recovery']['state'],'blocked');self.assertEqual(result['Starts'],[])
        self.assertIsNone(newer.poll());self.assertTrue(self.health()['ok'])
        self.accepted('New process generation remains alive',dict(result=result))

    def test_complete_receipt_with_pointer_remaining_is_reconciled_once(self):
        spec=read(self.spec);spec['deadlineSeconds']=15;save(self.spec,spec)
        self.start_worker();until(lambda:self.original.poll() is not None)
        recovery.publish(self.plan,self.sha)
        newer=self.launch();until(lambda:self.health().get('ok'));self.assertEqual(self.health()['version'],'version-2')
        p=Path(self.cfg['runtime'])/'maintenance-recovery.json';reference=p.read_bytes()
        self.assertEqual(recovery.complete(self.plan,self.sha)['state'],'completed')
        # Crash window after final receipt but before removal of its own pointer.
        p.write_bytes(reference);result=self.tick()
        self.assertEqual(result['Receipt']['recovery']['state'],'completed');self.assertEqual(result['Starts'],[])
        self.assertFalse(p.exists());self.assertIsNone(newer.poll())
        self.assertEqual(self.code.read_bytes(),self.candidate.read_bytes())
        self.accepted('Confirmed update and terminal receipt crash window; no replay',dict(result=result))

    def tearDown(self):
        for p in self.children:
            if p.poll() is None:p.kill()
            p.wait(timeout=6)
        owned=Path(self.cfg['runtime'])/'fixture-owned.jsonl'
        if owned.exists():
            for line in owned.read_text().splitlines():
                item=json.loads(line)
                try:exact(dict(pid=item['Pid'],created=item['Created'],exe=str(PYTHON.with_name('pythonw.exe'))),stop=True)
                except recovery.IdentityChanged:pass
        for f in self.logs:f.close()

if __name__=='__main__':unittest.main()
