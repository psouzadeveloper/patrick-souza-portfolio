// ProspectaAI — pagamentos automáticos (Pix/cartão), webhook libera o plano.
// Gateways configuráveis pelo ADM, credenciais cifradas no KV (nunca exibidas).
// Cada pagamento aprovado = 30 dias do plano. Sem dado de cartão no nosso servidor:
// o cliente paga na página oficial do gateway (checkout) e o webhook confirma.
import { json, erroGenerico, uid, lerSessao, limparTexto, log, ipDe, cifrarSegredo, decifrarSegredo } from "./_lib.js";

export const PLANOS = {
  start:   { nome: "Start",   precoCentavos: 4900,  dias: 30 },
  pro:     { nome: "Pro",     precoCentavos: 9900,  dias: 30 },
  premium: { nome: "Premium", precoCentavos: 19900, dias: 30 },
};
const GATEWAYS = ["mercadopago", "asaas", "efi", "infinitepay", "paypal", "simulado"];
const METODOS = { mercadopago: ["pix", "cartao"], asaas: ["pix", "cartao"], efi: ["pix"],
  infinitepay: ["pix", "cartao"], paypal: ["cartao"], simulado: ["pix", "cartao"] };
const CHAVE_CFG = "pag:cfg";

async function lerCfg(env) {
  const base = { gateway_ativo: "", modo_teste: false,
    precos: Object.fromEntries(Object.entries(PLANOS).map(([k, v]) => [k, v.precoCentavos])),
    mercadopago: {}, asaas: {}, efi: {}, infinitepay: {}, paypal: {} };
  if (!env.PROSPECTAAI_KV) return base;
  try {
    const raw = await env.PROSPECTAAI_KV.get(CHAVE_CFG);
    if (!raw) return base;
    const salvo = JSON.parse((await decifrarSegredo(env, raw)) || "{}");
    return { ...base, ...salvo, precos: { ...base.precos, ...(salvo.precos || {}) } };
  } catch { return base; }
}
async function salvarCfg(env, cfg) {
  await env.PROSPECTAAI_KV.put(CHAVE_CFG, await cifrarSegredo(env, JSON.stringify(cfg)));
}
function cfgPublica(cfg) {
  const configurado = {};
  for (const g of GATEWAYS) {
    const c = cfg[g] || {};
    configurado[g] = g === "simulado" ? true
      : g === "mercadopago" ? !!c.access_token
      : g === "asaas" ? !!c.api_key
      : g === "efi" ? !!(c.client_id && c.client_secret && c.pix_key)
      : g === "infinitepay" ? !!c.handle
      : !!(c.client_id && c.client_secret);
  }
  return { gateway_ativo: cfg.gateway_ativo || "", modo_teste: !!cfg.modo_teste,
    precos: cfg.precos, configurado, metodos: METODOS,
    planos: Object.fromEntries(Object.entries(PLANOS).map(([k, v]) =>
      [k, { nome: v.nome, dias: v.dias, preco_centavos: cfg.precos[k] }])) };
}
const agoraISO = () => new Date().toISOString().replace("T", " ").slice(0, 19);
const maisDias = (base, dias) => new Date(base.getTime() + dias * 864e5).toISOString().replace("T", " ").slice(0, 19);

