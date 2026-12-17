import assert from 'node:assert/strict';
import test from 'node:test';
import {progressHeading} from './progress-presentation';

test('progress heading is not repeated above the same formatted answer',()=>{
  assert.equal(progressHeading('Verification completed','**Verification completed**'), '');
  assert.equal(progressHeading('Result','Result received and saved.'), '');
  assert.equal(progressHeading('Step 2','Connection verified.'), 'Step 2');
  assert.equal(progressHeading(undefined,'Entry body only.'), '');
});
