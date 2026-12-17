import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {boundGeminiSettings,geminiSavedReceipt,geminiSessionAck} from '../ui/gemini-state.ts';
// Synthetic HTTP 200 receipt matching manager response schema, not a UI-generated echo.
const captured=JSON.parse(readFileSync(new URL('./fixtures/gemini-cli-settings-receipt-e3e8.json',import.meta.url),'utf8'));
const request=captured.body.gemini,response=captured.response;
const chat={id:captured.path.split('/')[3],engine:'gemini',profile:request.profile,nativeId:request.nativeSessionId};
const before={revision:request.expectedRevision},changes={modelSelection:request.modelSelection};
test('actual manager canonical kind/id receipt accepts exact request without echoing catalog authorization revision',()=>{
  assert.equal(captured.status,200);assert.equal(typeof request.modelSelection.catalogRevision,'string');
  assert.deepEqual(Object.keys(response.geminiSettings.requested.modelSelection).sort(),['id','kind']);
  assert(boundGeminiSettings(chat,response.geminiSettings));
  assert(geminiSavedReceipt(chat,before,response,changes));
  assert.deepEqual(geminiSessionAck(chat,response.geminiSettings),{model:null,effort:null,variant:null});
});
test('actual receipt cannot bypass profile/native/chat/settings revision or semantic selection guards',()=>{
  for(const patch of [{profile:'foreign'},{conversationId:'foreign'},{nativeSessionId:'foreign'},{executionHostId:'foreign'},{revision:before.revision},
    {requested:{...response.geminiSettings.requested,model:'guessed-family'}},
    {requested:{...response.geminiSettings.requested,modelSelection:{kind:'cli_variant',id:'another'}}},
    {requested:{...response.geminiSettings.requested,modelSelection:{kind:'wrong',id:request.modelSelection.id}}}]){
    assert.equal(geminiSavedReceipt(chat,before,{...response,geminiSettings:{...response.geminiSettings,...patch}},changes),null);
  }
  assert.equal(geminiSavedReceipt(chat,before,{...response,ok:false},changes),null);
  assert.equal(geminiSavedReceipt(chat,before,{...response,applies:'started'},changes),null);
});
