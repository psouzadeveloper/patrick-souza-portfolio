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
const fmtCustomer = (id) => { const d = String(id || "").replace(/\D/g, ""); return d.length === 10 ? `${d.slice(0,3)}-${d.slice(3,6)}-${d.slice(6)}` : ""; };
const statusDe = (s, cfg) => ({ servico: s, conectado: !!(cfg && cfg.testado_ok), configurado: !!cfg,
  conta: cfg ? (s === "google_ads" ? fmtCustomer(cfg.customer_id) : (cfg.conta || cfg.chat_id || cfg.url || "")) : "",
  customer_id: s === "google_ads" && cfg ? fmtCustomer(cfg.customer_id) : undefined,
  login_customer_id: s === "google_ads" && cfg ? fmtCustomer(cfg.login_customer_id) : undefined,
  oauth_configurado: s === "google_ads" ? !!(cfg && cfg.client_id && cfg.client_secret && cfg.refresh_token) : undefined,
  client_id: s === "google_ads" && cfg ? (cfg.client_id || "") : undefined,
  tem_client_secret: s === "google_ads" ? !!(cfg && cfg.client_secret) : undefined,
  client_secret_len: s === "google_ads" && cfg?.client_secret ? String(cfg.client_secret).length : undefined,
  client_secret_gocspx: s === "google_ads" && cfg?.client_secret ? String(cfg.client_secret).startsWith("GOCSPX-") : undefined,
  credencial_em: s === "google_ads" ? (cfg?.credencial_em || null) : undefined,
  testado_em: cfg?.testado_em || null, erro: cfg?.erro || null });

