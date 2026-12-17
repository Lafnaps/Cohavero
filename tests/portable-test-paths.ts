import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/** Portable fixture/evidence location; never borrow an author's machine paths. */
export function portableTestPath(relative:string) {
  const root=path.resolve(process.env.AW_TEST_ROOT || path.join(os.tmpdir(),'cohavero-tests'));
  const file=path.resolve(root,relative), within=path.relative(root,file);
  if(!within || within.startsWith('..') || path.isAbsolute(within))throw Error('Expected a relative fixture path');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  return file;
}

/** Optional installed/native tests require an explicit test configuration. */
export function portableTestConfig() {
  const file=process.env.AW_TEST_CONFIG;
  if(!file || !path.isAbsolute(file))throw Error('Set AW_TEST_CONFIG to an explicit isolated test config');
  return file;
}
