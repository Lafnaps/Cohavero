import type {DatabaseSync,SQLInputValue} from 'node:sqlite';
import {canonical,fail} from './repository.ts';
export type PageOptions={after?:string;limit?:number};
export type Page<T>={items:T[];hasMore:boolean;nextCursor:string|null};
/** SQL/table/key identifiers are fixed by the repository; only bound values come from callers. */
export function keysetPage<T>(db:DatabaseSync,input:{select:string;where:string;parameters:SQLInputValue[];
  keys:string[];kind:string;scope:unknown;options?:PageOptions;map:(r:any)=>T}):Page<T> {
  const limit=input.options?.limit??100;
  if(!Number.isSafeInteger(limit)||limit<1||limit>200)fail('Limit must be 1..200',400);
  const values=[...input.parameters];let boundary='';
  if(input.options?.after) {
    if(input.options.after.length>16384)fail('Invalid cursor',400);
    let c:any;try{c=JSON.parse(Buffer.from(input.options.after,'base64url').toString('utf8'));}catch{fail('Invalid cursor',400);}
    if(c?.v!==1||c.kind!==input.kind||canonical(c.scope)!==canonical(input.scope)||!Array.isArray(c.key)||c.key.length!==input.keys.length||
      c.key.some((v:unknown)=>typeof v!=='string'&&(typeof v!=='number'||!Number.isSafeInteger(v))))fail('Cursor scope mismatch',400);
    boundary=` AND (${input.keys.join(',')}) > (${input.keys.map(()=>'?').join(',')})`;values.push(...c.key);
  }
  const rows=db.prepare(`${input.select} WHERE (${input.where})${boundary} ORDER BY ${input.keys.join(',')} LIMIT ?`).all(...values,limit+1) as any[];
  const hasMore=rows.length>limit,page=rows.slice(0,limit),last=page.at(-1);
  return {items:page.map(input.map),hasMore,nextCursor:hasMore?Buffer.from(JSON.stringify({v:1,kind:input.kind,scope:input.scope,key:input.keys.map(k=>last[k])})).toString('base64url'):null};
}
