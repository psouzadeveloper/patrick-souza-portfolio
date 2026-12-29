// ProspectaAI — trial grátis de 7 dias + pagamentos automáticos (Pix/cartão).
// Trial só libera depois que o cliente cadastra/autoriza um meio de pagamento
// automático no gateway (cartão recorrente ou Pix Automático, quando o gateway
// suporta); a 1ª cobrança cai ao fim dos 7 dias e ele cancela quando quiser.
// Pix avulso do plano: webhook confirma e libera 30 dias na hora.
// Gateways configuráveis pelo ADM, credenciais cifradas no KV (nunca exibidas).
// Sem dado de cartão no nosso servidor: autorização/pagamento na página oficial.
import { json, erroGenerico, uid, lerSessao, limparTexto, log, ipDe, cifrarSegredo, decifrarSegredo } from "./_lib.js";

export const PLANOS = {
  start:   { nome: "Start",   precoCentavos: 4900,  dias: 30 },
  pro:     { nome: "Pro",     precoCentavos: 9900,  dias: 30 },
  premium: { nome: "Premium", precoCentavos: 19900, dias: 30 },
};
const GATEWAYS = ["mercadopago", "asaas", "efi", "infinitepay", "paypal", "simulado"];
const METODOS = { mercadopago: ["pix", "cartao"], asaas: ["pix", "cartao"], efi: ["pix"],
  infinitepay: ["pix", "cartao"], paypal: ["cartao"], simulado: ["pix", "cartao"] };
export const TRIAL_DIAS = 7;
// Meio automático que cada gateway realmente autoriza ANTES da 1ª cobrança:
// Mercado Pago/PayPal = cartão recorrente com trial; Efí = Pix Automático
// (Jornada 2, QR de autorização). Asaas/InfinitePay não entram no trial:
// no Asaas a autorização do Pix Automático nasce junto do 1º pagamento e o
// checkout recorrente cobra na jornada — neles vale o Pix avulso imediato.
const METODOS_AUTOMATICOS = { mercadopago: ["cartao"], paypal: ["cartao"],
  efi: ["pix_automatico"], asaas: [], infinitepay: [],
  simulado: ["cartao", "pix_automatico"] };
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
    trial_dias: TRIAL_DIAS, metodos_automaticos: METODOS_AUTOMATICOS,
    planos: Object.fromEntries(Object.entries(PLANOS).map(([k, v]) =>
      [k, { nome: v.nome, dias: v.dias, preco_centavos: cfg.precos[k] }])) };
}
const agoraISO = () => new Date().toISOString().replace("T", " ").slice(0, 19);
const maisDias = (base, dias) => new Date(base.getTime() + dias * 864e5).toISOString().replace("T", " ").slice(0, 19);
const parseData = (v) => { const d = new Date(String(v || "").replace(" ", "T") + "Z"); return isNaN(d) ? null : d; };
const buscarAssinatura = (env, id) =>
  env.DB.prepare("SELECT * FROM assinaturas WHERE id=?").bind(String(id || "")).first();
const buscarAssinaturaGateway = (env, gateway, gid) => gid
  ? env.DB.prepare("SELECT * FROM assinaturas WHERE gateway=? AND gateway_assinatura_id=? ORDER BY criado_em DESC LIMIT 1")
      .bind(gateway, String(gid)).first()
  : Promise.resolve(null);

