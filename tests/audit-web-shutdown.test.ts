import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {loopback} from '../src/web-shutdown.ts';

test('web maintenance permits only exact loopback addresses', () => {
  for (const v of ['127.0.0.1','::1','::ffff:127.0.0.1']) assert(loopback(v));
  for (const v of ['192.0.2.11','127.0.0.1.attacker','::ffff:192.168.1.1','0.0.0.0',undefined]) assert(!loopback(v));
});

test('web shutdown exits actual private Windows guardian and node after SSE drain', {skip:process.platform!=='win32'}, async () => {
  const {stdout}=await promisify(execFile)(process.execPath,['--import','tsx','tests/web-shutdown-fixture.ts'],{windowsHide:true,timeout:25000});
  const proof=JSON.parse(stdout);
  assert(proof.accepted);assert.equal(proof.cloudCalls,0);assert.equal(proof.checks.length,6);
  assert.equal(proof.guardianExit,0);
});
