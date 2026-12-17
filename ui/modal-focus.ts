type ModalKey={key:string;shiftKey:boolean;ctrlKey:boolean;metaKey:boolean;altKey:boolean;currentTarget:HTMLElement;preventDefault:()=>void};

/** Keep unmodified Tab in the modal; browser/OS shortcuts retain their meaning. */
export function containModalTab(event:ModalKey) {
  if(event.key!=='Tab'||event.ctrlKey||event.metaKey||event.altKey)return;
  const root=event.currentTarget;
  const nodes=[...root.querySelectorAll<HTMLElement>('button,input,select,textarea,a[href],summary,[tabindex]')]
    .filter(node=>node.tabIndex>=0&&!node.matches(':disabled')&&node.checkVisibility()&&getComputedStyle(node).visibility!=='hidden');
  const first=nodes[0],last=nodes.at(-1),active=root.ownerDocument.activeElement;
  if(!first){event.preventDefault();root.focus({preventScroll:true});return;}
  if(event.shiftKey ? active===first||active===root : active===last||active===root) {
    event.preventDefault();(event.shiftKey?last:first)?.focus({preventScroll:true});
  }
}
