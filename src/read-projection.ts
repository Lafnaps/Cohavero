/** Keep catalog display work interruptible without holding a SQLite read scope
 * across an await. Each item must open its own synchronous input scope. */
export async function cooperativeRead<T,U>(items:readonly T[],project:(item:T,index:number)=>U,closed:()=>boolean=()=>false):Promise<U[]> {
  const result:U[]=[];
  for(let i=0;i<items.length;i++) {
    await new Promise<void>(resolve=>setImmediate(resolve));
    if(closed())throw Object.assign(Error('Display request closed'),{status:499});
    result.push(project(items[i],i));
  }
  return result;
}

/** Bounded synchronous batching for read-only display projections: shares one
 * SQLite read scope within a short wall-clock budget (~8ms), yields back to the
 * event loop between chunks, checks cancellation, and recomposes fresh state
 * after every yield. Pure per-chunk return makes ReadInputs retries idempotent. */
export async function cooperativeReadBatched<T,U>(
  items:readonly T[],
  runScope:(fn:()=>U[])=>U[],
  project:(item:T,index:number)=>U,
  closed:()=>boolean=()=>false,
  budgetMs=8,
):Promise<U[]> {
  const result:U[]=[];
  let index=0;
  while(index<items.length) {
    await new Promise<void>(resolve=>setImmediate(resolve));
    if(closed())throw Object.assign(Error('Display request closed'),{status:499});
    const start=index;
    const deadline=performance.now()+budgetMs;
    const chunk=runScope(()=>{
      const out:U[]=[];
      let i=start;
      while(i<items.length) {
        out.push(project(items[i],i));
        i++;
        if(performance.now()>=deadline)break;
      }
      return out;
    });
    for(const item of chunk)result.push(item);
    index=start+chunk.length;
  }
  return result;
}
