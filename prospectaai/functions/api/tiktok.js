// ProspectaAI — TikTok Ads POR USUÁRIO (Marketing API oficial v1.3)
// Cada um conecta a PRÓPRIA conta: a do ADM é só dele, cliente nunca usa
// nem vê a conta do ADM (gasto de anúncio sai da conta de quem ativou).
// Conectar conta (OAuth auth_code ou access token + advertiser_id), criar
// campanha SEMPRE pausada (operation_status=DISABLE), listar, métricas e
// pausar/excluir. Ativar exige confirmação explícita de gasto. Sem scraping,
// sem senha do TikTok: só token oficial, cifrado AES-GCM no KV, nunca exibido.
import { json, lerSessao, exigirAcesso, limparTexto, log, ipDe, cifrarSegredo, decifrarSegredo } from "./_lib.js";
const BASE = "https://business-api.tiktok.com/open_api/v1.3";
// Chave por usuário. A antiga chave global (quando o TikTok era do ADM para
// todos) migra SÓ para a conta do ADM — cliente jamais lê a conta do ADM.
const chaveDe = (s) => `conexao:${s.papel}:${s.id}:tiktok_ads`;
const CHAVE_GLOBAL_ANTIGA = "api:global:tiktok_ads";
const CHAVE_LEGADA_ADM = "conexao:adm:adm:tiktok_ads";
async function lerCfg(env, s) {
  if (!env.PROSPECTAAI_KV) return null;
  try { let raw = await env.PROSPECTAAI_KV.get(chaveDe(s));
    if (!raw && s.papel === "adm") {
      raw = await env.PROSPECTAAI_KV.get(CHAVE_GLOBAL_ANTIGA) ||
            await env.PROSPECTAAI_KV.get(CHAVE_LEGADA_ADM);
      if (raw) await env.PROSPECTAAI_KV.put(chaveDe(s), raw); }
    if (!raw) return null;
    const t = await decifrarSegredo(env, raw); return t ? JSON.parse(t) : null; } catch { return null; }
}
async function salvarCfg(env, s, cfg) {
  await env.PROSPECTAAI_KV.put(chaveDe(s), await cifrarSegredo(env, JSON.stringify(cfg)));
}
const statusDe = (cfg, papel) => ({ servico: "tiktok_ads", global: false,
  pode_configurar: true, conectado: !!(cfg && cfg.testado_ok),
  configurado: !!cfg,
  advertiser_id: cfg?.advertiser_id || "",
  conta_nome: cfg?.conta_nome || "",
  moeda: cfg?.moeda || "",
  fuso: cfg?.fuso || "",
  testado_em: cfg?.testado_em || null, erro: cfg?.erro || null });

async function ttFetch(token, caminho, { metodo = "GET", corpo = null, params = null } = {}) {
  const qs = params ? "?" + new URLSearchParams(params).toString() : "";
  try {
    const r = await fetch(BASE + caminho + qs, { method: metodo,
      headers: { "Access-Token": token, "content-type": "application/json" },
      body: corpo ? JSON.stringify(corpo) : undefined });
    const d = await r.json().catch(() => ({}));
    // TikTok: code 0 = sucesso; demais = erro com message.
    if (!r.ok || (d.code !== undefined && d.code !== 0))
      return { ok: false, status: r.status, codigo: d.code ?? null,
        erro: erroTikTok(d.code, d.message || ("TikTok respondeu " + r.status + ".")) };
    return { ok: true, d: d.data ?? d };
  } catch { return { ok: false, erro: "Falha de rede ao falar com o TikTok Ads." }; }
}
function erroTikTok(codigo, msg) {
  const m = String(msg || "").slice(0, 260), low = m.toLowerCase();
  if (codigo === 40105 || low.includes("access token") || low.includes("unauthorized"))
    return "Token do TikTok inválido ou expirado. Gere um novo acesso no TikTok for Business (app aprovado) e conecte de novo.";
  if (low.includes("permission") || low.includes("scope"))
    return "Sem permissão no TikTok Ads: o app precisa de acesso de Marketing API aprovado e a conta de anúncios precisa autorizar o app. (" + m + ")";
  if (low.includes("budget"))
    return "Orçamento recusado pelo TikTok (mínimo varia por moeda/conta): " + m;
  if (low.includes("advertiser"))
    return "Conta de anúncios (advertiser_id) recusada: confira o ID e se o token tem acesso a ela. (" + m + ")";
  return "TikTok Ads: " + m;
}

