/** Attach to the actual DOM node, including remounts after search/panel navigation. */
export function observeFollowBottom(box:HTMLElement,following:()=>boolean) {
  const observer=new ResizeObserver(()=>{
    if(following())box.scrollTop=box.scrollHeight;
  });
  // The viewport's border box changes when banners, queue or composer grow;
  // the child changes when delayed history, panels or images finish rendering.
  observer.observe(box,{box:'border-box'});
  if(box.firstElementChild)observer.observe(box.firstElementChild);
  return ()=>observer.disconnect();
}
