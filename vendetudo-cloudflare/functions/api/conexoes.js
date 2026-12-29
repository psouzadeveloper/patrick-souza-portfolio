// Conexões ADM/cliente: credenciais cifradas no KV, status sem segredo, teste real quando há API pública.
// Backup Telegram: POST {acao:"backup_telegram"} (sessão ADM) ou cron externo horário:
//   GET /api/conexoes?cron=backup  com header x-cron-secret = env CRON_SECRET
// Pages não tem cron nativo: agendar 1x/hora em cron-job.org/GitHub Actions chamando a URL acima.
import { json, lerSessao, limparTexto, log, ipDe, cifrarSegredo, decifrarSegredo } from "./_lib.js";
const SERVICOS = ["meta_ads","google_ads","meta_api","ecommerce","marketplaces","open_finance","api_rest","mcp","telegram"];
const chave = (sessao, s) => `conexao:${sessao.papel}:${sessao.id}:${s}`;
async function lerCfg(env, sessao, s) {
  if (!env.VENDETUDO_KV) return null;
  try { const raw = await env.VENDETUDO_KV.get(chave(sessao, s)); if (!raw) return null;
    const txt = await decifrarSegredo(env, raw); return txt ? JSON.parse(txt) : null; } catch { return null; }
}
async function salvarCfg(env, sessao, s, cfg) {
  const cifrado = await cifrarSegredo(env, JSON.stringify(cfg));
  await env.VENDETUDO_KV.put(chave(sessao, s), cifrado);
}
const statusDe = (s, cfg) => ({ servico: s, conectado: !!(cfg && cfg.testado_ok), configurado: !!cfg,
  conta: cfg ? (cfg.conta || cfg.chat_id || cfg.url || "") : "", testado_em: cfg?.testado_em || null, erro: cfg?.erro || null });