// ===== Liberação / revogação (idempotente) =====
async function ativarPlano(env, pagamento, detalhe = "") {
  if (!pagamento || pagamento.status === "pago") return { jaEstava: true };
  const plano = PLANOS[pagamento.plano] ? pagamento.plano : "start";
  const dias = PLANOS[plano].dias;
  const atual = await env.DB.prepare(
    "SELECT * FROM assinaturas WHERE usuario_id=? AND status='ativa' ORDER BY fim DESC LIMIT 1")
    .bind(pagamento.usuario_id).first();
  const agora = new Date();
  let assinaturaId, fim;
  if (atual && new Date(String(atual.fim).replace(" ", "T") + "Z") > agora) {
    fim = maisDias(new Date(String(atual.fim).replace(" ", "T") + "Z"), dias);
    assinaturaId = atual.id;
    await env.DB.prepare("UPDATE assinaturas SET plano=?, fim=?, gateway=?, atualizado_em=datetime('now') WHERE id=?")
      .bind(plano, fim, pagamento.gateway, assinaturaId).run();
  } else {
    assinaturaId = uid(); fim = maisDias(agora, dias);
    await env.DB.prepare(`INSERT INTO assinaturas (id,usuario_id,plano,status,gateway,inicio,fim)
      VALUES (?,?,?,'ativa',?,datetime('now'),?)`)
      .bind(assinaturaId, pagamento.usuario_id, plano, pagamento.gateway, fim).run();
  }
  await env.DB.prepare("UPDATE pagamentos SET status='pago', pago_em=datetime('now'), assinatura_id=?, atualizado_em=datetime('now') WHERE id=?")
    .bind(assinaturaId, pagamento.id).run();
  await env.DB.prepare("UPDATE usuarios SET plano=?, ativo=1 WHERE id=?").bind(plano, pagamento.usuario_id).run();
  await log(env, pagamento.usuario_id, "pagamento_aprovado", "", `${plano} via ${pagamento.gateway} até ${fim} ${detalhe}`.trim());
  return { assinatura_id: assinaturaId, plano, fim };
}
async function revogarPagamento(env, pagamento, motivo) {
  if (!pagamento) return;
  await env.DB.prepare("UPDATE pagamentos SET status='reembolsado', atualizado_em=datetime('now') WHERE id=?").bind(pagamento.id).run();
  if (pagamento.assinatura_id)
    await env.DB.prepare("UPDATE assinaturas SET status='cancelada', atualizado_em=datetime('now') WHERE id=?").bind(pagamento.assinatura_id).run();
  await env.DB.prepare("UPDATE usuarios SET plano='pausado' WHERE id=?").bind(pagamento.usuario_id).run();
  await log(env, pagamento.usuario_id, "pagamento_reembolsado", "", motivo || pagamento.gateway);
}
async function registrarEvento(env, gateway, eventoId, tipo) {
  // Retorna false se o evento já foi processado (webhook duplicado).
  try {
    await env.DB.prepare("INSERT INTO webhook_eventos (id,gateway,evento_id,tipo) VALUES (?,?,?,?)")
      .bind(uid(), gateway, String(eventoId).slice(0, 200), limparTexto(tipo, 80)).run();
    return true;
  } catch { return false; }
}
const buscarPagamento = (env, id) =>
  env.DB.prepare("SELECT * FROM pagamentos WHERE id=?").bind(String(id || "")).first();
const buscarPagamentoGateway = (env, gateway, gid) =>
  env.DB.prepare("SELECT * FROM pagamentos WHERE gateway=? AND gateway_id=? ORDER BY criado_em DESC LIMIT 1")
    .bind(gateway, String(gid || "")).first();

