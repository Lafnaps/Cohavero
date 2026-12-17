"""Kill-test harness: block after one real ZIP write, in a private fixture only."""
from pathlib import Path
import os,sys,zipfile
assert os.environ.get('AW_TEST_ROOT')
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
import backup
write=zipfile.ZipFile.write
def pause(z,*args,**kwargs):
    write(z,*args,**kwargs)
    print('AUDIT_ZIP_READY',flush=True)
    sys.stdin.readline()
    raise RuntimeError('Harness must be terminated by its owning test')
zipfile.ZipFile.write=pause
backup.main()
