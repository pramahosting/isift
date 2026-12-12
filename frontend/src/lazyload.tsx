import React,{Component,lazy,Suspense} from 'react';
/* After a redeploy, a tab that is already open asks for screen files that no longer exist. Say so and offer a reload
   (not an automatic one: that would drop a meeting that is in progress). */
class LoadGuard extends Component<{children:React.ReactNode},{err:any}>{
  state={err:null as any};
  static getDerivedStateFromError(err:any){return {err}}
  render(){const e=this.state.err;if(!e)return this.props.children;
    if(!/dynamically imported module|Importing a module script failed|Unable to preload/i.test(String(e?.message)))throw e;
    return <div role="alert" style={{padding:24}}><p>This screen could not be loaded. iSift may have been updated since you opened this page.</p><button type="button" className="primary" onClick={()=>location.reload()}>Reload iSift</button></div>;}
}
// Wraps a screen that is downloaded only when it is first shown. Keeps the component's name and props, so call sites do not change.
export const lz=(load:()=>Promise<any>,pick:string)=>{
  const L=lazy(()=>load().then(m=>({default:m[pick]})));
  return (props:any)=><LoadGuard><Suspense fallback={<div className="muted" style={{padding:24}}>Loading…</div>}><L {...props}/></Suspense></LoadGuard>;
};
