import {useEffect,useRef,useState} from 'react';
import {getActiveI18n} from './i18n/index.ts';
import {loadGeminiCliCatalog,type GeminiCliCatalog} from './gemini-cli-catalog';

export function useGeminiCliCatalog(profile:string,get:any) {
  const [state,setState]=useState<{profile:string;catalog:GeminiCliCatalog|null;loading:boolean;error:string}>({profile:'',catalog:null,loading:false,error:''});
  const [refresh,setRefresh]=useState(0),version=useRef(0);
  useEffect(()=>{
    const current=++version.current;let expiration:ReturnType<typeof setTimeout>;
    if(!profile||!get){setState({profile,catalog:null,loading:false,error:''});return;}
    setState({profile,catalog:null,loading:true,error:''});
    void loadGeminiCliCatalog(get,profile,refresh>0).then(catalog=>{
      if(version.current!==current)return;
      setState({profile,catalog,loading:false,error:''});
      expiration=setTimeout(()=>{if(version.current===current)setState({profile,catalog:null,loading:false,error:getActiveI18n().t('geminiCatalog.expired')});},Math.max(0,Date.parse(catalog.expiresAt)-Date.now()));
    }).catch((e:any)=>{if(version.current===current)setState({profile,catalog:null,loading:false,error:e.message||getActiveI18n().t('geminiCatalog.loadFailed')});});
    return()=>{version.current++;clearTimeout(expiration);};
  },[profile,get,refresh]);
  return {...(state.profile===profile?state:{profile,catalog:null,loading:!!profile,error:''}),reload:()=>setRefresh(n=>n+1)};
}