async function testarConta(token, advertiserId) {
  const r = await ttFetch(token, "/advertiser/info/", { params: { advertiser_ids: JSON.stringify([advertiserId]) } });
  if (!r.ok) return r;
  const lista = Array.isArray(r.d) ? r.d : (r.d.list || []);
  const conta = lista[0];
  if (!conta) return { ok: false, erro: "TikTok não retornou essa conta de anúncios para o token informado." };
  return { ok: true, conta_nome: conta.name || conta.advertiser_name || "",
    moeda: conta.currency || "", fuso: conta.timezone || "" };
}

// OAuth oficial: auth_code (da URL de autorização do app) -> access token.
async function trocarAuthCode(appId, appSecret, authCode) {
  try {
    const r = await fetch(BASE + "/oauth2/access_token/", { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_id: appId, secret: appSecret, auth_code: authCode }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.code !== 0 || !d.data?.access_token)
      return { ok: false, erro: erroTikTok(d.code, d.message || "Não foi possível trocar o código de autorização.") };
    return { ok: true, token: d.data.access_token,
      advertiser_ids: (d.data.advertiser_ids || []).map(String) };
  } catch { return { ok: false, erro: "Falha de rede ao falar com o TikTok Ads." }; }
}

const OBJETIVOS = { trafego: "TRAFFIC", alcance: "REACH", visualizacoes: "VIDEO_VIEWS",
  engajamento: "ENGAGEMENT", leads: "LEAD_GENERATION", vendas: "PRODUCT_SALES",
  conversoes: "WEB_CONVERSIONS" };

async function criarCampanhaPausada(cfg, b) {
  const nome = limparTexto(b.nome, 120);
  if (nome.length < 3) return { ok: false, erro: "Informe o nome da campanha (mínimo 3 caracteres)." };
  const objetivo = OBJETIVOS[limparTexto(b.objetivo, 30).toLowerCase()] || "TRAFFIC";
  const orcamento = Math.round((parseFloat(String(b.orcamento_dia || "").replace(",", ".")) || 0) * 100) / 100;
  if (!(orcamento > 0)) return { ok: false, erro: "Informe o orçamento diário (ex.: 50). A campanha nasce pausada, sem gasto." };
  if (orcamento > 100000) return { ok: false, erro: "Orçamento diário acima do limite de segurança (100.000). Confira o valor." };
  const corpo = { advertiser_id: cfg.advertiser_id, campaign_name: nome, objective_type: objetivo,
    budget_mode: "BUDGET_MODE_DAY", budget: orcamento,
    operation_status: "DISABLE" }; // sempre pausada: ativar é passo separado com confirmação
  const r = await ttFetch(cfg.token, "/campaign/create/", { metodo: "POST", corpo });
  if (!r.ok) return r;
  return { ok: true, campanha: { id: String(r.d.campaign_id || ""), nome, objetivo,
    orcamento_dia: orcamento, status: "PAUSADA" },
    aviso: "Campanha criada PAUSADA no TikTok Ads (sem gasto). Grupo de anúncios, vídeo e segmentação fina você completa no Ads Manager ou numa próxima etapa; só ative após revisar orçamento e criativo." };
}

async function listarCampanhas(cfg) {
  const r = await ttFetch(cfg.token, "/campaign/get/", { params: {
    advertiser_id: cfg.advertiser_id, page: "1", page_size: "50" } });
  if (!r.ok) return r;
  const lista = r.d.list || [];
  return { ok: true, campanhas: lista.map((c) => ({ id: String(c.campaign_id || ""),
    nome: c.campaign_name || "", objetivo: c.objective_type || "",
    orcamento: c.budget ?? null, budget_mode: c.budget_mode || "",
    status: c.operation_status === "ENABLE" ? "ATIVA" : "PAUSADA",
    criado_em: c.create_time || "" })) };
}

