// GET /api/apresentacao?slug= público (sem login) · POST autenticado publica/desativa
import { json, erroGenerico, lerSessao, limparTexto, log, ipDe } from "./_lib.js";
const slugOk = (s) => /^[a-z0-9-]{2,80}$/.test(s);
export async function onRequestGet({ request, env }) {
  const slug = limparTexto(new URL(request.url).searchParams.get("slug"), 80).toLowerCase();
  if (!slugOk(slug) || !env.VENDETUDO_KV) return json({ ok: false, erro: "Apresentação indisponível." }, 404);
  const raw = await env.VENDETUDO_KV.get("apresentacao:" + slug);
  if (!raw) return json({ ok: false, erro: "Apresentação indisponível." }, 404);
  const reg = JSON.parse(raw);
  if (!reg.ativo || !reg.dados || !reg.dados.revisado) return json({ ok: false, erro: "Apresentação desativada." }, 404);
  return json({ ok: true, dados: reg.dados });
}
export async function onRequestPost({ request, env }) {
  const sessao = await lerSessao(env, request);
  if (!sessao) return json({ ok: false, erro: "Sessão expirada. Entre novamente." }, 401);
  try {
    const b = await request.json();
    const slug = limparTexto(b.slug, 80).toLowerCase();
    if (!slugOk(slug) || !env.VENDETUDO_KV) return erroGenerico();
    const dados = b.dados && typeof b.dados === "object" ? b.dados : {};
    if (b.ativo && !dados.revisado) return json({ ok: false, erro: "Revise o diagnóstico antes de ativar o link." }, 400);
    const limpo = {
      empresa: limparTexto(dados.empresa, 120), cidade: limparTexto(dados.cidade, 120),
      notas: dados.notas || {}, ev: dados.ev || {}, verif: dados.verif || {},
      briefing: limparTexto(dados.briefing, 1000), resultados: limparTexto(dados.resultados, 1000),
      mostrar: dados.mostrar || {}, revisado: !!dados.revisado, atualizado: new Date().toISOString(),
    };
    if (JSON.stringify(limpo).length > 20000) return erroGenerico();
    await env.VENDETUDO_KV.put("apresentacao:" + slug, JSON.stringify({ ativo: !!b.ativo, dono: sessao.id, dados: limpo }));
    await log(env, sessao.id, b.ativo ? "apresentacao_ativar" : "apresentacao_desativar", ipDe(request), slug);
    return json({ ok: true, url: "https://vendetudo-bi8.pages.dev/?apresentacao=" + slug });
  } catch { return erroGenerico(); }
}
