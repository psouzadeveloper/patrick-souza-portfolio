// ProspectaAI — carteira de clientes (CRM) interligada à prospecção.
// Cliente vê só a própria carteira; ADM vê todas. Histórico em lead_eventos.
import { json, erroGenerico, uid, lerSessao, exigirAcesso, limparTexto, log, ipDe } from "./_lib.js";
const ETAPAS = ["novo","contatado","respondeu","reuniao","proposta","fechado","perdido"];
const donoDe = (sessao) => sessao.papel === "adm" ? "adm" : sessao.id;
const norm = (v) => String(v||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/^@/,"").replace(/[^a-z0-9@.]+/g," ").trim();
const digitos = (v) => String(v||"").replace(/\D/g,"").replace(/^55(?=\d{10,11}$)/,"");
function limparLead(b) {
  return { nome:limparTexto(b.nome,120), empresa:limparTexto(b.empresa||b.nome,120), nicho:limparTexto(b.nicho,80),
    cidade:limparTexto(b.cidade,80), estado:limparTexto(b.estado,2).toUpperCase(), telefone:limparTexto(b.telefone,40),
    email:limparTexto(b.email,120).toLowerCase(), site:limparTexto(b.site,300),
    instagram:limparTexto(b.instagram,60).replace(/^@/,"").toLowerCase(),
    facebook:limparTexto(b.facebook,80), endereco:limparTexto(b.endereco,300), origem:limparTexto(b.origem||b.fonte,160),
    score: Math.max(0,Math.min(100,parseInt(b.score)||0)), etapa: ETAPAS.includes(b.etapa)?b.etapa:"novo",
    observacao:limparTexto(b.observacao,1000) };
}
async function evento(env, leadId, dono, tipo, detalhe) {
  try { await env.DB.prepare("INSERT INTO lead_eventos (id,lead_id,dono_id,tipo,detalhe) VALUES (?,?,?,?,?)")
    .bind(uid(), leadId, dono, tipo, limparTexto(detalhe,1000)).run(); } catch {}
}
function ehDuplicado(a, b) {
  if (a.instagram && norm(a.instagram) === norm(b.instagram)) return "Instagram";
  if (a.email && norm(a.email) === norm(b.email)) return "e-mail";
  if (digitos(a.telefone).length >= 10 && digitos(a.telefone) === digitos(b.telefone)) return "telefone/WhatsApp";
  if (norm(a.empresa) && norm(a.empresa) === norm(b.empresa) && norm(a.cidade) === norm(b.cidade)) return "empresa + cidade";
  return null;
}

