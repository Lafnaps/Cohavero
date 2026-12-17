import test from 'node:test';
import assert from 'node:assert/strict';
import {archiveSourceSummary} from '../ui/archive-source.ts';
test('text-only Claude archive explains preserved text and missing original/images',()=>{
  const label=archiveSourceSummary({provenance:{sourceHost:'LocalHost'},completeness:{scope:'saved-claude-text-projection',sourceBytesComplete:true,projectionComplete:false}});
  assert.match(label,/Claude · LocalHost/);assert.match(label,/text history saved/);
  assert.match(label,/Images were not included in this export/);assert.match(label,/original log is not part of this bundle/);
  assert.doesNotMatch(label,/original preserved/);
});
