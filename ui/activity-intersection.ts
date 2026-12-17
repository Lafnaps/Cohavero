// One observer for rotating indicators; no timer or per-frame callback.
type Subscription={changed:(visible:boolean)=>void};
const listeners=new Map<Element,Subscription>();
let observer:IntersectionObserver | undefined;
const pending:{source:IntersectionObserver;entry:IntersectionObserverEntry;subscription:Subscription | undefined}[]=[];
let delivering=false;

function deliver(source:IntersectionObserver,entries:IntersectionObserverEntry[]) {
  if(source!==observer)return;
  // Bind the entire batch before calling subscribers: a callback can replace a
  // subscription for a later entry. Nested drains append in delivery order.
  for(const entry of entries)pending.push({source,entry,subscription:listeners.get(entry.target)});
  if(delivering)return;
  delivering=true;
  try {
    for(let i=0;i<pending.length;i++) {
      const {source,entry,subscription}=pending[i];
      if(source===observer && subscription && listeners.get(entry.target)===subscription)
        subscription.changed(entry.isIntersecting);
    }
  } finally {pending.length=0;delivering=false;}
}

export function observeActivityIntersection(element:Element,changed:(visible:boolean)=>void):()=>void {
  // Keep visible motion in browsers without IntersectionObserver.
  if(typeof IntersectionObserver==='undefined')return ()=>{};
  // Retire any previous subscription before draining queued native records.
  // Preserve neighbours' records, but never assign old entries to a new token.
  listeners.delete(element);
  observer?.unobserve(element);
  if(observer)deliver(observer,observer.takeRecords());
  if(!observer) {
    const created=new IntersectionObserver(entries=>deliver(created,entries));
    observer=created;
  }
  const active=observer,subscription={changed};
  listeners.set(element,subscription);
  active.observe(element);
  return ()=>{
    if(listeners.get(element)!==subscription)return;
    listeners.delete(element);
    active.unobserve(element);
    if(!listeners.size){active.disconnect();observer=undefined;}
    else deliver(active,active.takeRecords());
  };
}