// Gráficos do andamento: agregados da carteira real (cliente = só a dele; ADM = todas).
const normChave = (v) => String(v||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().trim();
function fonteDe(origem) {
  const o = normChave(origem);
  if (!o) return "Sem fonte";
  if (o.includes("manual")) return "Cadastro manual";
  const fontes = [];
  if (o.includes("google")) fontes.push("Google");
  if (o.includes("instagram")) fontes.push("Instagram");
  if (o.includes("facebook")) fontes.push("Facebook");
  if (fontes.length > 1) return "Mista (Google/Meta)";
  if (fontes.length === 1) return fontes[0];
  return "Outra";
}
async function graficosCarteira(env, sessao) {
  const adm = sessao.papel === "adm";
  const onde = adm ? "" : "WHERE dono_id=?";
  const ondeDia = adm ? "WHERE" : "WHERE dono_id=? AND";
  const bind = adm ? [] : [sessao.id];
  const q = async (sql, args=bind) => (await env.DB.prepare(sql).bind(...args).all()).results || [];
  const [porDia, porEtapa, origens, cidades, totalRow] = await Promise.all([
    q(`SELECT date(criado_em,'-3 hours') dia, COUNT(*) total FROM leads ${ondeDia} date(criado_em,'-3 hours') >= date('now','-3 hours','-29 days') GROUP BY dia ORDER BY dia`),
    q(`SELECT etapa, COUNT(*) total FROM leads ${onde} GROUP BY etapa`),
    q(`SELECT origem, COUNT(*) total FROM leads ${onde} GROUP BY origem`),
    q(`SELECT cidade, estado, COUNT(*) total FROM leads ${onde} GROUP BY cidade, estado`),
    q(`SELECT COUNT(*) total, SUM(CASE WHEN date(criado_em,'-3 hours')=date('now','-3 hours') THEN 1 ELSE 0 END) hoje,
       SUM(CASE WHEN date(criado_em,'-3 hours') >= date('now','-3 hours','-6 days') THEN 1 ELSE 0 END) ultimos7,
       SUM(CASE WHEN etapa='fechado' THEN 1 ELSE 0 END) fechados FROM leads ${onde}`),
  ]);
  const fontesMap = new Map();
  for (const r of origens) { const f = fonteDe(r.origem); fontesMap.set(f, (fontesMap.get(f)||0) + (r.total||0)); }
  const cidadesMap = new Map();
  for (const r of cidades) {
    const nome = String(r.cidade||"").trim();
    const rotulo = nome ? nome + (r.estado ? "/"+String(r.estado).toUpperCase() : "") : "Sem cidade";
    const chave = normChave(rotulo);
    const atual = cidadesMap.get(chave) || { rotulo, total:0 };
    atual.total += r.total||0; cidadesMap.set(chave, atual);
  }
  const t = totalRow[0] || {};
  return {
    total: t.total||0, hoje: t.hoje||0, ultimos7: t.ultimos7||0, fechados: t.fechados||0,
    conversao: t.total ? Math.round(((t.fechados||0)/t.total)*1000)/10 : 0,
    por_dia: porDia.map(r=>({ dia:r.dia, total:r.total||0 })),
    por_etapa: ETAPAS.map(etapa=>({ etapa, total:(porEtapa.find(r=>r.etapa===etapa)?.total)||0 })),
    por_fonte: [...fontesMap].map(([fonte,total])=>({ fonte,total })).sort((a,b)=>b.total-a.total),
    por_cidade: [...cidadesMap.values()].sort((a,b)=>b.total-a.total),
    atualizado_em: new Date().toISOString(),
  };
}

async function buscarLead(env, sessao, id) {
  return sessao.papel === "adm"
    ? env.DB.prepare("SELECT * FROM leads WHERE id=?").bind(id).first()
    : env.DB.prepare("SELECT * FROM leads WHERE id=? AND dono_id=?").bind(id, sessao.id).first();
}
export async function onRequestGet({ request, env }) {
  const sessao = await lerSessao(env, request);
  if (!sessao) return json({ok:false,erro:"Sessão expirada. Entre novamente."},401);
  const semAcesso = await exigirAcesso(env, sessao); if (semAcesso) return semAcesso;
  try {
    const leads = sessao.papel === "adm"
      ? (await env.DB.prepare("SELECT * FROM leads ORDER BY atualizado_em DESC, criado_em DESC LIMIT 1000").all()).results
      : (await env.DB.prepare("SELECT * FROM leads WHERE dono_id=? ORDER BY atualizado_em DESC, criado_em DESC LIMIT 1000").bind(sessao.id).all()).results;
    let eventos = [];
    try { eventos = (sessao.papel === "adm"
      ? (await env.DB.prepare("SELECT * FROM lead_eventos ORDER BY criado_em DESC,rowid DESC LIMIT 2000").all()).results
      : (await env.DB.prepare("SELECT * FROM lead_eventos WHERE dono_id=? ORDER BY criado_em DESC,rowid DESC LIMIT 2000").bind(sessao.id).all()).results) || []; } catch {}
    return json({ ok:true, leads: leads||[], eventos, graficos: await graficosCarteira(env, sessao) });
  } catch { return erroGenerico(); }
}
export async function onRequestPost({ request, env }) {
  const sessao = await lerSessao(env, request);
  if (!sessao) return json({ok:false,erro:"Sessão expirada. Entre novamente."},401);
  const semAcesso = await exigirAcesso(env, sessao); if (semAcesso) return semAcesso;
  const b = await request.json().catch(()=>({}));
  try {
    if (b.acao === "lead_salvar") {
      const l = limparLead(b.lead||b);
      if (!l.nome && !l.empresa) return json({ok:false,erro:"Informe nome ou empresa para cadastrar na carteira."},400);
      const dono = donoDe(sessao);
      const existentes = (await env.DB.prepare("SELECT * FROM leads WHERE dono_id=? LIMIT 1000").bind(dono).all()).results || [];
      for (const ex of existentes) { const motivo = ehDuplicado(l, ex);
        if (motivo) { await evento(env, ex.id, dono, "duplicado", "Nova captação reconhecida pelo "+motivo+" — cadastro já existia na carteira.");
          return json({ ok:true, duplicado:true, motivo, id:ex.id, lead:ex, graficos: await graficosCarteira(env, sessao) }); } }
      const id = uid();
      await env.DB.prepare(`INSERT INTO leads (id,dono_id,nome,empresa,nicho,cidade,estado,telefone,email,site,instagram,facebook,endereco,origem,score,etapa,observacao)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(id,dono,l.nome,l.empresa,l.nicho,l.cidade,l.estado,l.telefone,l.email,l.site,l.instagram,l.facebook,l.endereco,l.origem,l.score,l.etapa,l.observacao).run();
      await evento(env, id, dono, "cadastro", "Cadastrado na carteira de clientes"+(l.origem?" — origem: "+l.origem:"")+".");
      await log(env,sessao.id,"lead_salvar",ipDe(request),l.empresa);
      return json({ ok:true, id, lead:{ id, dono_id:dono, ...l }, graficos: await graficosCarteira(env, sessao) });
    }
    if (b.acao === "lead_atualizar") {
      const id = limparTexto(b.id,60); if (!id) return erroGenerico();
      const atual = await buscarLead(env, sessao, id);
      if (!atual) return json({ok:false,erro:"Cliente não encontrado na carteira."},404);
      const etapaAntes = atual.etapa;
      const novo = limparLead({ ...atual, ...(b.lead||{}), etapa: b.etapa ?? b.lead?.etapa ?? atual.etapa,
        observacao: b.observacao ?? b.lead?.observacao ?? atual.observacao });
      await env.DB.prepare(`UPDATE leads SET nome=?,empresa=?,nicho=?,cidade=?,estado=?,telefone=?,email=?,site=?,instagram=?,facebook=?,endereco=?,origem=?,score=?,etapa=?,observacao=?,atualizado_em=datetime('now') WHERE id=?`)
        .bind(novo.nome,novo.empresa,novo.nicho,novo.cidade,novo.estado,novo.telefone,novo.email,novo.site,novo.instagram,novo.facebook,novo.endereco,novo.origem,novo.score,novo.etapa,novo.observacao,id).run();
      if (novo.etapa !== etapaAntes) await evento(env, id, atual.dono_id, "etapa", "Etapa: "+etapaAntes+" → "+novo.etapa+".");
      else await evento(env, id, atual.dono_id, "edicao", "Ficha do cliente atualizada.");
      return json({ ok:true, lead:{ ...atual, ...novo }, graficos: await graficosCarteira(env, sessao) });
    }
    if (b.acao === "lead_nota") {
      const id = limparTexto(b.id,60), nota = limparTexto(b.nota,1000);
      if (!id || !nota) return json({ok:false,erro:"Escreva a anotação."},400);
      const atual = await buscarLead(env, sessao, id);
      if (!atual) return json({ok:false,erro:"Cliente não encontrado na carteira."},404);
      await evento(env, id, atual.dono_id, "nota", nota);
      await env.DB.prepare("UPDATE leads SET atualizado_em=datetime('now') WHERE id=?").bind(id).run();
      return json({ ok:true });
    }
    if (b.acao === "lead_excluir") {
      const id = limparTexto(b.id,60); if (!id) return erroGenerico();
      const atual = await buscarLead(env, sessao, id);
      if (!atual) return json({ok:false,erro:"Cliente não encontrado na carteira."},404);
      try { await env.DB.prepare("DELETE FROM lead_eventos WHERE lead_id=?").bind(id).run(); } catch {}
      const r = await env.DB.prepare("DELETE FROM leads WHERE id=?").bind(id).run();
      return json({ ok:true, excluidos: r.meta?.changes||0, graficos: await graficosCarteira(env, sessao) });
    }
    if (b.acao === "adm_resumo") {
      if (sessao.papel !== "adm") return json({ok:false,erro:"Só o ADM."},403);
      const usuarios = (await env.DB.prepare("SELECT id,nome,email,empresa,nicho,plano,ativo,criado_em,ultimo_login FROM usuarios ORDER BY criado_em DESC LIMIT 200").all()).results||[];
      const tot = async (sql) => { try { return (await env.DB.prepare(sql).first())?.c||0; } catch { return 0; } };
      const logs = (await env.DB.prepare("SELECT usuario_id,acao,ip,detalhe,criado_em FROM logs ORDER BY criado_em DESC,rowid DESC LIMIT 50").all()).results||[];
      const etapas = (await env.DB.prepare("SELECT etapa,COUNT(*) c FROM leads GROUP BY etapa").all()).results||[];
      return json({ ok:true, usuarios, logs, etapas, graficos: await graficosCarteira(env, sessao), totais:{ usuarios:await tot("SELECT COUNT(*) c FROM usuarios"),
        leads:await tot("SELECT COUNT(*) c FROM leads"), buscas:await tot("SELECT COUNT(*) c FROM logs WHERE acao='prospeccao_buscar'") } });
    }
    return erroGenerico();
  } catch { return erroGenerico(); }
}
