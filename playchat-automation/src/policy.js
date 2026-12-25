import {norm} from './matcher.js';
export const isOptOut=t=>['sair','parar','cancelar','stop'].includes(norm(t));
export const isHuman=t=>['humano','atendente','pessoa'].includes(norm(t));
export function canSend({optIn=true,lastInboundAt=null,now=Date.now(),channel='whatsapp',hasTemplate=false}={}){
  if(!optIn) return {ok:false,reason:'sem_optin'};
  const within24h=lastInboundAt!=null&&(now-lastInboundAt)<24*3600*1000;
  if(channel==='whatsapp'&&!within24h&&!hasTemplate) return {ok:false,reason:'fora_janela_24h_sem_template'};
  return {ok:true,within24h};}
