// POST /api/ia — IA grátis via Cloudflare Workers AI (binding AI, sem chave externa)
// Body: {tipo:"assistente"|"landing"|"agente"|"texto", prompt, contexto}
// Exige sessão (cliente ou ADM). Cota diária por plano via KV; ADM sem limite prático.
// Se o binding AI não estiver ativo, responde erro claro (front usa fallback local).
import { json, erroGenerico, lerSessao, limparTexto, log, ipDe } from "./_lib.js";

const MODELO = "@cf/meta/llama-3.1-8b-instruct";
// Cotas diárias de pedidos de IA por plano (editáveis via env IA_COTA_<PLANO> ou ADM no front)
const COTAS = { trial: 20, start: 50, pro: 200, premium: 1000, pausado: 0, adm: 5000 };

async function planoDoUsuario(env, sessao) {
  if (sessao.papel === "adm") return "adm";
  try {
    const n = await env.DB.prepare("SELECT plano FROM negocios WHERE dono_id=? LIMIT 1").bind(sessao.id).first();
    return (n && n.plano) || "trial";
  } catch { return "trial"; }
}

export async function onRequestPost({ request, env }) {
  const sessao = await lerSessao(env, request);
  if (!sessao) return json({ ok: false, erro: "Sessão expirada. Entre novamente." }, 401);
  if (!env.AI || typeof env.AI.run !== "function") {
    return json({ ok: false, erro: "IA ainda não ativada no servidor (binding AI). Ative Workers AI no painel Cloudflare.", codigo: "ia_sem_binding" }, 503);
  }
  try {
    const b = await request.json();
    const tipo = limparTexto(b.tipo, 20) || "assistente";
    const prompt = limparTexto(b.prompt, 4000);
    const contexto = limparTexto(b.contexto, 2000);
    if (!prompt) return erroGenerico();

    const plano = await planoDoUsuario(env, sessao);
    const cotaEnv = parseInt(env["IA_COTA_" + plano.toUpperCase()] || "", 10);
    const cota = Number.isFinite(cotaEnv) ? cotaEnv : (COTAS[plano] ?? COTAS.trial);
    const hoje = new Date().toISOString().slice(0, 10);
    const chaveCota = `ia_cota:${sessao.id}:${hoje}`;
    let usados = 0;
    if (env.VENDETUDO_KV) {
      usados = parseInt((await env.VENDETUDO_KV.get(chaveCota)) || "0", 10);
      if (usados >= cota) {
        return json({ ok: false, erro: `Cota diária de IA do plano ${plano} atingida (${cota}/dia). Amanhã renova ou suba de plano.`, codigo: "ia_cota", cota, usados }, 429);
      }
    }

    const sistema = {
      assistente: "Você é o assistente do VendeTudo para lojas e serviços no Brasil. Responda em português, curto e prático, usando só os números do contexto quando houver. Nunca invente vendas, preços ou resultados.",
      landing: "Você escreve textos de landing page que vende, em português do Brasil, para pequenos negócios. Entregue headline, subtítulo, 3 benefícios, oferta e FAQ curta, sem promessas falsas.",
      agente: "Você é um agente do VendeTudo (cobrança, estoque ou fiscal). Sugira a próxima ação em português, curta, sempre com aprovação humana e opt-in quando for mensagem ao cliente.",
      prospeccao: "Pesquise e organize oportunidades comerciais no Brasil. Responda SOMENTE JSON válido: {\"empresas\":[{\"nome\":\"\",\"nicho\":\"\",\"cidade\":\"\",\"estado\":\"\",\"instagram\":\"\",\"facebook\":\"\",\"site\":\"\",\"oportunidade\":\"\",\"score\":0,\"abordagem\":\"\"}]}. Não invente telefone/e-mail; campo desconhecido vazio e marque oportunidade como a confirmar.",
      produto: "Identifique o produto e responda SOMENTE JSON válido: {\"nome\":\"\",\"categoria\":\"\",\"descricao\":\"\",\"especificacoes\":\"\",\"preco_sugerido\":0,\"custo_sugerido\":0}. Preço em reais, estimativa editável.",
      ads: "Você monta campanha Meta/Google Ads para iniciante no Brasil. Responda SOMENTE JSON válido: {\"plataforma\":\"meta|google\",\"nome\":\"\",\"objetivo\":\"cadastros|leads|trafego|vendas|engajamento|reconhecimento\",\"orcamento_diario\":20,\"publico\":\"\",\"local\":\"\",\"idade_min\":18,\"idade_max\":54,\"palavras_chave\":\"termo1, termo2, termo3\",\"url_destino\":\"\",\"texto_anuncio\":\"\",\"titulos\":[\"\",\"\",\"\"],\"descricao\":\"\",\"dica_iniciante\":\"\"}. Orçamento diário baixo e realista pra teste; sem promessas de resultado, sem inventar preço/desconto.",
      texto: "Escreva em português do Brasil, claro e profissional.",
    }[tipo] || "Responda em português do Brasil, curto e prático.";

    const mensagens = [{ role: "system", content: sistema }];
    if (contexto) mensagens.push({ role: "user", content: "Contexto da operação:\n" + contexto });
    mensagens.push({ role: "user", content: prompt });

    let r;
    if (b.imagem_base64 && tipo === "produto") {
      try { const bytes = Uint8Array.from(atob(String(b.imagem_base64).slice(0, 4000000)), c => c.charCodeAt(0));
        r = await env.AI.run("@cf/meta/llama-3.2-11b-vision-instruct", { messages: mensagens, image: [...bytes], max_tokens: 600 });
      } catch { r = await env.AI.run(MODELO, { messages: mensagens, max_tokens: 600 }); }
    } else r = await env.AI.run(MODELO, { messages: mensagens, max_tokens: 900 });
    const texto = String((r && (r.response || r.result || r.text)) || "").trim();
    if (!texto) return json({ ok: false, erro: "A IA não respondeu agora. Tente novamente.", codigo: "ia_vazia" }, 502);

    if (env.VENDETUDO_KV) await env.VENDETUDO_KV.put(chaveCota, String(usados + 1), { expirationTtl: 172800 });
    await log(env, sessao.id, "ia_" + tipo, ipDe(request), plano);
    return json({ ok: true, texto, modelo: MODELO, plano, cota, usados: usados + 1, restantes: Math.max(0, cota - usados - 1) });
  } catch {
    return json({ ok: false, erro: "A IA não respondeu agora. Tente novamente.", codigo: "ia_erro" }, 502);
  }
}

export async function onRequestGet({ request, env }) {
  const sessao = await lerSessao(env, request);
  if (!sessao) return json({ ok: false, erro: "Sessão expirada. Entre novamente." }, 401);
  const plano = await planoDoUsuario(env, sessao);
  return json({ ok: true, ia_ativa: !!(env.AI && typeof env.AI.run === "function"), modelo: MODELO, plano, cota_diaria: COTAS[plano] ?? COTAS.trial });
}