// Trial autorizado no gateway: libera 7 dias a partir da autorização.
async function ativarTrial(env, assinatura, gatewayAssinaturaId = "", proximaCobranca = "") {
  if (!assinatura) return null;
  if (assinatura.status === "ativa" && assinatura.trial_ativado_em) return assinatura;
  if (assinatura.status === "cancelada") return assinatura;
  const agora = new Date(), fim = maisDias(agora, TRIAL_DIAS);
  await env.DB.prepare(`UPDATE assinaturas SET status='ativa', tipo='trial',
      gateway_assinatura_id=COALESCE(NULLIF(?,''), gateway_assinatura_id),
      inicio=datetime('now'), fim=?, proxima_cobranca=?, trial_ativado_em=datetime('now'),
      cancelamento_agendado=0, atualizado_em=datetime('now') WHERE id=?`)
    .bind(gatewayAssinaturaId || "", fim, proximaCobranca || fim, assinatura.id).run();
  await env.DB.prepare("UPDATE usuarios SET plano=?, ativo=1 WHERE id=?")
    .bind(assinatura.plano, assinatura.usuario_id).run();
  await log(env, assinatura.usuario_id, "trial_ativado", "",
    `${assinatura.plano}/${assinatura.metodo || ""}/${assinatura.gateway} até ${fim}`);
  return buscarAssinatura(env, assinatura.id);
}
// Cobrança recorrente aprovada (fim do trial ou renovação): registra o
// pagamento uma única vez e soma 30 dias a partir do vencimento atual.
async function registrarCobrancaRecorrente(env, assinatura, gatewayPagamentoId, valorCentavos, metodo) {
  if (!assinatura) return null;
  const gid = String(gatewayPagamentoId || "");
  if (gid) {
    const existe = await env.DB.prepare("SELECT id FROM pagamentos WHERE gateway=? AND gateway_id=?")
      .bind(assinatura.gateway, gid).first();
    if (existe) return { duplicado: true };
  }
  const agora = new Date();
  const fimAtual = parseData(assinatura.fim);
  const base = fimAtual && fimAtual > agora ? fimAtual : agora;
  const fim = maisDias(base, PLANOS[assinatura.plano]?.dias || 30);
  const pagId = uid();
  await env.DB.prepare(`INSERT INTO pagamentos (id,usuario_id,assinatura_id,plano,valor_centavos,metodo,gateway,gateway_id,status,pago_em)
    VALUES (?,?,?,?,?,?,?,?, 'pago', datetime('now'))`)
    .bind(pagId, assinatura.usuario_id, assinatura.id, assinatura.plano,
      Math.round(valorCentavos || 0), metodo || assinatura.metodo || "automatico",
      assinatura.gateway, gid).run();
  await env.DB.prepare(`UPDATE assinaturas SET status='ativa', tipo='paga', fim=?,
      proxima_cobranca=?, atualizado_em=datetime('now') WHERE id=?`)
    .bind(fim, fim, assinatura.id).run();
  await env.DB.prepare("UPDATE usuarios SET plano=?, ativo=1 WHERE id=?")
    .bind(assinatura.plano, assinatura.usuario_id).run();
  await log(env, assinatura.usuario_id, "cobranca_recorrente", "",
    `${assinatura.plano}/${assinatura.gateway} até ${fim}`);
  return { assinatura_id: assinatura.id, plano: assinatura.plano, fim };
}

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
    // Pagou avulso (ex.: Pix) durante o trial: encerra a cobrança automática
    // pra não debitar de novo no fim dos 7 dias.
    let cancelouAuto = 0;
    if (atual.gateway_assinatura_id && !atual.cancelamento_agendado) {
      try { await cancelarNoGateway(await lerCfg(env), atual); cancelouAuto = 1; } catch {}
    }
    await env.DB.prepare(`UPDATE assinaturas SET plano=?, tipo='paga', metodo=?, fim=?, gateway=?,
        proxima_cobranca=?, cancelamento_agendado=CASE WHEN ?=1 THEN 1 ELSE cancelamento_agendado END,
        atualizado_em=datetime('now') WHERE id=?`)
      .bind(plano, pagamento.metodo || "", fim, pagamento.gateway, fim, cancelouAuto, assinaturaId).run();
  } else {
    assinaturaId = uid(); fim = maisDias(agora, dias);
    await env.DB.prepare(`INSERT INTO assinaturas (id,usuario_id,plano,status,tipo,metodo,gateway,inicio,fim,proxima_cobranca)
      VALUES (?,?,?,'ativa','paga',?,?,datetime('now'),?,?)`)
      .bind(assinaturaId, pagamento.usuario_id, plano, pagamento.metodo || "", pagamento.gateway, fim, fim).run();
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
async function efiToken(cfg) {
  const base = cfg.efi.ambiente === "sandbox" ? "https://pix-h.api.efipay.com.br" : "https://pix.api.efipay.com.br";
  const rt = await fetch(base + "/oauth/token", { method: "POST",
    headers: { authorization: "Basic " + btoa(cfg.efi.client_id + ":" + cfg.efi.client_secret),
      "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "client_credentials" }) });
  const dt = await rt.json().catch(() => ({}));
  if (!dt.access_token) throw new Error("Efí recusou a autenticação (client_id/secret ou certificado mTLS). Confira no ADM.");
  return { base, token: dt.access_token };
}
async function checkoutEfi(cfg, pag, usuario, origem) {
  const { base, token: accessToken } = await efiToken(cfg);
  const dt = { access_token: accessToken };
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
// ===== Trial 7 dias: cadastrar meio automático (sem cobrar agora) =====
async function trialMercadoPago(cfg, assinatura, usuario, origem, precoCentavos) {
  const r = await fetch("https://api.mercadopago.com/preapproval", {
    method: "POST",
    headers: { authorization: "Bearer " + cfg.mercadopago.access_token, "content-type": "application/json" },
    body: JSON.stringify({
      reason: ("ProspectaAI " + PLANOS[assinatura.plano].nome).slice(0, 60),
      external_reference: assinatura.id,
      payer_email: usuario.email,
      back_url: origem + "/?trial=retorno",
      status: "pending",
      auto_recurring: { frequency: 1, frequency_type: "months",
        transaction_amount: precoCentavos / 100, currency_id: "BRL",
        free_trial: { frequency: TRIAL_DIAS, frequency_type: "days" } },
    }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.id || !d.init_point)
    throw new Error("Mercado Pago recusou a assinatura com trial. Confira o Access Token e se a conta está verificada para assinaturas.");
  return { checkout_url: d.init_point, gateway_assinatura_id: d.id,
    autorizado: d.status === "authorized", proxima_cobranca: d.next_payment_date || "" };
}
async function trialPaypal(cfg, assinatura, usuario, origem, precoCentavos) {
  const { base, token } = await paypalToken(cfg);
  const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
  const rp = await fetch(base + "/v1/catalogs/products", { method: "POST", headers,
    body: JSON.stringify({ name: "ProspectaAI " + PLANOS[assinatura.plano].nome,
      description: "ProspectaAI — prospecção de clientes", type: "SERVICE", category: "SOFTWARE" }) });
  const produto = await rp.json().catch(() => ({}));
  if (!rp.ok || !produto.id) throw new Error("PayPal recusou o produto da assinatura. Confira as credenciais no ADM.");
  const valor = (precoCentavos / 100).toFixed(2);
  const rpl = await fetch(base + "/v1/billing/plans", { method: "POST", headers,
    body: JSON.stringify({ product_id: produto.id,
      name: "ProspectaAI " + PLANOS[assinatura.plano].nome + " — 7 dias grátis",
      description: TRIAL_DIAS + " dias grátis, depois R$ " + valor + "/mês. Cancele quando quiser.",
      status: "ACTIVE",
      billing_cycles: [
        { frequency: { interval_unit: "DAY", interval_count: TRIAL_DIAS },
          tenure_type: "TRIAL", sequence: 1, total_cycles: 1,
          pricing_scheme: { fixed_price: { value: "0.00", currency_code: "BRL" } } },
        { frequency: { interval_unit: "MONTH", interval_count: 1 },
          tenure_type: "REGULAR", sequence: 2, total_cycles: 0,
          pricing_scheme: { fixed_price: { value: valor, currency_code: "BRL" } } },
      ],
      payment_preferences: { auto_bill_outstanding: true,
        setup_fee: { value: "0.00", currency_code: "BRL" },
        setup_fee_failure_action: "CONTINUE", payment_failure_threshold: 3 } }) });
  const plano = await rpl.json().catch(() => ({}));
  if (!rpl.ok || !plano.id) throw new Error("PayPal recusou o plano com trial. Confira as credenciais no ADM.");
  const rs = await fetch(base + "/v1/billing/subscriptions", { method: "POST", headers,
    body: JSON.stringify({ plan_id: plano.id, custom_id: assinatura.id,
      subscriber: { name: { given_name: (usuario.nome || "Cliente").slice(0, 60) },
        email_address: usuario.email },
      application_context: { brand_name: "ProspectaAI", locale: "pt-BR",
        shipping_preference: "NO_SHIPPING", user_action: "SUBSCRIBE_NOW",
        return_url: origem + "/?trial=retorno", cancel_url: origem + "/?trial=cancelado" } }) });
  const sub = await rs.json().catch(() => ({}));
  const aprovar = (sub.links || []).find(l => l.rel === "approve")?.href || "";
  if (!rs.ok || !sub.id || !aprovar) throw new Error("PayPal recusou a assinatura com trial. Confira as credenciais no ADM.");
  return { checkout_url: aprovar, gateway_assinatura_id: sub.id,
    autorizado: sub.status === "ACTIVE", proxima_cobranca: "" };
}
async function trialEfiPixAutomatico(cfg, assinatura, usuario, origem, precoCentavos, documento) {
  const doc = String(documento || "").replace(/\D/g, "");
  if (![11, 14].includes(doc.length))
    throw new Error("Para o Pix Automático, informe o CPF ou CNPJ do titular da conta que vai autorizar.");
  const { base, token } = await efiToken(cfg);
  const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
  const rl = await fetch(base + "/v2/locrec", { method: "POST", headers, body: "{}" });
  const loc = await rl.json().catch(() => ({}));
  if (!rl.ok || !loc.id) throw new Error("Efí recusou a location do Pix Automático (escopo payloadlocationrec.write / certificado mTLS). Confira no ADM.");
  const dataInicial = new Date(Date.now() + TRIAL_DIAS * 864e5).toISOString().slice(0, 10);
  const devedor = doc.length === 11
    ? { cpf: doc, nome: (usuario.nome || "Cliente").slice(0, 80) }
    : { cnpj: doc, nome: (usuario.empresa || usuario.nome || "Cliente").slice(0, 80) };
  const r = await fetch(base + "/v2/rec", { method: "POST", headers,
    body: JSON.stringify({
      vinculo: { contrato: assinatura.id, devedor,
        objeto: "ProspectaAI " + PLANOS[assinatura.plano].nome + " (mensal, após 7 dias grátis)" },
      calendario: { dataInicial, periodicidade: "MENSAL" },
      valor: { valorRec: (precoCentavos / 100).toFixed(2) },
      politicaRetentativa: "PERMITE_3R_7D",
      loc: loc.id }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.idRec) throw new Error("Efí recusou a recorrência do Pix Automático (conta PJ, escopos rec.write ou certificado mTLS). Confira no ADM.");
  // Jornada 2: QR só de autorização (sem pagamento agora); 1º débito na dataInicial.
  const rg = await fetch(base + "/v2/rec/" + encodeURIComponent(d.idRec), { headers });
  const dg = await rg.json().catch(() => ({}));
  const pixCopiaCola = dg?.dadosQR?.pixCopiaECola || d?.dadosQR?.pixCopiaECola || "";
  if (!pixCopiaCola) throw new Error("Efí criou a recorrência, mas não devolveu o QR de autorização. Tente novamente.");
  return { checkout_url: "", pix_copia_cola: pixCopiaCola, pix_qr_base64: "",
    gateway_assinatura_id: d.idRec, autorizado: dg.status === "APROVADA",
    proxima_cobranca: dataInicial + " 00:00:00" };
}
const CRIADORES_TRIAL = { mercadopago: trialMercadoPago, paypal: trialPaypal, efi: trialEfiPixAutomatico };

// Cancela a cobrança automática no gateway (o acesso segue até o fim do período).
async function cancelarNoGateway(cfg, assinatura) {
  const gid = assinatura.gateway_assinatura_id;
  if (!gid || assinatura.gateway === "simulado" || assinatura.gateway === "manual") return true;
  if (assinatura.gateway === "mercadopago") {
    const r = await fetch("https://api.mercadopago.com/preapproval/" + encodeURIComponent(gid), {
      method: "PUT",
      headers: { authorization: "Bearer " + cfg.mercadopago.access_token, "content-type": "application/json" },
      body: JSON.stringify({ status: "cancelled" }) });
    if (!r.ok) throw new Error("Mercado Pago não confirmou o cancelamento da assinatura.");
    return true;
  }
  if (assinatura.gateway === "paypal") {
    const { base, token } = await paypalToken(cfg);
    const r = await fetch(base + "/v1/billing/subscriptions/" + encodeURIComponent(gid) + "/cancel", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ reason: "Cancelado pelo cliente no ProspectaAI" }) });
    if (!r.ok && r.status !== 422) throw new Error("PayPal não confirmou o cancelamento da assinatura.");
    return true;
  }
  if (assinatura.gateway === "efi") {
    const { base, token } = await efiToken(cfg);
    const r = await fetch(base + "/v2/rec/" + encodeURIComponent(gid), {
      method: "PATCH",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ status: "CANCELADA" }) });
    if (!r.ok) throw new Error("Efí não confirmou o cancelamento do Pix Automático. Você também pode revogar a autorização no app do seu banco.");
    return true;
  }
  if (assinatura.gateway === "asaas") {
    const base = cfg.asaas.ambiente === "sandbox" ? "https://api-sandbox.asaas.com/v3" : "https://api.asaas.com/v3";
    const r = await fetch(base + "/subscriptions/" + encodeURIComponent(gid), {
      method: "DELETE", headers: { access_token: cfg.asaas.api_key } });
    if (!r.ok) throw new Error("Asaas não confirmou o cancelamento da assinatura.");
    return true;
  }
  return true;
}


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
    const topico = String(corpo.type || corpo.topic || url.searchParams.get("topic") || "");
    if (!(await registrarEvento(env, gateway, "mp:" + topico + ":" + dataId + ":" + (corpo.action || ""), topico)))
      return json({ ok: true, duplicado: true });
    const mpHeaders = { authorization: "Bearer " + cfg.mercadopago.access_token };
    if (topico.includes("preapproval")) {
      const r = await fetch("https://api.mercadopago.com/preapproval/" + dataId, { headers: mpHeaders });
      const pre = await r.json().catch(() => ({}));
      const assinatura = await buscarAssinatura(env, pre.external_reference) ||
        await buscarAssinaturaGateway(env, gateway, pre.id || dataId);
      if (!assinatura) return json({ ok: true, ignorado: true });
      if (pre.status === "authorized") {
        if (assinatura.status === "pendente") await ativarTrial(env, assinatura, pre.id, pre.next_payment_date || "");
        else await env.DB.prepare("UPDATE assinaturas SET gateway_assinatura_id=?, proxima_cobranca=?, atualizado_em=datetime('now') WHERE id=?")
          .bind(pre.id, pre.next_payment_date || assinatura.proxima_cobranca || "", assinatura.id).run();
      } else if (["cancelled", "paused"].includes(pre.status)) {
        await env.DB.prepare(`UPDATE assinaturas SET cancelamento_agendado=1, cancelada_em=datetime('now'),
          status=CASE WHEN status='pendente' THEN 'cancelada' ELSE status END, atualizado_em=datetime('now') WHERE id=?`)
          .bind(assinatura.id).run();
      }
      return json({ ok: true });
    }
    if (topico.includes("authorized_payment")) {
      const r = await fetch("https://api.mercadopago.com/authorized_payments/" + dataId, { headers: mpHeaders });
      const ap = await r.json().catch(() => ({}));
      const assinatura = await buscarAssinaturaGateway(env, gateway, ap.preapproval_id);
      if (!assinatura) return json({ ok: true, ignorado: true });
      const aprovado = ap.payment?.status === "approved" || ap.status === "processed";
      if (aprovado) await registrarCobrancaRecorrente(env, assinatura,
        ap.payment?.id || dataId, Math.round((ap.transaction_amount || 0) * 100), "cartao");
      return json({ ok: true });
    }
    const r = await fetch("https://api.mercadopago.com/v1/payments/" + dataId, { headers: mpHeaders });
    const p = await r.json().catch(() => ({}));
    const pag = await buscarPagamento(env, p.external_reference);
    if (!pag) {
      const assinatura = await buscarAssinatura(env, p.external_reference) ||
        await buscarAssinaturaGateway(env, gateway, p.metadata?.preapproval_id || "");
      if (assinatura && p.status === "approved")
        await registrarCobrancaRecorrente(env, assinatura, p.id,
          Math.round((p.transaction_amount || 0) * 100), "cartao");
      return json({ ok: true, ignorado: !assinatura });
    }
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
    if (!pag) {
      const subId = p.subscription || corpo.subscription?.id || corpo.checkout?.subscription || "";
      const assinatura = await buscarAssinatura(env, p.externalReference || corpo.subscription?.externalReference) ||
        await buscarAssinaturaGateway(env, gateway, subId);
      if (assinatura && subId && !assinatura.gateway_assinatura_id)
        await env.DB.prepare("UPDATE assinaturas SET gateway_assinatura_id=?, atualizado_em=datetime('now') WHERE id=?")
          .bind(subId, assinatura.id).run();
      if (assinatura && ["PAYMENT_RECEIVED", "PAYMENT_CONFIRMED"].includes(evento))
        await registrarCobrancaRecorrente(env, assinatura, p.id,
          Math.round((p.value || 0) * 100), p.billingType === "PIX" ? "pix_automatico" : "cartao");
      if (assinatura && ["SUBSCRIPTION_DELETED", "PIX_AUTOMATIC_RECURRING_AUTHORIZATION_CANCELLED"].includes(evento))
        await env.DB.prepare(`UPDATE assinaturas SET cancelamento_agendado=1, cancelada_em=datetime('now'),
          status=CASE WHEN status='pendente' THEN 'cancelada' ELSE status END, atualizado_em=datetime('now') WHERE id=?`)
          .bind(assinatura.id).run();
      return json({ ok: true, ignorado: !assinatura });
    }
    if (["PAYMENT_RECEIVED", "PAYMENT_CONFIRMED"].includes(evento)) await ativarPlano(env, pag, "asaas:" + p.id);
    else if (evento === "PAYMENT_REFUNDED") await revogarPagamento(env, pag, "asaas:refund");
    else if (evento === "PAYMENT_OVERDUE")
      await env.DB.prepare("UPDATE pagamentos SET status='expirado' WHERE id=? AND status='pendente'").bind(pag.id).run();
    return json({ ok: true });
  }
  if (gateway === "efi") {
    if (cfg.efi.webhook_token && url.searchParams.get("token") !== cfg.efi.webhook_token)
      return json({ ok: false, erro: "token inválido" }, 401);
    for (const rec of corpo.recs || corpo.recorrencias || (corpo.idRec ? [corpo] : [])) {
      if (!(await registrarEvento(env, gateway, "efi-rec:" + (rec.idRec || "") + ":" + (rec.status || ""), "rec"))) continue;
      const assinatura = await buscarAssinaturaGateway(env, gateway, rec.idRec);
      if (!assinatura) continue;
      if (rec.status === "APROVADA" && assinatura.status === "pendente")
        await ativarTrial(env, assinatura, rec.idRec, assinatura.proxima_cobranca || "");
      else if (["CANCELADA", "REJEITADA", "EXPIRADA"].includes(rec.status))
        await env.DB.prepare(`UPDATE assinaturas SET cancelamento_agendado=1, cancelada_em=datetime('now'),
          status=CASE WHEN status='pendente' THEN 'cancelada' ELSE status END, atualizado_em=datetime('now') WHERE id=?`)
          .bind(assinatura.id).run();
    }
    for (const cobr of corpo.cobrs || corpo.cobrancas || []) {
      if (!(await registrarEvento(env, gateway, "efi-cobr:" + (cobr.txid || "") + ":" + (cobr.status || ""), "cobr"))) continue;
      const assinatura = await buscarAssinaturaGateway(env, gateway, cobr.idRec);
      if (assinatura && ["CONCLUIDA", "CONCLUÍDA"].includes(cobr.status))
        await registrarCobrancaRecorrente(env, assinatura, cobr.txid,
          Math.round(parseFloat(cobr.valor?.original || cobr.valor || "0") * 100), "pix_automatico");
    }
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
    const recurso = corpo.resource || {};
    const pag = await buscarPagamento(env, recurso.custom_id);
    if (pag) {
      if (corpo.event_type === "PAYMENT.CAPTURE.COMPLETED") await ativarPlano(env, pag, "paypal");
      else if (corpo.event_type === "PAYMENT.CAPTURE.REFUNDED") await revogarPagamento(env, pag, "paypal:refund");
      return json({ ok: true });
    }
    const assinatura = await buscarAssinatura(env, recurso.custom_id) ||
      await buscarAssinaturaGateway(env, gateway, recurso.billing_agreement_id || recurso.id);
    if (!assinatura) return json({ ok: true, ignorado: true });
    if (corpo.event_type === "BILLING.SUBSCRIPTION.ACTIVATED") {
      if (assinatura.status === "pendente")
        await ativarTrial(env, assinatura, recurso.id, recurso.billing_info?.next_billing_time || "");
    } else if (["BILLING.SUBSCRIPTION.CANCELLED", "BILLING.SUBSCRIPTION.SUSPENDED",
                "BILLING.SUBSCRIPTION.EXPIRED"].includes(corpo.event_type)) {
      await env.DB.prepare(`UPDATE assinaturas SET cancelamento_agendado=1, cancelada_em=datetime('now'),
        status=CASE WHEN status='pendente' THEN 'cancelada' ELSE status END, atualizado_em=datetime('now') WHERE id=?`)
        .bind(assinatura.id).run();
    } else if (corpo.event_type === "PAYMENT.SALE.COMPLETED") {
      await registrarCobrancaRecorrente(env, assinatura, recurso.id,
        Math.round(parseFloat(recurso.amount?.total || "0") * 100), "cartao");
    } else if (corpo.event_type === "PAYMENT.SALE.REFUNDED") {
      const pagRec = await buscarPagamentoGateway(env, gateway, recurso.parent_payment || "");
      if (pagRec) await revogarPagamento(env, pagRec, "paypal:refund");
    }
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
    if (!ehAdm && ["iniciar_trial", "checkout"].includes(acao)) {
      const u = await env.DB.prepare("SELECT COALESCE(bloqueado,0) AS bloqueado FROM usuarios WHERE id=?")
        .bind(sessao.id).first().catch(() => null);
      if (u?.bloqueado) return json({ ok: false, bloqueado: true,
        erro: "Sua conta está bloqueada pelo ADM. Abra um chamado em Suporte para resolver." }, 403);
    }

    if (acao === "iniciar_trial") {
      if (ehAdm) return json({ ok: false, erro: "Trial é da conta do cliente." }, 400);
      const plano = PLANOS[b.plano] ? b.plano : "";
      const metodo = b.metodo === "pix_automatico" ? "pix_automatico" : "cartao";
      if (!plano) return json({ ok: false, erro: "Escolha um plano válido." }, 400);
      const gateway = cfg.gateway_ativo;
      if (!gateway || !cfgPublica(cfg).configurado[gateway])
        return json({ ok: false, erro: "Pagamento ainda não configurado pelo ADM. Tente mais tarde ou fale com o suporte." }, 503);
      if (!METODOS_AUTOMATICOS[gateway].includes(metodo))
        return json({ ok: false, erro: "Este gateway não autoriza " +
          (metodo === "pix_automatico" ? "Pix Automático" : "cartão recorrente") +
          " antes da primeira cobrança, então não dá pra liberar o trial por ele. Pague o plano via Pix (libera na hora) ou peça ao ADM um gateway com trial." }, 400);
      const usuario = await env.DB.prepare("SELECT id,nome,email,empresa,plano,COALESCE(bloqueado,0) AS bloqueado FROM usuarios WHERE id=?").bind(sessao.id).first();
      if (!usuario) return erroGenerico();
      if (usuario.bloqueado) return json({ ok: false, bloqueado: true, erro: "Sua conta está bloqueada pelo ADM. Abra um chamado em Suporte para resolver." }, 403);
      const vigente = await env.DB.prepare(
        "SELECT * FROM assinaturas WHERE usuario_id=? AND status='ativa' AND fim>datetime('now') ORDER BY fim DESC LIMIT 1")
        .bind(sessao.id).first();
      if (vigente) return json({ ok: false, erro: "Você já tem acesso ativo até " + vigente.fim + "." }, 400);
      const trialUsado = await env.DB.prepare(
        "SELECT id FROM assinaturas WHERE usuario_id=? AND tipo='trial' AND trial_ativado_em IS NOT NULL LIMIT 1")
        .bind(sessao.id).first();
      if (trialUsado) return json({ ok: false, erro: "Os 7 dias grátis já foram usados nesta conta. Pague um plano via Pix ou cartão para voltar." }, 400);
      // Tentativa pendente abandonada não queima o trial: substitui.
      await env.DB.prepare("UPDATE assinaturas SET status='cancelada', atualizado_em=datetime('now') WHERE usuario_id=? AND status='pendente'")
        .bind(sessao.id).run();
      const assinatura = { id: uid(), usuario_id: sessao.id, plano, metodo, gateway };
      const fimTentativo = maisDias(new Date(), TRIAL_DIAS);
      await env.DB.prepare(`INSERT INTO assinaturas
          (id,usuario_id,plano,status,tipo,metodo,gateway,inicio,fim,proxima_cobranca)
          VALUES (?,?,?,'pendente','trial',?,?,datetime('now'),?,?)`)
        .bind(assinatura.id, sessao.id, plano, metodo, gateway, fimTentativo, fimTentativo).run();
      try {
        const r = gateway === "simulado"
          ? { checkout_url: "", pix_copia_cola: metodo === "pix_automatico" ? "SIMULADO-PIX-AUTOMATICO-" + assinatura.id : "",
              gateway_assinatura_id: "sim-sub-" + assinatura.id, autorizado: false, proxima_cobranca: fimTentativo }
          : await CRIADORES_TRIAL[gateway](cfg, assinatura, usuario, url.origin, cfg.precos[plano], b.documento);
        await env.DB.prepare("UPDATE assinaturas SET gateway_assinatura_id=?, proxima_cobranca=?, atualizado_em=datetime('now') WHERE id=?")
          .bind(r.gateway_assinatura_id || "", r.proxima_cobranca || fimTentativo, assinatura.id).run();
        let ativada = null;
        if (r.autorizado) ativada = await ativarTrial(env, await buscarAssinatura(env, assinatura.id),
          r.gateway_assinatura_id, r.proxima_cobranca);
        await log(env, sessao.id, "trial_iniciado", ipDe(request), plano + "/" + metodo + "/" + gateway);
        return json({ ok: true, trial: true, trial_dias: TRIAL_DIAS, assinatura_id: assinatura.id,
          plano, metodo, gateway, simulado: gateway === "simulado",
          autorizado: !!ativada, fim: ativada?.fim || null,
          proxima_cobranca: ativada?.proxima_cobranca || r.proxima_cobranca || fimTentativo,
          preco_centavos: cfg.precos[plano], ...r,
          mensagem: ativada
            ? "Meio de pagamento autorizado: seus 7 dias grátis começaram. A primeira cobrança cai em " + (ativada.proxima_cobranca || ativada.fim) + " se não cancelar."
            : "Autorize o meio de pagamento no gateway para liberar os 7 dias grátis. Nada é cobrado agora; a primeira cobrança cai ao fim do trial se não cancelar." });
      } catch (e) {
        await env.DB.prepare("UPDATE assinaturas SET status='cancelada', atualizado_em=datetime('now') WHERE id=?")
          .bind(assinatura.id).run();
        return json({ ok: false, erro: e.message || "Gateway recusou o cadastro do meio de pagamento." }, 502);
      }
    }
    if (acao === "simular_trial") {
      if (!(cfg.gateway_ativo === "simulado" || cfg.modo_teste))
        return json({ ok: false, erro: "Simulação desligada no ADM." }, 403);
      const assinatura = await buscarAssinatura(env, b.assinatura_id);
      if (!assinatura || (!ehAdm && assinatura.usuario_id !== sessao.id)) return erroGenerico();
      const ativada = await ativarTrial(env, assinatura, assinatura.gateway_assinatura_id, "");
      return json({ ok: true, simulado: true, autorizado: !!ativada, fim: ativada?.fim || null });
    }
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
      const usuario = await env.DB.prepare("SELECT id,nome,email,plano,COALESCE(bloqueado,0) AS bloqueado FROM usuarios WHERE id=?").bind(sessao.id).first();
      if (!usuario) return erroGenerico();
      if (usuario.bloqueado) return json({ ok: false, bloqueado: true, erro: "Sua conta está bloqueada pelo ADM. Abra um chamado em Suporte para resolver." }, 403);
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
      // Minha assinatura é só do cliente; ADM gerencia em Vendas e assinantes.
      if (ehAdm) return json({ ok: false, erro: "Minha assinatura é só para clientes. No ADM, gerencie em Vendas e assinantes." }, 403);
      const usuario = await env.DB.prepare("SELECT nome,email,empresa,plano,criado_em,COALESCE(bloqueado,0) AS bloqueado,motivo_bloqueio FROM usuarios WHERE id=?").bind(sessao.id).first();
      const assinatura = await env.DB.prepare(
        `SELECT * FROM assinaturas WHERE usuario_id=?
         ORDER BY (status='ativa' AND fim>datetime('now')) DESC, (status='pendente') DESC, criado_em DESC LIMIT 1`)
        .bind(sessao.id).first();
      const trialUsado = await env.DB.prepare(
        "SELECT id FROM assinaturas WHERE usuario_id=? AND tipo='trial' AND trial_ativado_em IS NOT NULL LIMIT 1")
        .bind(sessao.id).first();
      const pagamentos = (await env.DB.prepare(
        "SELECT id,plano,valor_centavos,metodo,gateway,status,checkout_url,criado_em,pago_em FROM pagamentos WHERE usuario_id=? ORDER BY criado_em DESC LIMIT 30")
        .bind(sessao.id).all()).results || [];
      const bloqueado = !!usuario?.bloqueado;
      const ativa = !bloqueado && !!(assinatura && assinatura.status === "ativa" &&
        new Date(String(assinatura.fim).replace(" ", "T") + "Z") > new Date());
      return json({ ok: true, usuario, assinatura, ativa, acesso_liberado: ativa, bloqueado,
        motivo_bloqueio: usuario?.motivo_bloqueio || "", pagamentos,
        trial: { dias: TRIAL_DIAS, elegivel: !bloqueado && !ativa && !trialUsado,
          pendente: assinatura?.status === "pendente" ? assinatura : null,
          em_trial: !!(ativa && assinatura?.tipo === "trial") },
        ...cfgPublica(cfg) });
    }
    if (acao === "cancelar") {
      if (ehAdm) return json({ ok: false, erro: "Cancelamento é da conta do cliente. No ADM, use bloquear/revogar em Vendas e assinantes." }, 403);
      const assinatura = await env.DB.prepare(
        `SELECT * FROM assinaturas WHERE usuario_id=? AND status IN ('ativa','pendente')
         ORDER BY (status='ativa') DESC, fim DESC LIMIT 1`).bind(sessao.id).first();
      if (!assinatura) return json({ ok: false, erro: "Nenhuma assinatura ativa ou pendente." }, 400);
      if (assinatura.cancelamento_agendado && assinatura.status === "ativa")
        return json({ ok: true, mensagem: "Já está cancelado: o acesso segue até " + assinatura.fim + " e não renova." });
      try { await cancelarNoGateway(cfg, assinatura); }
      catch (e) { return json({ ok: false, erro: e.message || "Não foi possível cancelar no gateway agora. Tente de novo." }, 502); }
      if (assinatura.status === "pendente") {
        await env.DB.prepare(`UPDATE assinaturas SET status='cancelada', cancelamento_agendado=1,
          cancelada_em=datetime('now'), atualizado_em=datetime('now') WHERE id=?`).bind(assinatura.id).run();
        await log(env, sessao.id, "trial_cancelado_pendente", ipDe(request), assinatura.gateway);
        return json({ ok: true, mensagem: "Autorização cancelada. Nenhuma cobrança será feita." });
      }
      await env.DB.prepare(`UPDATE assinaturas SET cancelamento_agendado=1, cancelada_em=datetime('now'),
        atualizado_em=datetime('now') WHERE id=?`).bind(assinatura.id).run();
      await log(env, sessao.id, "assinatura_cancelada", ipDe(request),
        (assinatura.tipo || "") + "/" + assinatura.gateway + " até " + assinatura.fim);
      return json({ ok: true, mensagem: (assinatura.tipo === "trial"
        ? "Trial cancelado: nenhuma cobrança será feita. "
        : "Cancelamento confirmado: não renova. ") +
        "O acesso segue até " + assinatura.fim + "." });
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
      const assinantes = await q(`SELECT a.id,a.usuario_id,a.plano,a.status,a.tipo,a.metodo,a.gateway,a.inicio,a.fim,a.proxima_cobranca,a.cancelamento_agendado,
        u.nome,u.email,u.empresa,u.plano AS usuario_plano,COALESCE(u.bloqueado,0) AS bloqueado,u.motivo_bloqueio FROM assinaturas a JOIN usuarios u ON u.id=a.usuario_id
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
      const ativas = (await env.DB.prepare(
        "SELECT * FROM assinaturas WHERE usuario_id=? AND status IN ('ativa','pendente')").bind(usuario.id).all()).results || [];
      for (const a of ativas) { try { await cancelarNoGateway(cfg, a); } catch {} }
      await env.DB.prepare("UPDATE assinaturas SET status='cancelada', cancelamento_agendado=1, cancelada_em=datetime('now'), atualizado_em=datetime('now') WHERE usuario_id=? AND status IN ('ativa','pendente')")
        .bind(usuario.id).run();
      await env.DB.prepare("UPDATE usuarios SET plano='pausado' WHERE id=?").bind(usuario.id).run();
      await log(env, "adm", "assinatura_revogada", ipDe(request), email);
      return json({ ok: true });
    }
    if (acao === "adm_assinante_alterar") {
      // ADM altera plano/status/vencimento de um assinante específico.
      const assinatura = b.assinatura_id ? await buscarAssinatura(env, b.assinatura_id) : null;
      if (!assinatura) return json({ ok: false, erro: "Assinatura não encontrada." }, 404);
      const plano = PLANOS[b.plano] ? b.plano : assinatura.plano;
      const status = ["pendente", "ativa", "cancelada", "expirada"].includes(b.status)
        ? b.status : assinatura.status;
      const tipo = ["trial", "paga"].includes(b.tipo) ? b.tipo : assinatura.tipo;
      let fim = assinatura.fim;
      const fimPedido = limparTexto(b.fim, 30);
      if (/^\d{4}-\d{2}-\d{2}/.test(fimPedido)) {
        const d = new Date(fimPedido.slice(0, 10) + "T23:59:59Z");
        if (!isNaN(d)) fim = d.toISOString().replace("T", " ").slice(0, 19);
      } else if (Number(b.dias) > 0) {
        fim = maisDias(new Date(), Math.min(730, Math.round(Number(b.dias))));
      }
      if (status === "ativa" && !(parseData(fim) > new Date()))
        fim = maisDias(new Date(), PLANOS[plano].dias);
      if (["cancelada", "expirada"].includes(status) && assinatura.status !== status) {
        try { await cancelarNoGateway(cfg, assinatura); } catch {}
      }
      const cancelAgendado = b.cancelamento_agendado == null
        ? assinatura.cancelamento_agendado : (b.cancelamento_agendado ? 1 : 0);
      await env.DB.prepare(`UPDATE assinaturas SET plano=?, status=?, tipo=?, fim=?,
          proxima_cobranca=CASE WHEN ?='ativa' THEN ? ELSE proxima_cobranca END,
          cancelamento_agendado=?,
          cancelada_em=CASE WHEN ?='cancelada' THEN datetime('now') ELSE cancelada_em END,
          atualizado_em=datetime('now') WHERE id=?`)
        .bind(plano, status, tipo, fim, status, fim, cancelAgendado, status, assinatura.id).run();
      if (status === "ativa")
        await env.DB.prepare("UPDATE usuarios SET plano=?, ativo=1 WHERE id=?")
          .bind(plano, assinatura.usuario_id).run();
      else {
        const outra = await env.DB.prepare(
          "SELECT plano FROM assinaturas WHERE usuario_id=? AND status='ativa' AND fim>datetime('now') ORDER BY fim DESC LIMIT 1")
          .bind(assinatura.usuario_id).first();
        await env.DB.prepare("UPDATE usuarios SET plano=? WHERE id=?")
          .bind(outra?.plano || "pausado", assinatura.usuario_id).run();
      }
      await log(env, "adm", "assinante_alterado", ipDe(request),
        `${assinatura.usuario_id} ${plano}/${status} até ${fim}`);
      return json({ ok: true, assinatura: await buscarAssinatura(env, assinatura.id) });
    }
    if (acao === "adm_bloquear") {
      // Bloquear: corta o acesso pago e cancela recorrência, mas o cliente
      // ainda loga para ver Minha assinatura e abrir chamado no Suporte.
      const email = limparTexto(b.email, 140).toLowerCase();
      const usuario = b.usuario_id
        ? await env.DB.prepare("SELECT id,email FROM usuarios WHERE id=?").bind(limparTexto(b.usuario_id, 80)).first()
        : email
          ? await env.DB.prepare("SELECT id,email FROM usuarios WHERE email=?").bind(email).first()
          : null;
      if (!usuario) return json({ ok: false, erro: "Cliente não encontrado." }, 404);
      const bloquear = b.bloqueado !== false && b.bloqueado !== 0 && b.bloqueado !== "0";
      const motivo = limparTexto(b.motivo, 300);
      if (bloquear) {
        const ativas = (await env.DB.prepare(
          "SELECT * FROM assinaturas WHERE usuario_id=? AND status IN ('ativa','pendente')")
          .bind(usuario.id).all()).results || [];
        for (const a of ativas) { try { await cancelarNoGateway(cfg, a); } catch {} }
        await env.DB.prepare(`UPDATE assinaturas SET status='cancelada', cancelamento_agendado=1,
            cancelada_em=datetime('now'), atualizado_em=datetime('now')
            WHERE usuario_id=? AND status IN ('ativa','pendente')`).bind(usuario.id).run();
        await env.DB.prepare(`UPDATE usuarios SET bloqueado=1, bloqueado_em=datetime('now'),
            motivo_bloqueio=?, plano='pausado' WHERE id=?`)
          .bind(motivo || null, usuario.id).run();
      } else {
        await env.DB.prepare(`UPDATE usuarios SET bloqueado=0, bloqueado_em=NULL,
            motivo_bloqueio=NULL WHERE id=?`).bind(usuario.id).run();
      }
      await log(env, "adm", bloquear ? "cliente_bloqueado" : "cliente_desbloqueado",
        ipDe(request), usuario.email + (motivo ? " — " + motivo : ""));
      return json({ ok: true, bloqueado: bloquear, usuario_id: usuario.id });
    }
    return erroGenerico();
  } catch { return erroGenerico(); }
}
