export function nativeGroups(messages:any[]) {
  const groups:{rows:any[];progress:boolean;completed:boolean}[]=[];
  for(let i=0;i<messages.length;){
    const row=messages[i];
    if(row.phase!=='commentary'){groups.push({rows:[row],progress:false,completed:false});i++;continue;}
    const rows=[];while(i<messages.length&&messages[i].phase==='commentary')rows.push(messages[i++]);
    // Interrupted/current steps are not hidden under an unrelated later task.
    const next=messages[i];
    groups.push({rows,progress:true,completed:next?.role==='assistant'&&next.phase!=='commentary'});
  }
  return groups;
}
