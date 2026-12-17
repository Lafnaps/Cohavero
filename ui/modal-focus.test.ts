import test from 'node:test';import assert from 'node:assert/strict';import {containModalTab} from './modal-focus';
test('modal Tab wraps visible endpoints in both directions, leaves middle and browser shortcuts alone',()=>{
  const before=(globalThis as any).getComputedStyle;(globalThis as any).getComputedStyle=()=>({visibility:'visible'});
  try {
    const doc:any={activeElement:null},seen:string[]=[];
    const node=(id:string,visible=true,disabled=false)=>({tabIndex:0,matches:()=>disabled,checkVisibility:()=>visible,focus:()=>{doc.activeElement=id;seen.push(id);}});
    const first=node('first'),middle=node('middle'),last=node('last'),hidden=node('closed-details',false),disabled=node('disabled',true,true);
    const root:any={ownerDocument:doc,querySelectorAll:()=>[first,middle,last,hidden,disabled],focus:()=>seen.push('root')};
    let prevented=false;const event:any={key:'Tab',shiftKey:false,ctrlKey:false,metaKey:false,altKey:false,currentTarget:root,preventDefault:()=>{prevented=true;}};
    doc.activeElement=last;containModalTab(event);assert.equal(doc.activeElement,'first');assert(prevented);
    doc.activeElement=first;prevented=false;containModalTab({...event,shiftKey:true});assert.equal(doc.activeElement,'last');assert(prevented);
    doc.activeElement=middle;prevented=false;containModalTab(event);assert.equal(doc.activeElement,middle);assert.equal(prevented,false);
    for(const modifier of ['ctrlKey','metaKey','altKey']){doc.activeElement=last;containModalTab({...event,[modifier]:true});assert.equal(doc.activeElement,last);}
    assert.deepEqual(seen,['first','last']);
  }finally{(globalThis as any).getComputedStyle=before;}
});
