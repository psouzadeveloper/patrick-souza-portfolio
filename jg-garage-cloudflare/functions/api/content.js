// Backend JG Garage — Cloudflare Pages Functions + KV (binding: JG_CONTENT)
// Segurança: senha via env (nunca no código), comparação em tempo constante,
// rate-limit de tentativas por IP, validação/tamanho de entrada, sem CORS aberto.
const DEFAULT = { aviso:"", horario:"", servicos:[], fotos:[] };
function safeEqual(a,b){
  const ea=new TextEncoder().encode(a), eb=new TextEncoder().encode(b);
  let diff=ea.length^eb.length; const len=Math.max(ea.length,eb.length);
  for(let i=0;i<len;i++) diff|=(ea[i]||0)^(eb[i]||0);
  return diff===0;
}
export async function onRequestGet({env}) {
  let data = DEFAULT;
  try { const raw = await env.JG_CONTENT.get("content"); if (raw) data = JSON.parse(raw); } catch(e) {}
  return Response.json(data, {headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}});
}
export async function onRequestPost({request, env}) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const rlKey = "rl:" + ip;
  let attempts = 0;
  try { attempts = parseInt(await env.JG_CONTENT.get(rlKey) || "0", 10); } catch(e) {}
  if (attempts >= 8)
    return Response.json({ok:false,error:"muitas tentativas, aguarde 15 minutos"}, {status:429});
  const pass = request.headers.get("x-admin-password") || "";
  if (!env.ADMIN_PASSWORD || !safeEqual(pass, env.ADMIN_PASSWORD)) {
    try { await env.JG_CONTENT.put(rlKey, String(attempts+1), {expirationTtl:900}); } catch(e) {}
    return Response.json({ok:false,error:"senha incorreta"}, {status:401});
  }
  try { await env.JG_CONTENT.delete(rlKey); } catch(e) {}
  const len = parseInt(request.headers.get("content-length")||"0",10);
  if (len > 8000000) return Response.json({ok:false,error:"arquivo grande demais"}, {status:413});
  const body = await request.json().catch(()=>null);
  if (!body || typeof body !== "object")
    return Response.json({ok:false,error:"dados inválidos"}, {status:400});
  const txt=(v,n)=>String(v||"").replace(/<[^>]*>/g,"").slice(0,n);
  const clean = {
    aviso: txt(body.aviso,300),
    horario: txt(body.horario,200),
    servicos: Array.isArray(body.servicos) ? body.servicos.slice(0,30).map(s=>({
      nome:txt(s.nome,80), preco:txt(s.preco,40), descricao:txt(s.descricao,300)})) : [],
    fotos: Array.isArray(body.fotos) ? body.fotos.slice(0,20)
      .filter(f=>typeof f==="string" && f.length<900000 && /^data:image\/(jpeg|png|webp);base64,/.test(f)) : []
  };
  await env.JG_CONTENT.put("content", JSON.stringify(clean));
  return Response.json({ok:true});
}
