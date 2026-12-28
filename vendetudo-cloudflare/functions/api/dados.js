// GET/POST /api/dados — dados por usuário/negócio (KV JSON por chave + tabelas D1)
// POST {chave, valor} salva; GET ?chave= lê. Exige sessão; ADM acessa tudo.
import { json, erroGenerico, lerSessao, limparTexto, log, ipDe } from "./_lib.js";

async function negocioDoUsuario(env, sessao) {
  if (sessao.papel === "adm") return "adm";
  const n = await env.DB.prepare("SELECT id FROM negocios WHERE dono_id=? LIMIT 1").bind(sessao.id).first();
  return n ? n.id : null;
}
export async function onRequestGet({ request, env }) {
  const sessao = await lerSessao(env, request);
  if (!sessao) return json({ ok: false, erro: "Sessão expirada. Entre novamente." }, 401);
  const chave = limparTexto(new URL(request.url).searchParams.get("chave"), 60);
  const negocioId = await negocioDoUsuario(env, sessao);
  if (!chave || !negocioId) return erroGenerico();
  if (env.VENDETUDO_KV) {
    const v = await env.VENDETUDO_KV.get(`dados:${negocioId}:${chave}`);
    return json({ ok: true, valor: v ? JSON.parse(v) : null });
  }
  const row = negocioId === "adm" ? null :
    await env.DB.prepare("SELECT valor_json FROM dados_kv WHERE negocio_id=? AND chave=?").bind(negocioId, chave).first();
  return json({ ok: true, valor: row ? JSON.parse(row.valor_json) : null });
}
export async function onRequestPost({ request, env }) {
  const sessao = await lerSessao(env, request);
  if (!sessao) return json({ ok: false, erro: "Sessão expirada. Entre novamente." }, 401);
  try {
    const b = await request.json();
    const chave = limparTexto(b.chave, 60);
    const valor = JSON.stringify(b.valor ?? null);
    if (!chave || valor.length > 512000) return erroGenerico();
    const negocioId = await negocioDoUsuario(env, sessao);
    if (!negocioId) return erroGenerico();
    if (env.VENDETUDO_KV) await env.VENDETUDO_KV.put(`dados:${negocioId}:${chave}`, valor);
    else if (negocioId !== "adm")
      await env.DB.prepare("INSERT INTO dados_kv (negocio_id,chave,valor_json,atualizado_em) VALUES (?,?,?,datetime('now')) ON CONFLICT(negocio_id,chave) DO UPDATE SET valor_json=excluded.valor_json, atualizado_em=datetime('now')")
        .bind(negocioId, chave, valor).run();
    await log(env, sessao.id, "dados_salvar", ipDe(request), chave);
    return json({ ok: true });
  } catch { return erroGenerico(); }
}