async function metricas(cfg, b) {
  const dias = Math.min(90, Math.max(1, parseInt(b.dias) || 30));
  const fim = new Date(), ini = new Date(Date.now() - (dias - 1) * 86400000);
  const fmt = (d) => d.toISOString().slice(0, 10);
  const r = await ttFetch(cfg.token, "/report/integrated/get/", { params: {
    advertiser_id: cfg.advertiser_id, report_type: "BASIC", data_level: "AUCTION_CAMPAIGN",
    dimensions: JSON.stringify(["campaign_id"]),
    metrics: JSON.stringify(["campaign_name", "spend", "impressions", "clicks", "ctr", "cpc", "conversion"]),
    start_date: fmt(ini), end_date: fmt(fim), page: "1", page_size: "50" } });
  if (!r.ok) return r;
  const lista = r.d.list || [];
  const linhas = lista.map((x) => { const m = x.metrics || {}, dim = x.dimensions || {};
    return { id: String(dim.campaign_id || ""), nome: m.campaign_name || "",
      gasto: parseFloat(m.spend) || 0, impressoes: parseInt(m.impressions) || 0,
      cliques: parseInt(m.clicks) || 0, ctr: parseFloat(m.ctr) || 0,
      cpc: parseFloat(m.cpc) || 0, conversoes: parseFloat(m.conversion) || 0 }; });
  const total = linhas.reduce((a, l) => ({ gasto: a.gasto + l.gasto,
    impressoes: a.impressoes + l.impressoes, cliques: a.cliques + l.cliques,
    conversoes: a.conversoes + l.conversoes }), { gasto: 0, impressoes: 0, cliques: 0, conversoes: 0 });
  return { ok: true, periodo: { inicio: fmt(ini), fim: fmt(fim), dias }, linhas, total };
}

async function mudarStatus(cfg, b) {
  const id = limparTexto(b.campaign_id, 40);
  if (!/^\d+$/.test(id)) return { ok: false, erro: "Campanha inválida." };
  const acao = limparTexto(b.acao_status, 20).toLowerCase();
  const mapa = { pausar: "DISABLE", ativar: "ENABLE", excluir: "DELETE" };
  if (!mapa[acao]) return { ok: false, erro: "Ação inválida: pausar, ativar ou excluir." };
  if (acao === "ativar" && b.confirmacao_gasto !== true)
    return { ok: false, erro: "Ativar gasta dinheiro de verdade. Confirme o gasto para ativar." };
  const r = await ttFetch(cfg.token, "/campaign/status/update/", { metodo: "POST",
    corpo: { advertiser_id: cfg.advertiser_id, campaign_ids: [id], operation_status: mapa[acao] } });
  if (!r.ok) return r;
  return { ok: true, status: acao === "ativar" ? "ATIVA" : acao === "excluir" ? "EXCLUIDA" : "PAUSADA" };
}

// ADS IA (gerador local, sem custo): oferta/cidade/orçamento -> plano revisável.
function adsIa(b) {
  const oferta = limparTexto(b.oferta, 160), cidade = limparTexto(b.cidade, 80);
  const nicho = limparTexto(b.nicho, 80);
  const mensal = parseFloat(String(b.orcamento_mensal || "").replace(",", ".")) || 0;
  if (oferta.length < 5) return { ok: false, erro: "Descreva a oferta (ex.: site com agendamento pelo WhatsApp para estética automotiva)." };
  const diario = mensal > 0 ? Math.max(20, Math.round((mensal / 30) * 100) / 100) : 50;
  const objetivo = /whatsapp|orcamento|orçamento|lead|contato/i.test(oferta) ? "leads" : "trafego";
  const nome = ("ProspectaAI | " + (nicho || oferta).slice(0, 40) + (cidade ? " | " + cidade : "")).slice(0, 120);
  return { ok: true, plano: { nome, objetivo, orcamento_dia: diario,
    publico: "Brasil" + (cidade ? " com foco em " + cidade + " e região (ajuste o raio no Ads Manager)" : "") +
      ", 25–54 anos, interesses do nicho" + (nicho ? " (" + nicho + ")" : ""),
    gancho: "Você de " + (cidade || "perto") + ": " + oferta.charAt(0).toLowerCase() + oferta.slice(1) + " — veja em 15 segundos.",
    texto: oferta + (cidade ? " em " + cidade : "") + ". Chama no botão e pede seu orçamento sem compromisso.",
    cta: objetivo === "leads" ? "Enviar mensagem" : "Saiba mais",
    roteiro: ["0–3s: gancho falando pra câmera", "3–10s: mostra o resultado/serviço real",
      "10–20s: prova (antes/depois, depoimento ou tela)", "20–30s: CTA com urgência honesta"] },
    aviso: "Plano gerado localmente para revisão: confira orçamento, público e vídeo antes de criar. A campanha nasce pausada." };
}

