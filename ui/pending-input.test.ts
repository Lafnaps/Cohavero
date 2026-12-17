import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import test from 'node:test';import assert from 'node:assert/strict';import {PendingInputMessage,pendingInput,inputObserved,visiblePendingInputs} from './pending-input';
test('local feedback keeps exact existing input and attachment snapshot without claiming acceptance',()=>{
  const intent={id:'durable',text:'original',attachments:['file']},files=[{id:'file',name:'report.txt'}];const p=pendingInput(intent,'chat-a',files,'sending')!;
  intent.text='new draft';files[0].name='changed draft';assert.equal(p.text,'original');assert.equal(p.attachments[0].name,'report.txt');assert.equal(p.phase,'sending');assert.equal(p.id,'durable');
});
test('only matching canonical user identity in the same chat replaces feedback; text echo never does',()=>{
  const p=pendingInput({id:'durable',text:'same text',attachments:[]},'chat-a',[],'accepted')!;
  assert.equal(inputObserved(p,'chat-b',[{id:'durable',role:'user'}]),false);
  for(const messages of [[{id:'echo',role:'assistant',text:'same text'}],[{id:'durable',role:'assistant'}],[{id:'other',role:'user',text:'same text'}]])assert.equal(visiblePendingInputs({durable:p},'chat-a',messages).length,1);
  assert.equal(visiblePendingInputs({durable:p},'chat-a',[{id:'durable',role:'user'}]).length,0);
  assert.equal(visiblePendingInputs({durable:p},'chat-b',[]).length,0);
});
test('unknown/rejected feedback preserves the durable identity and creates no retry or canonical message',()=>{
  const intent={id:'durable',text:'original',attachments:['file']};for(const phase of ['unknown','rejected'] as const){const p=pendingInput(intent,'chat-a',[],phase)!;assert.equal(p.id,intent.id);assert.equal(p.phase,phase);assert.equal(visiblePendingInputs({durable:p},'chat-a',[]).length,1);}
  const forwarded=pendingInput({...intent,to:'other-agent'},'chat-a',[],'sending')!;
  assert.equal(forwarded.to,'other-agent');assert.equal(inputObserved(forwarded,'chat-a',[{id:'durable',role:'user'}]),false,'Forward feedback is not a canonical message in this conversation');
});
test('PendingInputMessage exposes discard button for unknown cards (normal and legacy) while keeping sending/accepted action-free',()=>{
  const base={id:'unk-1',chatId:'chat-a',text:'unconfirmed text',attachments:[]};
  const unknownHtml=renderToStaticMarkup(React.createElement(PendingInputMessage,{input:{...base,phase:'unknown',error:'lost'},onDiscard:()=>{}}));
  assert.match(unknownHtml,/pending-input-discard/);
  assert.match(unknownHtml,/>Remove<\/button>/);
  const legacyUnknownHtml=renderToStaticMarkup(React.createElement(PendingInputMessage,{input:{...base,phase:'unknown',legacyStorage:true},onDiscard:()=>{}}));
  assert.match(legacyUnknownHtml,/pending-input-discard/);
  assert.match(legacyUnknownHtml,/>Remove from this version<\/button>/);
  for(const phase of ['sending','accepted'] as const){
    const html=renderToStaticMarkup(React.createElement(PendingInputMessage,{input:{...base,phase},onDiscard:()=>{}}));
    assert.doesNotMatch(html,/pending-input-discard/);
  }
});