// ===== Criação de checkout por gateway =====
async function checkoutMercadoPago(cfg, pag, usuario, origem) {
  const excluidos = pag.metodo === "pix"
    ? [{ id: "credit_card" }, { id: "debit_card" }, { id: "ticket" }]
    : [{ id: "bank_transfer" }, { id: "ticket" }];
  const r = await fetch("https://api.mercadopago.com/checkout/preferences", {
    method: "POST",
    headers: { authorization: "Bearer " + cfg.mercadopago.access_token, "content-type": "application/json" },
    body: JSON.stringify({
      items: [{ title: "ProspectaAI " + PLANOS[pag.plano].nome + " (30 dias)", quantity: 1,
        currency_id: "BRL", unit_price: pag.valor_centavos / 100 }],
      payer: { email: usuario.email, name: usuario.nome },
      external_reference: pag.id,
      notification_url: origem + "/api/pagamentos?webhook=mercadopago",
      back_urls: { success: origem + "/?pagamento=sucesso", pending: origem + "/?pagamento=pendente",
        failure: origem + "/?pagamento=falha" },
      auto_return: "approved",
      payment_methods: { excluded_payment_types: excluidos, installments: 1 },
    }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.init_point) throw new Error("Mercado Pago recusou o checkout. Confira o Access Token no ADM.");
  return { checkout_url: d.init_point, gateway_id: d.id || "" };
}
async function checkoutAsaas(cfg, pag, usuario, origem) {
  const base = cfg.asaas.ambiente === "sandbox" ? "https://api-sandbox.asaas.com/v3" : "https://api.asaas.com/v3";
  const headers = { access_token: cfg.asaas.api_key, "content-type": "application/json" };
  let clienteId = "";
  const busca = await fetch(base + "/customers?externalReference=" + encodeURIComponent(usuario.id), { headers });
  const achados = await busca.json().catch(() => ({}));
  clienteId = achados?.data?.[0]?.id || "";
  if (!clienteId) {
    const rc = await fetch(base + "/customers", { method: "POST", headers, body: JSON.stringify({
      name: usuario.nome || "Cliente ProspectaAI", email: usuario.email, externalReference: usuario.id }) });
    const dc = await rc.json().catch(() => ({}));
    clienteId = dc.id || "";
    if (!clienteId) throw new Error("Asaas recusou o cadastro do cliente. Confira a chave de API no ADM.");
  }
  const venc = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
  const r = await fetch(base + "/payments", { method: "POST", headers, body: JSON.stringify({
    customer: clienteId, billingType: "UNDEFINED", value: pag.valor_centavos / 100, dueDate: venc,
    description: "ProspectaAI " + PLANOS[pag.plano].nome + " (30 dias)", externalReference: pag.id,
    callback: { successUrl: origem + "/?pagamento=sucesso", autoRedirect: true } }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.id) throw new Error("Asaas recusou a cobrança. Confira a chave de API no ADM.");
  let pix = {};
  if (pag.metodo === "pix") {
    const rp = await fetch(base + "/payments/" + d.id + "/pixQrCode", { headers });
    const dp = await rp.json().catch(() => ({}));
    if (dp.payload) pix = { pix_copia_cola: dp.payload, pix_qr_base64: dp.encodedImage || "" };
  }
  return { checkout_url: d.invoiceUrl || "", gateway_id: d.id, ...pix };
}
async function checkoutEfi(cfg, pag, usuario, origem) {
  const base = cfg.efi.ambiente === "sandbox" ? "https://pix-h.api.efipay.com.br" : "https://pix.api.efipay.com.br";
  const auth = btoa(cfg.efi.client_id + ":" + cfg.efi.client_secret);
  const rt = await fetch(base + "/oauth/token", { method: "POST",
    headers: { authorization: "Basic " + auth, "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "client_credentials" }) });
  const dt = await rt.json().catch(() => ({}));
  if (!dt.access_token) throw new Error("Efí recusou a autenticação (client_id/secret ou certificado mTLS). Confira no ADM.");
  const txid = pag.id.replace(/-/g, "").slice(0, 32);
  const r = await fetch(base + "/v2/cob/" + txid, { method: "PUT",
    headers: { authorization: "Bearer " + dt.access_token, "content-type": "application/json" },
    body: JSON.stringify({ calendario: { expiracao: 3600 },
      valor: { original: (pag.valor_centavos / 100).toFixed(2) }, chave: cfg.efi.pix_key,
      solicitacaoPagador: "ProspectaAI " + PLANOS[pag.plano].nome + " (30 dias)" }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.pixCopiaECola) throw new Error("Efí recusou a cobrança Pix. Confira chave Pix e certificado no ADM.");
  return { checkout_url: "", gateway_id: txid, pix_copia_cola: d.pixCopiaECola, pix_qr_base64: "" };
}
async function checkoutInfinitePay(cfg, pag, usuario, origem) {
  const r = await fetch("https://api.infinitepay.io/invoices/public/checkout/links", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ handle: cfg.infinitepay.handle,
      items: [{ quantity: 1, price: pag.valor_centavos,
        description: "ProspectaAI " + PLANOS[pag.plano].nome + " (30 dias)" }],
      order_nsu: pag.id, redirect_url: origem + "/?pagamento=sucesso",
      webhook_url: origem + "/api/pagamentos?webhook=infinitepay",
      customer: { name: usuario.nome || "", email: usuario.email } }) });
  const d = await r.json().catch(() => ({}));
  const url = d.url || d.checkout_url || d.link || "";
  if (!r.ok || !url) throw new Error("InfinitePay recusou o link. Confira o handle ($usuario) no ADM.");
  return { checkout_url: url, gateway_id: d.slug || d.id || "" };
}
async function paypalToken(cfg) {
  const base = cfg.paypal.ambiente === "sandbox" ? "https://api-m.sandbox.paypal.com" : "https://api-m.paypal.com";
  const r = await fetch(base + "/v1/oauth2/token", { method: "POST",
    headers: { authorization: "Basic " + btoa(cfg.paypal.client_id + ":" + cfg.paypal.client_secret),
      "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" });
  const d = await r.json().catch(() => ({}));
  if (!d.access_token) throw new Error("PayPal recusou a autenticação. Confira Client ID/Secret no ADM.");
  return { base, token: d.access_token };
}
async function checkoutPaypal(cfg, pag, usuario, origem) {
  const { base, token } = await paypalToken(cfg);
  const r = await fetch(base + "/v2/checkout/orders", { method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ intent: "CAPTURE",
      purchase_units: [{ custom_id: pag.id, description: "ProspectaAI " + PLANOS[pag.plano].nome + " (30 dias)",
        amount: { currency_code: "BRL", value: (pag.valor_centavos / 100).toFixed(2) } }],
      application_context: { return_url: origem + "/?pagamento=paypal", cancel_url: origem + "/?pagamento=falha",
        user_action: "PAY_NOW" } }) });
  const d = await r.json().catch(() => ({}));
  const aprovar = (d.links || []).find(l => l.rel === "approve")?.href || "";
  if (!r.ok || !aprovar) throw new Error("PayPal recusou o pedido. Confira as credenciais no ADM.");
  return { checkout_url: aprovar, gateway_id: d.id || "" };
}
const CRIADORES = { mercadopago: checkoutMercadoPago, asaas: checkoutAsaas, efi: checkoutEfi,
  infinitepay: checkoutInfinitePay, paypal: checkoutPaypal };

// ===== Webhooks =====
async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}
async function webhook(env, request, gateway, url) {
  const cfg = await lerCfg(env);
  const corpo = await request.json().catch(() => ({}));
  if (gateway === "mercadopago") {
    const dataId = corpo?.data?.id || url.searchParams.get("data.id") || "";
    if (cfg.mercadopago.webhook_secret) {
      const assinatura = request.headers.get("x-signature") || "";
      const ts = (assinatura.match(/ts=([^,]+)/) || [])[1] || "";
      const v1 = (assinatura.match(/v1=([^,]+)/) || [])[1] || "";
      const manifesto = `id:${String(dataId).toLowerCase()};request-id:${request.headers.get("x-request-id") || ""};ts:${ts};`;
      if (!v1 || (await hmacHex(cfg.mercadopago.webhook_secret, manifesto)) !== v1)
        return json({ ok: false, erro: "assinatura inválida" }, 401);
    }
    if (!dataId || !cfg.mercadopago.access_token) return json({ ok: true, ignorado: true });
    if (!(await registrarEvento(env, gateway, "mp:" + dataId + ":" + (corpo.action || corpo.type || ""), corpo.type || "")))
      return json({ ok: true, duplicado: true });
    const r = await fetch("https://api.mercadopago.com/v1/payments/" + dataId,
      { headers: { authorization: "Bearer " + cfg.mercadopago.access_token } });
    const p = await r.json().catch(() => ({}));
    const pag = await buscarPagamento(env, p.external_reference);
    if (!pag) return json({ ok: true, ignorado: true });
    if (p.status === "approved" && Math.round((p.transaction_amount || 0) * 100) >= pag.valor_centavos)
      await ativarPlano(env, pag, "mp:" + dataId);
    else if (["refunded", "charged_back"].includes(p.status)) await revogarPagamento(env, pag, "mp:" + p.status);
    else if (["rejected", "cancelled"].includes(p.status))
      await env.DB.prepare("UPDATE pagamentos SET status='recusado' WHERE id=? AND status='pendente'").bind(pag.id).run();
    return json({ ok: true });
  }
  if (gateway === "asaas") {
    if (cfg.asaas.webhook_token && request.headers.get("asaas-access-token") !== cfg.asaas.webhook_token)
      return json({ ok: false, erro: "token inválido" }, 401);
    const evento = corpo.event || "", p = corpo.payment || {};
    if (!(await registrarEvento(env, gateway, "asaas:" + (p.id || "") + ":" + evento, evento)))
      return json({ ok: true, duplicado: true });
    const pag = await buscarPagamento(env, p.externalReference) || await buscarPagamentoGateway(env, gateway, p.id);
    if (!pag) return json({ ok: true, ignorado: true });
    if (["PAYMENT_RECEIVED", "PAYMENT_CONFIRMED"].includes(evento)) await ativarPlano(env, pag, "asaas:" + p.id);
    else if (evento === "PAYMENT_REFUNDED") await revogarPagamento(env, pag, "asaas:refund");
    else if (evento === "PAYMENT_OVERDUE")
      await env.DB.prepare("UPDATE pagamentos SET status='expirado' WHERE id=? AND status='pendente'").bind(pag.id).run();
    return json({ ok: true });
  }
  if (gateway === "efi") {
    if (cfg.efi.webhook_token && url.searchParams.get("token") !== cfg.efi.webhook_token)
      return json({ ok: false, erro: "token inválido" }, 401);
    for (const pix of corpo.pix || []) {
      if (!(await registrarEvento(env, gateway, "efi:" + (pix.endToEndId || pix.txid || ""), "pix"))) continue;
      const pag = await buscarPagamentoGateway(env, gateway, pix.txid);
      if (pag && Math.round(parseFloat(pix.valor || "0") * 100) >= pag.valor_centavos)
        await ativarPlano(env, pag, "efi:" + (pix.endToEndId || ""));
    }
    return json({ ok: true });
  }
  if (gateway === "infinitepay") {
    const orderNsu = corpo.order_nsu || "";
    if (!(await registrarEvento(env, gateway, "ip:" + (corpo.transaction_nsu || orderNsu), "pago")))
      return json({ ok: true, duplicado: true });
    const pag = await buscarPagamento(env, orderNsu);
    if (!pag) return json({ ok: true, ignorado: true });
    // Confirma no servidor da InfinitePay antes de liberar (webhook sem assinatura).
    const r = await fetch("https://api.infinitepay.io/invoices/public/checkout/payment_check", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ handle: cfg.infinitepay.handle, order_nsu: orderNsu,
        transaction_nsu: corpo.transaction_nsu || "", slug: corpo.invoice_slug || corpo.slug || "" }) });
    const d = await r.json().catch(() => ({}));
    if (d.paid && (d.paid_amount ?? pag.valor_centavos) >= pag.valor_centavos)
      await ativarPlano(env, pag, "infinitepay");
    return json({ ok: true });
  }
  if (gateway === "paypal") {
    if (!cfg.paypal.webhook_id) return json({ ok: false, erro: "webhook_id não configurado" }, 503);
    const { base, token } = await paypalToken(cfg);
    const rv = await fetch(base + "/v1/notifications/verify-webhook-signature", { method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ auth_algo: request.headers.get("paypal-auth-algo"),
        cert_url: request.headers.get("paypal-cert-url"),
        transmission_id: request.headers.get("paypal-transmission-id"),
        transmission_sig: request.headers.get("paypal-transmission-sig"),
        transmission_time: request.headers.get("paypal-transmission-time"),
        webhook_id: cfg.paypal.webhook_id, webhook_event: corpo }) });
    const dv = await rv.json().catch(() => ({}));
    if (dv.verification_status !== "SUCCESS") return json({ ok: false, erro: "assinatura inválida" }, 401);
    if (!(await registrarEvento(env, gateway, "pp:" + (corpo.id || ""), corpo.event_type || "")))
      return json({ ok: true, duplicado: true });
    const pag = await buscarPagamento(env, corpo.resource?.custom_id);
    if (!pag) return json({ ok: true, ignorado: true });
    if (corpo.event_type === "PAYMENT.CAPTURE.COMPLETED") await ativarPlano(env, pag, "paypal");
    else if (corpo.event_type === "PAYMENT.CAPTURE.REFUNDED") await revogarPagamento(env, pag, "paypal:refund");
    return json({ ok: true });
  }
  return json({ ok: false, erro: "gateway desconhecido" }, 400);
}

