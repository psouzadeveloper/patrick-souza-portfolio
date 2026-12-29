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
  conta_nome: cfg?.conta_nome || undefined,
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
      const headers = { authorization: `Bearer ${t}` };
      const act = normalizarActMeta(cfg.conta);
      if (servico === "meta_ads" && act) {
        const r = await fetch(`https://graph.facebook.com/v21.0/${act}?fields=id,name,account_status,currency`, { headers });
        const d = await r.json().catch(() => ({}));
        return r.ok && d.id ? { ok: true, conta: act, conta_nome: d.name || act }
          : { ok: false, erro: d.error?.message || "Conta de anúncios Meta recusada. Confira o act_... e a permissão ads_management do token." };
      }
      const r = await fetch("https://graph.facebook.com/v21.0/me?fields=id,name", { headers });
      const d = await r.json().catch(() => ({}));
      if (!(r.ok && d.id)) return { ok: false, erro: d.error?.message || "Token Meta recusado." };
      if (servico === "meta_ads") {
        const contas = await metaContasAnuncios(t);
        if (contas.ok && contas.contas.length === 1)
          return { ok: true, conta: contas.contas[0].id, conta_nome: contas.contas[0].nome };
        if (contas.ok && contas.contas.length > 1)
          return { ok: false, erro: "Token válido, mas há várias contas de anúncios. Informe o act_... desejado: " +
            contas.contas.map(c => `${c.id} (${c.nome})`).join(", ") };
        return { ok: false, erro: contas.erro || "Token válido, mas nenhuma conta de anúncios acessível. Informe o act_... e confira ads_management." };
      }
      return { ok: true, conta: cfg.conta || d.id, conta_nome: d.name || "" };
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

// ===== Tráfego Pago gerenciável (ADM): Meta + Google reais, criar PAUSADA =====
// Criar nunca gasta: campanha (e conjunto/grupo) nasce PAUSED. Ativar/excluir só
// com confirmação no front. Métricas: últimos 30 dias quando a plataforma devolve.
const META_GRAPH = "https://graph.facebook.com/v21.0";
const META_OBJETIVOS = { trafego:"OUTCOME_TRAFFIC", leads:"OUTCOME_LEADS", vendas:"OUTCOME_SALES",
  engajamento:"OUTCOME_ENGAGEMENT", reconhecimento:"OUTCOME_AWARENESS", cadastros:"OUTCOME_LEADS" };
const OBJETIVO_ROTULO = { OUTCOME_TRAFFIC:"Tráfego", OUTCOME_LEADS:"Leads/cadastros", OUTCOME_SALES:"Vendas",
  OUTCOME_ENGAGEMENT:"Engajamento", OUTCOME_AWARENESS:"Reconhecimento", SEARCH:"Pesquisa", DISPLAY:"Display",
  trafego:"Tráfego", leads:"Leads/cadastros", vendas:"Vendas", engajamento:"Engajamento",
  reconhecimento:"Reconhecimento", cadastros:"Cadastros" };