async function testar(servico, cfg) {
  const t = cfg.token || cfg.chave || cfg.api_key || "";
  try {
    if (servico === "meta_ads" || servico === "meta_api") {
      if (!t) return { ok: false, erro: "Informe o token Meta." };
      const r = await fetch(`https://graph.facebook.com/v21.0/me?access_token=${encodeURIComponent(t)}`);
      const d = await r.json().catch(() => ({}));
      return r.ok && d.id ? { ok: true, conta: d.name || d.id } : { ok: false, erro: d.error?.message || "Token Meta recusado." };
    }
    if (servico === "google_ads") {
      if (!t) return { ok: false, erro: "Informe o access token OAuth do Google." };
      const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(t)}`);
      const d = await r.json().catch(() => ({}));
      return r.ok ? { ok: true, conta: cfg.conta || d.email || "Google conectado" } : { ok: false, erro: "Token Google inválido/expirado." };
    }
    if (servico === "telegram") {
      if (!t || !cfg.chat_id) return { ok: false, erro: "Informe bot token e chat id." };
      const r = await fetch(`https://api.telegram.org/bot${t}/getMe`); const d = await r.json().catch(() => ({}));
      return d.ok ? { ok: true, conta: "@" + (d.result.username || "bot") } : { ok: false, erro: "Bot token recusado pelo Telegram." };
    }
    if (cfg.url) { // ecommerce/marketplaces/open_finance/api_rest/mcp com endpoint informado
      const r = await fetch(cfg.url, { headers: t ? { authorization: `Bearer ${t}`, "x-api-key": t } : {} });
      return r.status < 500 ? { ok: r.ok, erro: r.ok ? null : `Endpoint respondeu ${r.status}; confira URL/credencial.` }
                             : { ok: false, erro: `Endpoint respondeu ${r.status}.` };
    }
    return { ok: false, erro: "Credencial salva. Informe a URL do endpoint para testar de verdade." };
  } catch { return { ok: false, erro: "Falha de rede ao testar." }; }
}
async function backupTelegram(env, sessao, snapshot) {
  const cfg = await lerCfg(env, sessao, "telegram");
  if (!cfg?.token || !cfg?.chat_id) return { ok: false, erro: "Telegram não conectado. Conecte bot token + chat id em ADM → Infraestrutura → Backup Telegram." };
  let resumo = "Backup VendeTudo " + new Date().toISOString();
  try { const n = await env.DB.prepare("SELECT COUNT(*) c FROM negocios").first();
        const u = await env.DB.prepare("SELECT COUNT(*) c FROM usuarios").first();
        resumo += `\nNegócios: ${n?.c ?? "?"} · Usuários: ${u?.c ?? "?"}`; } catch {}
  try {
    let r, d;
    if (snapshot && snapshot.length <= 900000) {
      const form = new FormData();
      form.append("chat_id", cfg.chat_id);
      form.append("caption", resumo);
      form.append("document", new Blob([snapshot], { type: "application/json" }),
        "backup-vendetudo-" + new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-") + ".json");
      r = await fetch(`https://api.telegram.org/bot${cfg.token}/sendDocument`, { method: "POST", body: form });
    } else {
      r = await fetch(`https://api.telegram.org/bot${cfg.token}/sendMessage`, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: cfg.chat_id, text: resumo }) });
    }
    d = await r.json().catch(() => ({}));
    return d.ok ? { ok: true, message_id: d.result?.message_id || null }
                : { ok: false, erro: d.description || "Telegram recusou o envio. Confira bot token, chat id e se você mandou /start pro bot." };
  } catch { return { ok: false, erro: "Falha de rede ao enviar backup." }; }
}
export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  if (url.searchParams.get("cron") === "backup") {
    if (!env.CRON_SECRET || request.headers.get("x-cron-secret") !== env.CRON_SECRET)
      return json({ ok: false, erro: "Cron não autorizado." }, 401);
    // dono ADM fixo: procura qualquer config telegram de ADM salva
    const lista = env.VENDETUDO_KV ? await env.VENDETUDO_KV.list({ prefix: "conexao:adm:" }) : { keys: [] };
    for (const k of lista.keys.filter(k => k.name.endsWith(":telegram"))) {
      const partes = k.name.split(":"); const sessao = { papel: "adm", id: partes[2] };
      const r = await backupTelegram(env, sessao); if (r.ok) return json({ ok: true, backup: "enviado" });
    }
    return json({ ok: false, erro: "Nenhum Telegram ADM configurado." }, 400);
  }
  const sessao = await lerSessao(env, request);
  if (!sessao) return json({ ok: false, erro: "Sessão expirada. Entre novamente." }, 401);
  const out = [];
  for (const s of SERVICOS) out.push(statusDe(s, await lerCfg(env, sessao, s)));
  return json({ ok: true, conexoes: out });
}
export async function onRequestPost({ request, env }) {
  const sessao = await lerSessao(env, request);
  if (!sessao) return json({ ok: false, erro: "Sessão expirada. Entre novamente." }, 401);
  if (!env.VENDETUDO_KV || !env.SESSION_SECRET) return json({ ok: false, erro: "Backend sem KV/SESSION_SECRET." }, 503);
  const b = await request.json().catch(() => ({}));
  if (b.acao === "backup_telegram") {
    const r = await backupTelegram(env, sessao, typeof b.snapshot === "string" ? b.snapshot : null);
    await log(env, sessao.id, "backup_telegram", ipDe(request), r.ok ? "ok" : r.erro);
    return json(r, r.ok ? 200 : 400);
  }
  const servico = limparTexto(b.servico, 30);
  if (!SERVICOS.includes(servico)) return json({ ok: false, erro: "Serviço inválido." }, 400);
  if (b.acao === "desconectar") { await env.VENDETUDO_KV.delete(chave(sessao, servico)); return json({ ok: true }); }
  const cfg = { conta: limparTexto(b.conta, 120), token: String(b.token || "").slice(0, 500),
    chat_id: limparTexto(b.chat_id, 60), url: limparTexto(b.url, 300), extra: limparTexto(b.extra, 300) };
  if (!cfg.token && !cfg.url) return json({ ok: false, erro: "Informe token/chave ou URL." }, 400);
  const teste = await testar(servico, cfg);
  cfg.testado_ok = teste.ok; cfg.testado_em = new Date().toISOString(); cfg.erro = teste.erro || null;
  if (teste.conta) cfg.conta = teste.conta;
  await salvarCfg(env, sessao, servico, cfg);
  await log(env, sessao.id, "conexao_" + servico, ipDe(request), teste.ok ? "ok" : "falha");
  return json({ ok: teste.ok, status: statusDe(servico, cfg), erro: teste.erro || null }, teste.ok ? 200 : 400);
}