export async function onRequestGet({ request, env }) {
  const sessao = await lerSessao(env, request);
  if (!sessao) return json({ ok: false, erro: "Sessão expirada. Entre novamente." }, 401);
  const semAcesso = await exigirAcesso(env, sessao); if (semAcesso) return semAcesso;
  return json({ ok: true, status: statusDe(await lerCfg(env, sessao), sessao.papel) });
}
export async function onRequestPost({ request, env }) {
  const sessao = await lerSessao(env, request);
  if (!sessao) return json({ ok: false, erro: "Sessão expirada. Entre novamente." }, 401);
  const semAcesso = await exigirAcesso(env, sessao); if (semAcesso) return semAcesso;
  if (!env.PROSPECTAAI_KV || !env.SESSION_SECRET)
    return json({ ok: false, erro: "Backend sem KV/SESSION_SECRET configurado." }, 503);
  const b = await request.json().catch(() => ({}));
  const acao = limparTexto(b.acao, 40);

  if (acao === "ads_ia") return json(adsIa(b));

  // Cada um configura e comanda a PRÓPRIA conta (ativar gasta dela, com
  // confirmação explícita em mudarStatus). Ninguém toca na conta alheia.
  if (acao === "conectar" || acao === "desconectar") {
    if (acao === "desconectar") { await env.PROSPECTAAI_KV.delete(chaveDe(sessao));
      if (sessao.papel === "adm") { // não ressuscita pela chave antiga
        await env.PROSPECTAAI_KV.delete(CHAVE_GLOBAL_ANTIGA);
        await env.PROSPECTAAI_KV.delete(CHAVE_LEGADA_ADM); }
      await log(env, sessao.id, "tiktok_desconectar", ipDe(request), "ok");
      return json({ ok: true, status: statusDe(null, sessao.papel) }); }
    const anterior = await lerCfg(env, sessao);
    let token = String(b.token || "").trim() || anterior?.token || "";
    let advertiserId = limparTexto(b.advertiser_id, 40).replace(/\D/g, "") || anterior?.advertiser_id || "";
    // Caminho OAuth: app_id + secret + auth_code -> token (secret não é salvo).
    if (b.auth_code) {
      const appId = limparTexto(b.app_id, 40), appSecret = String(b.app_secret || "").trim();
      if (!appId || !appSecret) return json({ ok: false, erro: "Para conectar pelo código de autorização, informe App ID e App Secret do seu app TikTok for Business." }, 400);
      const troca = await trocarAuthCode(appId, appSecret, limparTexto(b.auth_code, 200));
      if (!troca.ok) return json({ ok: false, erro: troca.erro }, 400);
      token = troca.token;
      if (!advertiserId && troca.advertiser_ids.length) advertiserId = troca.advertiser_ids[0];
      if (!advertiserId) return json({ ok: false, erro: "Autorização ok, mas nenhuma conta de anúncios veio nela. Informe o Advertiser ID." }, 400);
    }
    if (!token) return json({ ok: false, erro: "Cole o Access Token oficial do TikTok Ads ou use o código de autorização (OAuth)." }, 400);
    if (!/^\d{5,}$/.test(advertiserId)) return json({ ok: false, erro: "Informe o Advertiser ID (número da conta de anúncios no TikTok Ads Manager)." }, 400);
    const teste = await testarConta(token, advertiserId);
    const cfg = { token, advertiser_id: advertiserId, testado_ok: teste.ok,
      testado_em: new Date().toISOString(), erro: teste.erro || null,
      conta_nome: teste.conta_nome || "", moeda: teste.moeda || "", fuso: teste.fuso || "" };
    await salvarCfg(env, sessao, cfg);
    await log(env, sessao.id, "tiktok_conectar", ipDe(request), teste.ok ? "ok" : "falha");
    return json({ ok: teste.ok, status: statusDe(cfg, sessao.papel), erro: teste.erro || null }, teste.ok ? 200 : 400);
  }

  const cfg = await lerCfg(env, sessao);
  if (!cfg?.token || !cfg?.advertiser_id)
    return json({ ok: false, erro: "Sua conta TikTok Ads não está conectada. Conecte a sua própria conta na aba Tráfego TikTok (a conta do ADM é só dele)." }, 400);
  let r;
  if (acao === "criar_campanha") r = await criarCampanhaPausada(cfg, b);
  else if (acao === "listar") r = await listarCampanhas(cfg);
  else if (acao === "metricas") r = await metricas(cfg, b);
  else if (acao === "status") r = await mudarStatus(cfg, b);
  else return json({ ok: false, erro: "Ação inválida." }, 400);
  await log(env, sessao.id, "tiktok_" + acao, ipDe(request), r.ok ? "ok" : (r.erro || "falha"));
  return json(r, r.ok ? 200 : 400);
}
