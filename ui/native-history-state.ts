// A page cursor belongs to one native file snapshot. Never combine it with rows
// from a replacement file, even when the chat and native session IDs stay equal.
export function mergeNativePage(current:any,page:any,older=false,refresh=false) {
  const a=current.snapshot,b=page.snapshot;
  const continuous=!!a && !!b && a.source===b.source && b.size>=a.size &&
    (b.size!==a.size || b.stamp===a.stamp) &&
    page.messages.some((m:any)=>current.messages.some((old:any)=>old.id===m.id));
  const keep=older || (refresh && current.paged && continuous);
  return {
    ...page,ready:true,paged:!!keep,
    warning:keep ? [...new Set([current.warning,page.warning].filter(Boolean))].join('\n') : page.warning,
    ...(older && a ? {snapshot:a} : {}),
    ...(refresh && keep ? {cursor:current.cursor,hasMore:current.hasMore} : {}),
    messages:keep
      ? [...new Map([...current.messages,...page.messages].map((m:any)=>[m.id,m])).values()].sort((x:any,y:any)=>(x.position||0)-(y.position||0))
      : page.messages,
  };
}
