// FIFO admission for expensive read projections. A disconnected reader never
// starts work; a running read retains its slot until it actually finishes.
export class ReadQueue {
  private active=0;
  private pending:Array<()=>void>=[];
  constructor(readonly limit:number) {
    if(!Number.isSafeInteger(limit)||limit<1)throw Error('historyReadConcurrency must be a positive integer');
  }
  async run<T>(signal:AbortSignal, action:()=>Promise<T>):Promise<T|undefined> {
    if(signal.aborted)return;
    const admitted=await new Promise<boolean>(resolve=>{
      const cancel=()=>{const i=this.pending.indexOf(start);if(i>=0)this.pending.splice(i,1);resolve(false);};
      const start=()=>{signal.removeEventListener('abort',cancel);if(signal.aborted){resolve(false);return;}this.active++;resolve(true);};
      if(this.active<this.limit)start();
      else {this.pending.push(start);signal.addEventListener('abort',cancel,{once:true});}
    });
    if(!admitted)return;
    try {return await action();}
    finally {this.active--;while(this.active<this.limit && this.pending.length)this.pending.shift()!();}
  }
}