// ===== Google Ads OAuth real (sem access token manual: expira em ~1h) =====
// Client ID/Secret + refresh token ficam cifrados no KV; o access token é gerado
// e renovado automaticamente pelo backend. Developer token não é mais exigido
// (aposentado pelo Google em 09/09/2026; acesso é do projeto no Google Cloud).
const GOOGLE_ADS_API = "https://googleads.googleapis.com/v26";
const GOOGLE_SCOPE = "https://www.googleapis.com/auth/adwords openid email";
function validarCustomerId(valor, rotulo) {
  const bruto = String(valor || "").trim();
  if (!bruto) return { id: "" };
  const d = bruto.replace(/\D/g, "");
  if (d.length !== 10) return { erro: `${rotulo} inválido: são 10 dígitos no formato XXX-XXX-XXXX (o ID no topo da conta Google Ads). Você informou ${d.length} dígito(s).` };
  return { id: d };
}
// Cola do Google Cloud costuma vir com aspas, quebra de linha ou espaço no meio:
// ID/Secret/refresh não têm espaço — remove tudo isso. Mascarado (••••/***) é recusado.
function limparCredencialGoogle(v, max = 600) {
  let t = String(v ?? "").replace(/[\u200B-\u200D\uFEFF]/g, "").trim();
  for (let i = 0; i < 3 && t.length >= 2; i++) {
    const a = t[0], b = t[t.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'") || (a === "`" && b === "`")) t = t.slice(1, -1).trim(); else break;
  }
  return t.replace(/\s+/g, "").slice(0, max);
}
const credencialMascarada = (v) => /[•●*…]/.test(String(v ?? "")) || /^(x{4,}|\.{4,})$/i.test(limparCredencialGoogle(v));
function diagCredencial(cfg, origemSecret) {
  // Diagnóstico sem vazar segredo: só ID mascarado, tamanho e formato do secret.
  const id = String(cfg?.client_id || "");
  const idMasc = id ? id.slice(0, 8) + "…" + id.slice(-28) : "(sem Client ID)";
  const sec = String(cfg?.client_secret || "");
  return ` [usado: Client ID ${idMasc}; secret ${origemSecret || "salvo"}, ${sec.length} caracteres${sec ? (sec.startsWith("GOCSPX-") ? ", formato GOCSPX-" : ", SEM formato GOCSPX- (confira se colou o secret, não outra chave)") : ""}]`;
}
function erroOAuthGoogle(d, status, cfg, origemSecret) {
  const cod = d?.error || "";
  const desc = String(d?.error_description || "").replace(/<[^>]*>/g, "").slice(0, 200);
  const detalhe = desc ? ` Google disse: "${desc}".` : "";
  if (cod === "invalid_grant") return "Refresh token revogado/expirado ou código já usado. Clique em Conectar com Google e autorize de novo." + detalhe + diagCredencial(cfg, origemSecret);
  if (cod === "invalid_client" || cod === "unauthorized_client")
    return "Client ID e Client Secret não formam um par válido no Google (invalid_client): ou o secret é de outro cliente/projeto, foi rotacionado/excluído, ou foi colado mascarado/incompleto. Abra Google Cloud → Credenciais → o MESMO cliente OAuth (Aplicativo da Web), copie ID e Secret juntos e cole os dois de novo — ou clique em Limpar credencial salva e cadastre do zero." + detalhe + diagCredencial(cfg, origemSecret);
  if (cod === "redirect_uri_mismatch") return "URI de redirecionamento não cadastrada no Google Cloud. Cadastre exatamente a URI mostrada no formulário." + detalhe;
  return `Google recusou a autorização (${status}${cod ? " " + cod : ""})${detalhe}` + diagCredencial(cfg, origemSecret);
}
async function googleTrocarToken(params) {
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) });
  const d = await r.json().catch(() => ({}));
  return { ok: r.ok && !!d.access_token, status: r.status, d };
}
async function googleAccessToken(cfg) {
  if (cfg.access_token && cfg.access_exp && cfg.access_exp > Date.now() + 60000) return { ok: true, token: cfg.access_token };
  if (!cfg.client_id || !cfg.client_secret || !cfg.refresh_token)
    return { ok: false, erro: "OAuth do Google incompleto: faltam Client ID, Client Secret ou autorização. Clique em Conectar com Google." };
  cfg.client_id = limparCredencialGoogle(cfg.client_id, 200);
  cfg.client_secret = limparCredencialGoogle(cfg.client_secret, 300);
  cfg.refresh_token = limparCredencialGoogle(cfg.refresh_token, 600);
  const t = await googleTrocarToken({ client_id: cfg.client_id, client_secret: cfg.client_secret,
    refresh_token: cfg.refresh_token, grant_type: "refresh_token" });
  if (!t.ok) return { ok: false, erro: erroOAuthGoogle(t.d, t.status, cfg, cfg._origem_secret) };
  cfg.access_token = t.d.access_token;
  cfg.access_exp = Date.now() + (Number(t.d.expires_in) || 3600) * 1000;
  return { ok: true, token: cfg.access_token, renovado: true };
}
async function testarGoogleAds(cfg) {
  const v = validarCustomerId(cfg.customer_id, "Customer ID");
  if (v.erro) return { ok: false, erro: v.erro };
  const vl = validarCustomerId(cfg.login_customer_id, "ID da conta administradora (MCC)");
  if (vl.erro) return { ok: false, erro: vl.erro };
  cfg.customer_id = v.id; cfg.login_customer_id = vl.id;
  const at = await googleAccessToken(cfg);
  if (!at.ok) return at;
  const headers = { authorization: `Bearer ${at.token}` };
  if (cfg.login_customer_id) headers["login-customer-id"] = cfg.login_customer_id;
  let r, d;
  try {
    r = await fetch(`${GOOGLE_ADS_API}/customers:listAccessibleCustomers`, { headers });
    d = await r.json().catch(() => ({}));
  } catch { return { ok: false, erro: "Falha de rede ao falar com a API do Google Ads." }; }
  if (!r.ok) {
    const msg = d?.error?.message || "";
    if (r.status === 401) return { ok: false, erro: "Google recusou o acesso (401). Autorize de novo em Conectar com Google, com a conta dona do Google Ads." };
    if (r.status === 403) return { ok: false, erro: `Sem permissão na API Google Ads (403)${msg ? ": " + msg : ""}. Ative a Google Ads API no projeto do Google Cloud e confira o nível de acesso do projeto.` };
    return { ok: false, erro: `API Google Ads respondeu ${r.status}${msg ? ": " + msg : ""}.` };
  }
  const acessiveis = (d.resourceNames || []).map(x => String(x).replace("customers/", ""));
  if (!cfg.customer_id) {
    if (acessiveis.length === 1) cfg.customer_id = acessiveis[0];
    else if (!acessiveis.length) return { ok: false, erro: "OAuth conectado, mas essa conta Google não acessa nenhuma conta Google Ads. Entre com a conta dona/administradora dos anúncios." };
    else return { ok: false, oauth_ok: true, erro: `OAuth conectado. Essa conta acessa ${acessiveis.length} contas Google Ads — informe o Customer ID desejado (${acessiveis.map(fmtCustomer).join(", ")}) e clique em Testar conexão.` };
  }
  if (acessiveis.length && !acessiveis.includes(cfg.customer_id) && cfg.customer_id !== cfg.login_customer_id) {
    // pode ser conta-cliente sob MCC: confirma com leitura direta da conta
    let r2, d2;
    try {
      r2 = await fetch(`${GOOGLE_ADS_API}/customers/${cfg.customer_id}`, { headers });
      d2 = await r2.json().catch(() => ({}));
    } catch { return { ok: false, erro: "Falha de rede ao conferir o Customer ID." }; }
    if (!r2.ok) return { ok: false, erro: `Customer ID ${fmtCustomer(cfg.customer_id)} não acessível por essa conta Google (${r2.status}). Confira o ID no topo do Google Ads; se a conta fica dentro de uma administradora (MCC), informe também o ID da MCC.` };
    return { ok: true, conta: fmtCustomer(cfg.customer_id) };
  }
  return { ok: true, conta: fmtCustomer(cfg.customer_id) };
}
async function salvarGoogle(env, sessao, cfg) {
  const teste = await testarGoogleAds(cfg);
  cfg.testado_ok = teste.ok; cfg.testado_em = new Date().toISOString(); cfg.erro = teste.erro || null;
  delete cfg.token; // access token manual antigo não é mais usado
  delete cfg._origem_secret;
  await salvarCfg(env, sessao, "google_ads", cfg);
  await log(env, sessao.id, "conexao_google_ads", ipDeCache, teste.ok ? "ok" : "falha");
  return { ok: teste.ok, oauth_ok: !!teste.oauth_ok, status: statusDe("google_ads", cfg), erro: teste.erro || null };
}
let ipDeCache = "desconhecido";
async function testar(servico, cfg) {
  const t = cfg.token || cfg.chave || cfg.api_key || "";
  try {
    if (servico === "meta_ads" || servico === "meta_api") {
      if (!t) return { ok: false, erro: "Informe o token Meta." };
      const r = await fetch(`https://graph.facebook.com/v21.0/me?access_token=${encodeURIComponent(t)}`);
      const d = await r.json().catch(() => ({}));
      return r.ok && d.id ? { ok: true, conta: d.name || d.id } : { ok: false, erro: d.error?.message || "Token Meta recusado." };
    }
    if (servico === "google_ads") return testarGoogleAds(cfg);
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
  if (url.searchParams.has("code") || url.searchParams.has("error")) {
    // retorno do OAuth Google: redirect_uri = {origem}/api/conexoes
    // estado ok|aviso|erro: o front abre ADM → Tráfego Pago e mostra banner + status
    const voltar = (estado, msg) => new Response(null, { status: 302,
      headers: { location: `${url.origin}/?google_ads=${estado === true ? "ok" : estado === false ? "erro" : estado}&msg=${encodeURIComponent(msg || "")}`,
        "cache-control": "no-store" } });
    try {
    const state = url.searchParams.get("state") || "";
    const raw = env.VENDETUDO_KV && state ? await env.VENDETUDO_KV.get("google_oauth_state:" + state) : null;
    if (raw) await env.VENDETUDO_KV.delete("google_oauth_state:" + state);
    if (url.searchParams.get("error")) return voltar(false, "Autorização cancelada ou recusada no Google. Tente Conectar com Google de novo.");
    if (!raw) return voltar(false, "Autorização expirada (vale 10 minutos). Clique em Conectar com Google de novo.");
    let pend; try { pend = JSON.parse(await decifrarSegredo(env, raw)); } catch { pend = null; }
    if (!pend) return voltar(false, "Não foi possível validar a autorização. Tente de novo.");
    const sessao = { papel: pend.papel, id: pend.id };
    ipDeCache = ipDe(request);
    const pendCfg = { ...(pend.cfg || {}) };
    pendCfg.client_id = limparCredencialGoogle(pendCfg.client_id, 200);
    pendCfg.client_secret = limparCredencialGoogle(pendCfg.client_secret, 300);
    const t = await googleTrocarToken({ code: url.searchParams.get("code") || "",
      client_id: pendCfg.client_id, client_secret: pendCfg.client_secret,
      redirect_uri: `${url.origin}/api/conexoes`, grant_type: "authorization_code" });
    if (!t.ok) {
      // Grava o erro na credencial NOVA (já salva antes do OAuth): status não fica o antigo.
      const erro = erroOAuthGoogle(t.d, t.status, pendCfg, pendCfg._origem_secret);
      const atual = await lerCfg(env, sessao, "google_ads");
      if (atual && atual.client_id === pendCfg.client_id)
        await salvarCfg(env, sessao, "google_ads", { ...atual, testado_ok: false, testado_em: new Date().toISOString(), erro });
      return voltar(false, erro);
    }
    const anterior = await lerCfg(env, sessao, "google_ads");
    const mesmoCliente = anterior && anterior.client_id === pendCfg.client_id;
    const cfg = { ...(mesmoCliente ? anterior : {}), ...pendCfg,
      // refresh antigo só vale se for do MESMO Client ID; cliente novo = refresh novo ou nada
      refresh_token: t.d.refresh_token || (mesmoCliente ? anterior.refresh_token : "") || "",
      access_token: t.d.access_token, access_exp: Date.now() + (Number(t.d.expires_in) || 3600) * 1000 };
    delete cfg._origem_secret;
    if (!cfg.refresh_token) return voltar(false, "Google não devolveu refresh token. Revogue o acesso do app em myaccount.google.com/permissions e conecte de novo.");
    const r = await salvarGoogle(env, sessao, cfg);
    if (r.ok) return voltar("ok", `Google Ads CONECTADO${r.status.conta ? ": conta " + r.status.conta : ""}. Status salvo no backend.`);
    // OAuth salvo mas teste pendente (ex.: escolher Customer ID): aviso, não erro seco
    return voltar("aviso", r.erro || "Google autorizado, mas o teste não passou. Confira o Customer ID e clique em Testar conexão.");
    } catch (e) {
      return voltar("erro", "Erro ao concluir a conexão com o Google. Clique em Conectar com Google e tente de novo.");
    }
  }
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
  ipDeCache = ipDe(request);
  if (b.acao === "google_limpar" || (limparTexto(b.servico, 30) === "google_ads" && b.acao === "desconectar")) {
    await env.VENDETUDO_KV.delete(chave(sessao, "google_ads"));
    await log(env, sessao.id, "conexao_google_ads_limpar", ipDe(request), "ok");
    return json({ ok: true, limpo: true, status: statusDe("google_ads", null) });
  }
  if (b.acao === "google_oauth_url" || b.acao === "google_salvar" || b.acao === "google_testar" ||
      (limparTexto(b.servico, 30) === "google_ads" && b.acao !== "desconectar")) {
    const anterior = await lerCfg(env, sessao, "google_ads");
    const cfg = { ...(anterior || {}) };
    if (b.customer_id !== undefined) cfg.customer_id = String(b.customer_id || "").replace(/\D/g, "");
    else if (b.conta !== undefined && b.acao !== "google_testar") cfg.customer_id = String(b.conta || "").replace(/\D/g, "");
    if (b.login_customer_id !== undefined) cfg.login_customer_id = String(b.login_customer_id || "").replace(/\D/g, "");
    const novoId = limparCredencialGoogle(b.client_id, 200);
    const novoSecretBruto = String(b.client_secret ?? "");
    const novoSecret = limparCredencialGoogle(novoSecretBruto, 300);
    const novoRefreshBruto = String(b.refresh_token ?? "");
    if (credencialMascarada(novoSecretBruto) && novoSecret)
      return json({ ok: false, erro: "Você colou o Client Secret MASCARADO (••••/***) — isso não é o secret. No Google Cloud → Credenciais → seu cliente OAuth, clique para revelar/copiar o secret de verdade (começa com GOCSPX-) e cole de novo." }, 400);
    if (credencialMascarada(novoRefreshBruto) && limparCredencialGoogle(novoRefreshBruto))
      return json({ ok: false, erro: "Refresh token mascarado (••••/***) não vale. Cole o token completo ou use Conectar com Google." }, 400);
    const idMudou = !!novoId && novoId !== (anterior?.client_id || "");
    // Par ID+Secret: ID novo sem secret novo reutilizaria o secret ANTIGO (de outro
    // cliente) = invalid_client garantido. Exige os dois juntos.
    if (idMudou && !novoSecret)
      return json({ ok: false, erro: "Client ID novo exige o Client Secret NOVO do mesmo cliente — sem ele o sistema reutilizaria o secret antigo salvo, que é de outro cliente e o Google recusa (invalid_client). Cole ID e Secret juntos, copiados do mesmo cliente no Google Cloud." }, 400);
    if (novoId) cfg.client_id = novoId;
    if (novoSecret) cfg.client_secret = novoSecret;
    cfg._origem_secret = novoSecret ? "novo digitado agora" : "salvo anteriormente";
    if (idMudou || novoSecret) {
      // Credencial trocou: access/refresh antigos não podem mascarar nem quebrar o teste.
      cfg.access_token = ""; cfg.access_exp = 0;
      if (idMudou) cfg.refresh_token = "";
      cfg.credencial_em = new Date().toISOString();
    }
    if (limparCredencialGoogle(novoRefreshBruto)) { cfg.refresh_token = limparCredencialGoogle(novoRefreshBruto, 600); cfg.access_token = ""; cfg.access_exp = 0; }
    const v = validarCustomerId(cfg.customer_id, "Customer ID");
    if (v.erro) return json({ ok: false, erro: v.erro }, 400);
    const vl = validarCustomerId(cfg.login_customer_id, "ID da conta administradora (MCC)");
    if (vl.erro) return json({ ok: false, erro: vl.erro }, 400);
    if (b.acao === "google_oauth_url") {
      if (!cfg.client_id || !cfg.client_secret)
        return json({ ok: false, erro: "Informe Client ID e Client Secret do Google Cloud (Credenciais → cliente OAuth Aplicativo da Web) antes de conectar." }, 400);
      if (!/\.apps\.googleusercontent\.com$/.test(cfg.client_id))
        return json({ ok: false, erro: "Client ID inválido: ele termina com .apps.googleusercontent.com. Copie de Google Cloud → Credenciais." }, 400);
      // Salva ID/Secret novos ANTES de ir ao Google: se der invalid_client, o status
      // mostra o erro da credencial nova (não o teste antigo) e Testar usa a nova.
      const cfgSalvar = { ...cfg, testado_ok: false,
        erro: "Credencial salva, aguardando autorização no Google — clique em Conectar com Google." };
      delete cfgSalvar._origem_secret;
      await salvarCfg(env, sessao, "google_ads", cfgSalvar);
      const state = crypto.randomUUID();
      const cfgState = { customer_id: cfg.customer_id || "", login_customer_id: cfg.login_customer_id || "",
        client_id: cfg.client_id, client_secret: cfg.client_secret,
        credencial_em: cfg.credencial_em || null, _origem_secret: cfg._origem_secret };
      const pend = await cifrarSegredo(env, JSON.stringify({ papel: sessao.papel, id: sessao.id, cfg: cfgState }));
      await env.VENDETUDO_KV.put("google_oauth_state:" + state, pend, { expirationTtl: 600 });
      const redirectUri = `${new URL(request.url).origin}/api/conexoes`;
      const authUrl = "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
        client_id: cfg.client_id, redirect_uri: redirectUri, response_type: "code",
        scope: GOOGLE_SCOPE, access_type: "offline", prompt: "consent", state }).toString();
      return json({ ok: true, auth_url: authUrl, redirect_uri: redirectUri });
    }
    if (b.acao === "google_testar" && !anterior)
      return json({ ok: false, erro: "Google Ads ainda não conectado. Preencha Client ID/Secret e clique em Conectar com Google." }, 400);
    if (!cfg.refresh_token)
      return json({ ok: false, erro: "Falta autorizar no Google: clique em Conectar com Google (access token manual expira em ~1h e não é mais aceito). Ou, no modo avançado, cole um refresh token." }, 400);
    const r = await salvarGoogle(env, sessao, cfg);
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
