import test from 'node:test';
import assert from 'node:assert/strict';
import {savedMessageWindow,messageWindowRoute,messageWindowKey,adjacentMessageWindow} from '../ui/message-window.ts';
import {archiveSourceSummary} from '../ui/archive-source.ts';
test('saved reading separates a native visual anchor from SQL position and resolves legacy web IDs',()=>{
  assert.deepEqual(savedMessageWindow({follow:true,position:100}),{direction:'tail',anchor:0});
  assert.deepEqual(savedMessageWindow({follow:false,position:100,anchor:'native:source:12'}),{direction:'around',anchor:1});
  assert.deepEqual(savedMessageWindow({follow:false,position:100,anchor:'event:12'}),{direction:'around',anchor:100});
  const id='00000000-0000-4000-8000-000000000001';
  assert.deepEqual(savedMessageWindow({follow:false,anchor:id,from:1}),{direction:'around',anchorId:id});
  assert(messageWindowRoute('chat',savedMessageWindow({follow:false,anchor:id})).includes('anchorId='+id));
  assert.equal(messageWindowKey({direction:'before',anchor:120}),'["bounded-v1","before",120]');
});
test('adjacent windows retain a half-window overlap including short edge windows',()=>{
  const rows=Array.from({length:120},(_,i)=>({position:i+100}));
  assert.deepEqual(adjacentMessageWindow(rows,'before'),{direction:'before',anchor:160});
  assert.deepEqual(adjacentMessageWindow(rows,'after'),{direction:'after',anchor:159});
  assert.deepEqual(adjacentMessageWindow(rows.slice(0,30),'before'),{direction:'before',anchor:129});
  assert.deepEqual(adjacentMessageWindow(rows.slice(0,30),'after'),{direction:'after',anchor:100});
  assert.equal(adjacentMessageWindow([],'before'),null);
});
test('archive copy is distinguished from native-original preservation and incomplete image projection',()=>{
  assert.equal(archiveSourceSummary({}), '');
  const summary=(completeness:any)=>archiveSourceSummary({provenance:{sourceHost:'FixtureHost'},completeness});
  assert.match(summary({scope:'entire-saved-archive',sourceBytesComplete:true}),/archive copy preserved.*original session was not included/i);
  assert.match(summary({scope:'native-public-text-and-supported-inline-images',sourceBytesComplete:true,inlineImages:2,unsupportedImages:0}),/Claude · FixtureHost · public text and images; original preserved/);
  assert.match(summary({scope:'native-public-text-and-supported-inline-images',sourceBytesComplete:true,unsupportedImages:1}),/some images unavailable.*original preserved/);
});