// ===== Ações do cliente / ADM =====
export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const cfg = await lerCfg(env);
  return json({ ok: true, ...cfgPublica(cfg),
    webhooks: Object.fromEntries(GATEWAYS.filter(g => g !== "simulado")
      .map(g => [g, url.origin + "/api/pagamentos?webhook=" + g])) });
}
export async function onRequestPost({ request, env }) {
  const url = new URL(request.url);
  const gw = url.searchParams.get("webhook");
  try {
    if (gw) return await webhook(env, request, gw, url);
    const b = await request.json().catch(() => ({}));
    const acao = limparTexto(b.acao, 40);
    const cfg = await lerCfg(env);
    if (acao === "planos") return json({ ok: true, ...cfgPublica(cfg) });

    const sessao = await lerSessao(env, request);
    if (!sessao) return json({ ok: false, erro: "Sessão expirada. Entre novamente." }, 401);
    const ehAdm = sessao.papel === "adm";

    if (acao === "checkout") {
      if (ehAdm) return json({ ok: false, erro: "Checkout é da conta do cliente. No ADM, use Liberar plano ou o modo teste." }, 400);
      const plano = PLANOS[b.plano] ? b.plano : "";
      const metodo = b.metodo === "cartao" ? "cartao" : "pix";
      if (!plano) return json({ ok: false, erro: "Escolha um plano válido." }, 400);
      const gateway = cfg.gateway_ativo;
      if (!gateway || !cfgPublica(cfg).configurado[gateway])
        return json({ ok: false, erro: "Pagamento ainda não configurado pelo ADM. Tente mais tarde ou fale com o suporte." }, 503);
      if (!METODOS[gateway].includes(metodo))
        return json({ ok: false, erro: "Este gateway aceita só " + METODOS[gateway].join(" / ") + "." }, 400);
      const usuario = await env.DB.prepare("SELECT id,nome,email,plano FROM usuarios WHERE id=?").bind(sessao.id).first();
      if (!usuario) return erroGenerico();
      const pag = { id: uid(), usuario_id: sessao.id, plano, metodo, gateway,
        valor_centavos: cfg.precos[plano] };
      await env.DB.prepare(`INSERT INTO pagamentos (id,usuario_id,plano,valor_centavos,metodo,gateway,status,expira_em)
        VALUES (?,?,?,?,?,?,'pendente',datetime('now','+1 day'))`)
        .bind(pag.id, pag.usuario_id, plano, pag.valor_centavos, metodo, gateway).run();
      try {
        const r = gateway === "simulado"
          ? { checkout_url: "", gateway_id: "sim-" + pag.id,
              pix_copia_cola: "SIMULADO-PROSPECTAAI-" + pag.id, pix_qr_base64: "" }
          : await CRIADORES[gateway](cfg, pag, usuario, url.origin);
        await env.DB.prepare("UPDATE pagamentos SET gateway_id=?, checkout_url=? WHERE id=?")
          .bind(r.gateway_id || "", r.checkout_url || "", pag.id).run();
        await log(env, sessao.id, "checkout_criado", ipDe(request), plano + "/" + metodo + "/" + gateway);
        return json({ ok: true, pagamento_id: pag.id, plano, metodo, gateway,
          valor_centavos: pag.valor_centavos, simulado: gateway === "simulado", ...r });
      } catch (e) {
        await env.DB.prepare("UPDATE pagamentos SET status='recusado' WHERE id=?").bind(pag.id).run();
        return json({ ok: false, erro: e.message || "Gateway recusou o checkout." }, 502);
      }
    }
    if (acao === "simular_pago") {
      if (!(cfg.gateway_ativo === "simulado" || cfg.modo_teste))
        return json({ ok: false, erro: "Simulação desligada no ADM." }, 403);
      const pag = await buscarPagamento(env, b.pagamento_id);
      if (!pag || (!ehAdm && pag.usuario_id !== sessao.id)) return erroGenerico();
      const r = await ativarPlano(env, pag, "simulado");
      return json({ ok: true, simulado: true, ...r });
    }
    if (acao === "minha_assinatura") {
      if (ehAdm) return json({ ok: true, adm: true, ...cfgPublica(cfg) });
      const usuario = await env.DB.prepare("SELECT nome,email,empresa,plano,criado_em FROM usuarios WHERE id=?").bind(sessao.id).first();
      const assinatura = await env.DB.prepare(
        "SELECT * FROM assinaturas WHERE usuario_id=? ORDER BY criado_em DESC LIMIT 1").bind(sessao.id).first();
      const pagamentos = (await env.DB.prepare(
        "SELECT id,plano,valor_centavos,metodo,gateway,status,checkout_url,criado_em,pago_em FROM pagamentos WHERE usuario_id=? ORDER BY criado_em DESC LIMIT 30")
        .bind(sessao.id).all()).results || [];
      const ativa = !!(assinatura && assinatura.status === "ativa" &&
        new Date(String(assinatura.fim).replace(" ", "T") + "Z") > new Date());
      return json({ ok: true, usuario, assinatura, ativa, pagamentos, ...cfgPublica(cfg) });
    }
    if (acao === "cancelar") {
      const assinatura = await env.DB.prepare(
        "SELECT * FROM assinaturas WHERE usuario_id=? AND status='ativa' ORDER BY fim DESC LIMIT 1").bind(sessao.id).first();
      if (!assinatura) return json({ ok: false, erro: "Nenhuma assinatura ativa." }, 400);
      await env.DB.prepare("UPDATE assinaturas SET cancelamento_agendado=1, atualizado_em=datetime('now') WHERE id=?")
        .bind(assinatura.id).run();
      return json({ ok: true, mensagem: "Cancelamento agendado: o acesso segue até " + assinatura.fim + " e não renova." });
    }

    // ===== ADM: configuração, vendas e assinantes =====
    if (!ehAdm) return json({ ok: false, erro: "Só o ADM." }, 403);
    if (acao === "adm_config_get") {
      const pub = cfgPublica(cfg);
      const campos = {};
      for (const g of GATEWAYS) {
        campos[g] = {};
        for (const [k, v] of Object.entries(cfg[g] || {}))
          campos[g][k] = /token|secret|key/i.test(k) ? (v ? "•••• configurado" : "") : v;
      }
      return json({ ok: true, ...pub, campos,
        webhooks: Object.fromEntries(GATEWAYS.filter(g => g !== "simulado")
          .map(g => [g, url.origin + "/api/pagamentos?webhook=" + g])) });
    }
    if (acao === "adm_config_salvar") {
      const novo = { ...cfg };
      if (GATEWAYS.includes(b.gateway_ativo)) novo.gateway_ativo = b.gateway_ativo;
      if (b.gateway_ativo === "") novo.gateway_ativo = "";
      novo.modo_teste = !!b.modo_teste;
      if (b.precos) for (const p of Object.keys(PLANOS)) {
        const v = Math.round(Number(b.precos[p]));
        if (v >= 100 && v <= 1000000) novo.precos[p] = v;
      }
      for (const g of GATEWAYS) {
        if (!b[g] || typeof b[g] !== "object") continue;
        novo[g] = { ...(cfg[g] || {}) };
        for (const [k, v] of Object.entries(b[g])) {
          const texto = limparTexto(v, 500);
          if (!texto || texto.includes("••••")) continue; // campo vazio/mascarado mantém o salvo
          novo[g][k] = texto;
        }
      }
      await salvarCfg(env, novo);
      await log(env, "adm", "pagamentos_config", ipDe(request), "gateway ativo: " + (novo.gateway_ativo || "nenhum"));
      return json({ ok: true, ...cfgPublica(novo) });
    }
    if (acao === "adm_vendas") {
      const q = async (sql, args = []) => (await env.DB.prepare(sql).bind(...args).all()).results || [];
      const um = async (sql) => (await env.DB.prepare(sql).first()) || {};
      const totais = await um(`SELECT
        COALESCE(SUM(CASE WHEN status='pago' THEN valor_centavos END),0) receita_total,
        COALESCE(SUM(CASE WHEN status='pago' AND pago_em >= datetime('now','start of month') THEN valor_centavos END),0) receita_mes,
        SUM(CASE WHEN status='pago' THEN 1 ELSE 0 END) vendas_pagas,
        SUM(CASE WHEN status='pendente' THEN 1 ELSE 0 END) pendentes FROM pagamentos`);
      const assinantesAtivos = await um(
        "SELECT COUNT(DISTINCT usuario_id) c FROM assinaturas WHERE status='ativa' AND fim > datetime('now')");
      const assinantes = await q(`SELECT a.id,a.plano,a.status,a.gateway,a.inicio,a.fim,a.cancelamento_agendado,
        u.nome,u.email,u.empresa FROM assinaturas a JOIN usuarios u ON u.id=a.usuario_id
        ORDER BY a.criado_em DESC LIMIT 200`);
      const pagamentos = await q(`SELECT p.id,p.plano,p.valor_centavos,p.metodo,p.gateway,p.status,p.criado_em,p.pago_em,
        u.nome,u.email FROM pagamentos p LEFT JOIN usuarios u ON u.id=p.usuario_id
        ORDER BY p.criado_em DESC LIMIT 100`);
      const porPlano = await q(`SELECT plano, COUNT(*) vendas, COALESCE(SUM(valor_centavos),0) receita
        FROM pagamentos WHERE status='pago' GROUP BY plano`);
      return json({ ok: true, totais: { ...totais, assinantes_ativos: assinantesAtivos.c || 0 },
        assinantes, pagamentos, por_plano: porPlano, ...cfgPublica(cfg) });
    }
    if (acao === "adm_liberar") {
      const email = limparTexto(b.email, 120).toLowerCase();
      const plano = PLANOS[b.plano] ? b.plano : "";
      if (!email || !plano) return json({ ok: false, erro: "Informe e-mail do cliente e plano." }, 400);
      const usuario = await env.DB.prepare("SELECT id FROM usuarios WHERE email=?").bind(email).first();
      if (!usuario) return json({ ok: false, erro: "Cliente não encontrado com esse e-mail (precisa ter conta)." }, 404);
      const pag = { id: uid(), usuario_id: usuario.id, plano, metodo: "manual", gateway: "manual",
        valor_centavos: 0, status: "pendente" };
      await env.DB.prepare(`INSERT INTO pagamentos (id,usuario_id,plano,valor_centavos,metodo,gateway,status)
        VALUES (?,?,?,0,'manual','manual','pendente')`).bind(pag.id, usuario.id, plano).run();
      const r = await ativarPlano(env, pag, "liberado pelo ADM");
      return json({ ok: true, ...r });
    }
    if (acao === "adm_revogar") {
      const email = limparTexto(b.email, 120).toLowerCase();
      const usuario = await env.DB.prepare("SELECT id FROM usuarios WHERE email=?").bind(email).first();
      if (!usuario) return json({ ok: false, erro: "Cliente não encontrado." }, 404);
      await env.DB.prepare("UPDATE assinaturas SET status='cancelada', atualizado_em=datetime('now') WHERE usuario_id=? AND status='ativa'")
        .bind(usuario.id).run();
      await env.DB.prepare("UPDATE usuarios SET plano='pausado' WHERE id=?").bind(usuario.id).run();
      await log(env, "adm", "assinatura_revogada", ipDe(request), email);
      return json({ ok: true });
    }
    return erroGenerico();
  } catch { return erroGenerico(); }
}
