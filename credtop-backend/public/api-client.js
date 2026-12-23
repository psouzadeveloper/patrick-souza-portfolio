/* CredTop API client — fallback local se API offline. Impeccable: estados claros no frontend. */
window.CredTopAPI={base:window.CREDTOP_API||'',async req(p,o={}){const r=await fetch(this.base+p,{credentials:'include',headers:{'Content-Type':'application/json'},...o});const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error||r.status);return d},
login:(login,password)=>CredTopAPI.req('/api/auth/login',{method:'POST',body:JSON.stringify({login,password})}),
me:()=>CredTopAPI.req('/api/auth/me'),
createDocToken:(clientName,whatsapp)=>CredTopAPI.req('/api/tokens',{method:'POST',body:JSON.stringify({purpose:'docs',clientName,whatsapp})}),
submitDocs:(token,payload)=>CredTopAPI.req('/api/docs/'+token,{method:'POST',body:JSON.stringify(payload)}),
list:(t)=>CredTopAPI.req('/api/'+t),save:(t,o)=>CredTopAPI.req('/api/'+t,{method:'POST',body:JSON.stringify(o)})};
