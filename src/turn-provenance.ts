/** The legacy dispatcher calls its operational key nativeTurnId. Gemini's ACP
 * contract has no native turn ID. Keep the old key private to the dispatcher;
 * canonical provenance and HTTP must name the exact adapter correlation. */
export function publicTurnProvenance(value:any):any {
  const identity=value?.turnIdentity;
  if(!identity||identity.quality!=='adapter_input_id'||identity.nativeTurnId!==null||
    typeof identity.inputId!=='string'||!identity.inputId||identity.adapterTurnId!=='gemini-'+identity.inputId)return value;
  return {...value,nativeTurnId:null,adapterTurnId:identity.adapterTurnId};
}

/** JSON serialization changes no persisted value, guards, delivery or outcomes. */
export const publicTurnReplacer=(_key:string,value:any)=>publicTurnProvenance(value);