function normalizarActMeta(v) {
  const t = String(v || "").trim();
  if (/^act_\d+$/.test(t)) return t;
  if (/^\d{5,}$/.test(t)) return "act_" + t;
  return "";
}
async function metaFetch(token, caminho, opcoes = {}) {
  try {
    const r = await fetch(META_GRAPH + caminho, { ...opcoes,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(opcoes.headers || {}) } });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.error) return { ok: false, status: r.status,
      erro: d.error?.error_user_msg || d.error?.message || `Meta respondeu ${r.status}.` };
    return { ok: true, d };
  } catch { return { ok: false, erro: "Falha de rede ao falar com a Meta." }; }
}
async function metaContasAnuncios(token) {
  const r = await metaFetch(token, "/me/adaccounts?fields=id,name,account_status,currency&limit=50");
  if (!r.ok) return r;
  return { ok: true, contas: (r.d.data || []).map(c => ({ id: c.id, nome: c.name || c.id })) };
}
async function metaContaCfg(cfg) {
  if (!cfg?.token) return { ok: false, erro: "Meta Ads não conectado. Cole conta act_... + token em Tráfego Pago e teste." };
  let act = normalizarActMeta(cfg.conta);
  if (!act) { // configs antigas guardavam o nome da pessoa no lugar do act_
    const contas = await metaContasAnuncios(cfg.token);
    if (!contas.ok) return contas;
    if (contas.contas.length === 1) act = contas.contas[0].id;
    else if (!contas.contas.length) return { ok: false, erro: "Nenhuma conta de anúncios Meta acessível com esse token. Confira ads_management." };
    else return { ok: false, erro: "Há várias contas Meta. Reconecte informando o act_... desejado: " +
      contas.contas.map(c => `${c.id} (${c.nome})`).join(", ") };
  }
  return { ok: true, act, token: cfg.token };
}
const adsMetaChave = (sessao, plataforma, id) => `ads_meta:${sessao.papel}:${sessao.id}:${plataforma}:${id}`;
async function adsMetaSalvar(env, sessao, plataforma, id, meta) {
  try { await env.VENDETUDO_KV.put(adsMetaChave(sessao, plataforma, id), JSON.stringify(meta)); } catch {}
}
async function adsMetaLer(env, sessao, plataforma, id) {
  try { return JSON.parse((await env.VENDETUDO_KV.get(adsMetaChave(sessao, plataforma, id))) || "null"); } catch { return null; }
}
function validarCampanha(b) {
  const plataforma = limparTexto(b.plataforma, 20).toLowerCase();
  if (!["meta","google"].includes(plataforma)) return { erro: "Escolha a plataforma: Meta ou Google." };
  const nome = limparTexto(b.nome, 120);
  if (nome.length < 3) return { erro: "Informe o nome da campanha (mínimo 3 caracteres)." };
  const objetivo = limparTexto(b.objetivo, 30).toLowerCase() || "trafego";
  if (!META_OBJETIVOS[objetivo]) return { erro: "Objetivo inválido." };
  const orcamento = Number(String(b.orcamento_diario ?? "").replace(",", "."));
  if (!isFinite(orcamento) || orcamento < 1 || orcamento > 100000)
    return { erro: "Orçamento diário inválido: informe entre R$ 1 e R$ 100.000. A campanha nasce pausada, sem gastar." };
  const idadeMin = Math.min(65, Math.max(13, parseInt(b.idade_min) || 18));
  const idadeMax = Math.min(65, Math.max(idadeMin, parseInt(b.idade_max) || 65));
  return { plataforma, nome, objetivo, orcamento,
    publico: limparTexto(b.publico, 300), local: limparTexto(b.local, 160),
    palavras: limparTexto(b.palavras_chave, 500), url: limparTexto(b.url_destino, 300),
    texto_anuncio: limparTexto(b.texto_anuncio, 600),
    idade_min: idadeMin, idade_max: idadeMax };
}
async function metaListar(env, sessao) {
  const cfg = await lerCfg(env, sessao, "meta_ads");
  const conta = await metaContaCfg(cfg); if (!conta.ok) return conta;
  const fields = "id,name,objective,status,effective_status,daily_budget,lifetime_budget,created_time," +
    "insights.date_preset(last_30d){spend,impressions,clicks,actions,ctr,cpc}";
  const r = await metaFetch(conta.token, `/${conta.act}/campaigns?fields=${encodeURIComponent(fields)}&limit=100`);
  if (!r.ok) return r;
  const campanhas = [];
  for (const c of r.d.data || []) {
    const ins = c.insights?.data?.[0] || {};
    const conv = (ins.actions || []).filter(a => /lead|purchase|complete_registration|offsite_conversion/.test(a.action_type || ""))
      .reduce((t, a) => t + (Number(a.value) || 0), 0);
    const meta = await adsMetaLer(env, sessao, "meta", c.id);
    campanhas.push({ id: String(c.id), plataforma: "meta", nome: c.name || "(sem nome)",
      objetivo: OBJETIVO_ROTULO[c.objective] || c.objective || meta?.objetivo || "",
      status: c.effective_status || c.status || "", ativa: (c.effective_status || c.status) === "ACTIVE",
      orcamento_diario: c.daily_budget ? Number(c.daily_budget) / 100 : (meta?.orcamento_diario || null),
      publico: meta?.publico || "", local: meta?.local || "",
      metricas: { periodo: "30 dias", investido: Number(ins.spend) || 0,
        impressoes: Number(ins.impressions) || 0, cliques: Number(ins.clicks) || 0,
        conversoes: conv, ctr: Number(ins.ctr) || 0, cpc: Number(ins.cpc) || 0 } });
  }
  return { ok: true, conta: conta.act, campanhas };
}
async function metaCriar(env, sessao, v) {
  const cfg = await lerCfg(env, sessao, "meta_ads");
  const conta = await metaContaCfg(cfg); if (!conta.ok) return conta;
  const r = await metaFetch(conta.token, `/${conta.act}/campaigns`, { method: "POST", body: JSON.stringify({
    name: v.nome, objective: META_OBJETIVOS[v.objetivo], status: "PAUSED",
    special_ad_categories: [], daily_budget: Math.round(v.orcamento * 100),
    bid_strategy: "LOWEST_COST_WITHOUT_CAP" }) });
  if (!r.ok) return { ok: false, erro: "Meta recusou criar a campanha: " + r.erro };
  const id = String(r.d.id);
  await adsMetaSalvar(env, sessao, "meta", id, { objetivo: OBJETIVO_ROTULO[v.objetivo],
    orcamento_diario: v.orcamento, publico: v.publico, local: v.local, texto_anuncio: v.texto_anuncio, criado_em: new Date().toISOString() });
  // Conjunto pausado com o público (idade + Brasil). Cidade/raio fino e criativo
  // dependem de Página/pixel: se a Meta recusar, a campanha fica criada e avisamos.
  const otimizacao = { trafego:"LINK_CLICKS", engajamento:"POST_ENGAGEMENT", reconhecimento:"REACH",
    leads:"LEAD_GENERATION", cadastros:"LEAD_GENERATION", vendas:"OFFSITE_CONVERSIONS" }[v.objetivo];
  const conjunto = await metaFetch(conta.token, `/${conta.act}/adsets`, { method: "POST", body: JSON.stringify({
    name: v.nome + " — Público", campaign_id: id, status: "PAUSED",
    optimization_goal: otimizacao, billing_event: "IMPRESSIONS",
    targeting: { geo_locations: { countries: ["BR"] }, age_min: v.idade_min, age_max: v.idade_max } }) });
  return { ok: true, id, plataforma: "meta", status: "PAUSED",
    aviso: conjunto.ok ? "Campanha e conjunto criados PAUSADOS na Meta. Nada foi gasto; falta o criativo/anúncio antes de ativar."
      : "Campanha criada PAUSADA na Meta (nada gasto). O conjunto de público não foi criado: " + conjunto.erro +
        " Objetivos de leads/vendas costumam exigir Página/pixel — ajuste no Gerenciador ou troque o objetivo." };
}
async function googleHeadersAds(cfg) {
  const at = await googleAccessToken(cfg);
  if (!at.ok) return at;
  const headers = { authorization: `Bearer ${at.token}`, "content-type": "application/json" };
  if (cfg.login_customer_id) headers["login-customer-id"] = cfg.login_customer_id;
  return { ok: true, token: at.token, headers };
}
async function googleAdsFetch(cfg, caminho, corpo) {
  const h = await googleHeadersAds(cfg); if (!h.ok) return h;
  try {
    const r = await fetch(GOOGLE_ADS_API + caminho, { method: "POST", headers: h.headers, body: JSON.stringify(corpo || {}) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const det = d?.error?.details?.[0]?.errors?.[0]?.message;
      return { ok: false, status: r.status, erro: det || d?.error?.message || `Google Ads respondeu ${r.status}.` };
    }
    return { ok: true, d };
  } catch { return { ok: false, erro: "Falha de rede ao falar com o Google Ads." }; }
}
async function googleCfgAds(env, sessao) {
  const cfg = await lerCfg(env, sessao, "google_ads");
  if (!cfg?.refresh_token) return { ok: false, erro: "Google Ads não conectado. Use Conectar com Google em Tráfego Pago." };
  if (!cfg.customer_id) return { ok: false, erro: "Google conectado sem Customer ID. Informe o Customer ID e clique em Testar conexão." };
  return { ok: true, cfg };
}
async function googleListar(env, sessao) {
  const g = await googleCfgAds(env, sessao); if (!g.ok) return g;
  const cid = g.cfg.customer_id;
  const q = "SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, " +
    "campaign_budget.amount_micros FROM campaign WHERE campaign.status != 'REMOVED' ORDER BY campaign.id DESC LIMIT 100";
  const r = await googleAdsFetch(g.cfg, `/customers/${cid}/googleAds:search`, { query: q, pageSize: 100 });
  if (!r.ok) return r;
  const metricas = {};
  const qm = "SELECT campaign.id, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, " +
    "metrics.ctr, metrics.average_cpc FROM campaign WHERE segments.date DURING LAST_30_DAYS";
  const rm = await googleAdsFetch(g.cfg, `/customers/${cid}/googleAds:search`, { query: qm, pageSize: 1000 });
  if (rm.ok) for (const row of rm.d.results || []) {
    const id = String(row.campaign?.id || ""); if (!id) continue;
    const m = metricas[id] ||= { investido:0, impressoes:0, cliques:0, conversoes:0, ctr:0, cpc:0 };
    m.investido += (Number(row.metrics?.costMicros) || 0) / 1e6;
    m.impressoes += Number(row.metrics?.impressions) || 0;
    m.cliques += Number(row.metrics?.clicks) || 0;
    m.conversoes += Number(row.metrics?.conversions) || 0;
    m.ctr = Number(row.metrics?.ctr) || m.ctr;
    m.cpc = (Number(row.metrics?.averageCpc) || 0) / 1e6 || m.cpc;
  }
  const campanhas = [];
  for (const row of r.d.results || []) {
    const c = row.campaign || {}; const id = String(c.id || "");
    const meta = await adsMetaLer(env, sessao, "google", id);
    campanhas.push({ id, plataforma: "google", nome: c.name || "(sem nome)",
      objetivo: meta?.objetivo || OBJETIVO_ROTULO[c.advertisingChannelType] || c.advertisingChannelType || "",
      status: c.status || "", ativa: c.status === "ENABLED",
      orcamento_diario: row.campaignBudget?.amountMicros ? Number(row.campaignBudget.amountMicros) / 1e6
        : (meta?.orcamento_diario || null),
      publico: meta?.publico || "", local: meta?.local || "",
      metricas: { periodo: "30 dias", ...(metricas[id] || { investido:0, impressoes:0, cliques:0, conversoes:0, ctr:0, cpc:0 }) } });
  }
  return { ok: true, conta: fmtCustomer(cid), campanhas,
    aviso_metricas: rm.ok ? null : "Campanhas listadas, mas as métricas de 30 dias falharam: " + rm.erro };
}
async function googleCriar(env, sessao, v) {
  const g = await googleCfgAds(env, sessao); if (!g.ok) return g;
  const cid = g.cfg.customer_id;
  const orc = await googleAdsFetch(g.cfg, `/customers/${cid}/campaignBudgets:mutate`, { operations: [{ create: {
    name: v.nome + " — orçamento " + Date.now(), amountMicros: String(Math.round(v.orcamento * 1e6)),
    deliveryMethod: "STANDARD", explicitlyShared: false } }] });
  if (!orc.ok) return { ok: false, erro: "Google recusou o orçamento: " + orc.erro };
  const budgetRes = orc.d.results?.[0]?.resourceName;
  const camp = await googleAdsFetch(g.cfg, `/customers/${cid}/campaigns:mutate`, { operations: [{ create: {
    name: v.nome, status: "PAUSED", advertisingChannelType: "SEARCH", campaignBudget: budgetRes,
    manualCpc: { enhancedCpcEnabled: false },
    networkSettings: { targetGoogleSearch: true, targetSearchNetwork: true, targetContentNetwork: false } } }] });
  if (!camp.ok) return { ok: false, erro: "Google recusou criar a campanha (orçamento criado, sem gasto): " + camp.erro };
  const res = camp.d.results?.[0]?.resourceName || "";
  const id = res.split("/").pop();
  await adsMetaSalvar(env, sessao, "google", id, { objetivo: OBJETIVO_ROTULO[v.objetivo],
    orcamento_diario: v.orcamento, publico: v.publico, local: v.local, texto_anuncio: v.texto_anuncio, criado_em: new Date().toISOString() });
  // Grupo pausado + palavras-chave do público/palavras informadas (best effort).
  let aviso = "Campanha criada PAUSADA no Google Ads. Nada foi gasto; falta o anúncio antes de ativar.";
  const grupo = await googleAdsFetch(g.cfg, `/customers/${cid}/adGroups:mutate`, { operations: [{ create: {
    name: v.nome + " — Grupo", campaign: res, status: "PAUSED", type: "SEARCH_STANDARD",
    cpcBidMicros: String(Math.max(100000, Math.round(v.orcamento * 1e5))) } }] });
  if (grupo.ok) {
    const grupoRes = grupo.d.results?.[0]?.resourceName;
    const termos = (v.palavras || v.publico).split(/[,;\n]/).map(x => x.trim()).filter(x => x.length >= 2).slice(0, 10);
    if (termos.length && grupoRes) {
      const kw = await googleAdsFetch(g.cfg, `/customers/${cid}/adGroupCriteria:mutate`, { operations: termos.map(t => ({
        create: { adGroup: grupoRes, status: "PAUSED", keyword: { text: t.slice(0, 80), matchType: "BROAD" } } })) });
      aviso += kw.ok ? ` Grupo pausado com ${termos.length} palavra(s)-chave.` : " Grupo criado; palavras-chave recusadas: " + kw.erro;
    } else aviso += " Grupo pausado criado (sem palavras-chave informadas).";
  } else aviso += " O grupo não foi criado: " + grupo.erro;
  return { ok: true, id, plataforma: "google", status: "PAUSED", aviso };
}
async function adsAcao(env, sessao, b) {
  const acao = limparTexto(b.acao, 30);
  if (acao === "ads_listar") {
    const [meta, google] = await Promise.all([metaListar(env, sessao), googleListar(env, sessao)]);
    return { ok: meta.ok || google.ok,
      campanhas: [...(meta.campanhas || []), ...(google.campanhas || [])],
      erros: { meta: meta.ok ? null : meta.erro, google: google.ok ? (google.aviso_metricas || null) : google.erro },
      contas: { meta: meta.conta || null, google: google.conta || null } };
  }
  if (acao === "ads_criar") {
    const v = validarCampanha(b); if (v.erro) return { ok: false, erro: v.erro };
    return v.plataforma === "meta" ? metaCriar(env, sessao, v) : googleCriar(env, sessao, v);
  }
  const plataforma = limparTexto(b.plataforma, 20).toLowerCase();
  const id = String(b.id || "").replace(/\D/g, "");
  if (!["meta","google"].includes(plataforma) || !id) return { ok: false, erro: "Campanha inválida." };
  if (acao === "ads_status") {
    const ativar = b.status === "ativa" || b.status === "ACTIVE" || b.status === "ENABLED";
    if (plataforma === "meta") {
      const conta = await metaContaCfg(await lerCfg(env, sessao, "meta_ads")); if (!conta.ok) return conta;
      const r = await metaFetch(conta.token, `/${id}`, { method: "POST",
        body: JSON.stringify({ status: ativar ? "ACTIVE" : "PAUSED" }) });
      return r.ok ? { ok: true, id, plataforma, status: ativar ? "ACTIVE" : "PAUSED" }
                  : { ok: false, erro: "Meta recusou " + (ativar ? "ativar" : "pausar") + ": " + r.erro };
    }
    const g = await googleCfgAds(env, sessao); if (!g.ok) return g;
    const r = await googleAdsFetch(g.cfg, `/customers/${g.cfg.customer_id}/campaigns:mutate`, { operations: [{
      update: { resourceName: `customers/${g.cfg.customer_id}/campaigns/${id}`, status: ativar ? "ENABLED" : "PAUSED" },
      updateMask: "status" }] });
    return r.ok ? { ok: true, id, plataforma, status: ativar ? "ENABLED" : "PAUSED" }
                : { ok: false, erro: "Google recusou " + (ativar ? "ativar" : "pausar") + ": " + r.erro };
  }
  if (acao === "ads_excluir") {
    if (b.confirmar !== true) return { ok: false, erro: "Exclusão exige confirmação." };
    let r;
    if (plataforma === "meta") {
      const conta = await metaContaCfg(await lerCfg(env, sessao, "meta_ads")); if (!conta.ok) return conta;
      r = await metaFetch(conta.token, `/${id}`, { method: "DELETE" });
    } else {
      const g = await googleCfgAds(env, sessao); if (!g.ok) return g;
      r = await googleAdsFetch(g.cfg, `/customers/${g.cfg.customer_id}/campaigns:mutate`, { operations: [{
        remove: `customers/${g.cfg.customer_id}/campaigns/${id}` }] });
    }
    if (!r.ok) return { ok: false, erro: "Não excluiu: " + r.erro };
    try { await env.VENDETUDO_KV.delete(adsMetaChave(sessao, plataforma, id)); } catch {}
    return { ok: true, id, plataforma, excluida: true };
  }
  return { ok: false, erro: "Ação de tráfego inválida." };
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
  if (String(b.acao || "").startsWith("ads_")) {
    if (sessao.papel !== "adm") return json({ ok: false, erro: "Tráfego Pago gerenciável é só do ADM." }, 403);
    const r = await adsAcao(env, sessao, b);
    await log(env, sessao.id, b.acao, ipDe(request), r.ok ? "ok" : (r.erro || "falha"));
    return json(r, r.ok ? 200 : 400);
  }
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
  if (teste.conta_nome) cfg.conta_nome = teste.conta_nome;
  await salvarCfg(env, sessao, servico, cfg);
  await log(env, sessao.id, "conexao_" + servico, ipDe(request), teste.ok ? "ok" : "falha");
  return json({ ok: teste.ok, status: statusDe(servico, cfg), erro: teste.erro || null }, teste.ok ? 200 : 400);
}
