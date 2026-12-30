// ProspectaAI — busca gratuita Web pública/CNPJ + OpenStreetMap (sem chave/cartão),
// Google Places opcional como fallback e Meta oficial. APIs do ADM globais cifradas.
// Credenciais cifradas no KV, configuradas só pelo ADM e usadas por todos os clientes sem exibição.
import { json, lerSessao, exigirAcesso, limparTexto, log, ipDe, cifrarSegredo, decifrarSegredo } from "./_lib.js";
const SERVICOS=["google_places","meta_api"];
const chaveGlobal=(sv)=>`api:global:${sv}`;
const chaveLegadaAdm=(sv)=>`conexao:adm:adm:${sv}`;
async function lerCfg(env,s,sv){ if(!env.PROSPECTAAI_KV) return null; try{
  let raw=await env.PROSPECTAAI_KV.get(chaveGlobal(sv));
  if(!raw){ raw=await env.PROSPECTAAI_KV.get(chaveLegadaAdm(sv));
    if(raw) await env.PROSPECTAAI_KV.put(chaveGlobal(sv),raw); }
  if(!raw)return null; const t=await decifrarSegredo(env,raw); return t?JSON.parse(t):null;}catch{return null;} }
async function salvarCfg(env,s,sv,cfg){ await env.PROSPECTAAI_KV.put(chaveGlobal(sv), await cifrarSegredo(env,JSON.stringify(cfg))); }
const statusDe=(sv,cfg,papel)=>({servico:sv,global:true,pode_configurar:papel==="adm",
  conectado:!!(cfg&&cfg.testado_ok&&cfg.meta_validade?.valido!==false),configurado:!!cfg,
  conta:papel==="adm"?(cfg?.conta||""):"",conta_nome:papel==="adm"?(cfg?.conta_nome||""):"",
  testado_em:cfg?.testado_em||null,erro:papel==="adm"?(cfg?.erro||null):null,
  // Validade do token Meta (debug_token): só ADM vê; token nunca sai do backend.
  token_validade:papel==="adm"&&sv==="meta_api"?(cfg?.meta_validade||null):null});
const META_GRAPH="https://graph.facebook.com/v21.0";
async function metaFetch(token,caminho,opcoes={}){ const ctrl=new AbortController(); const timer=setTimeout(()=>ctrl.abort(),7000);
  try{const r=await fetch(META_GRAPH+caminho,{...opcoes,signal:ctrl.signal,headers:{authorization:`Bearer ${token}`,"content-type":"application/json",...(opcoes.headers||{})}});
    const d=await r.json().catch(()=>({}));
    if(!r.ok||d.error) return {ok:false,status:r.status,codigo:d.error?.code||null,subcodigo:d.error?.error_subcode||null,
      erro:d.error?.error_user_msg||d.error?.message||`Meta respondeu ${r.status}.`};
    return {ok:true,d};
  }catch(e){return {ok:false,erro:e?.name==="AbortError"?"Meta demorou demais para responder (timeout de 7s).":"Falha de rede ao falar com a Meta."};}
  finally{clearTimeout(timer);} }
// Validade do token via /debug_token (server-side; token nunca retornado).
// expires_at=0 => sem expiração (ex.: usuário do sistema). Cache de 5 min no cfg.
async function metaValidade(token){
  const agora=new Date().toISOString();
  const ctrl=new AbortController(); const timer=setTimeout(()=>ctrl.abort(),7000);
  try{
    const u=META_GRAPH+"/debug_token?input_token="+encodeURIComponent(token)+
      "&access_token="+encodeURIComponent(token);
    const r=await fetch(u,{signal:ctrl.signal,headers:{"content-type":"application/json"}});
    const d=await r.json().catch(()=>({})); const t=d.data||{};
    if(!r.ok||d.error||typeof t.is_valid!=="boolean")
      return {valido:null,expira_em:null,sem_expiracao:false,acesso_dados_expira_em:null,
        emitido_em:null,tipo:null,app:null,escopos:[],verificado_em:agora,
        erro:String(d.error?.message||t.error?.message||"Meta não confirmou a validade do token.").split(token).join("[token]")};
    const iso=(seg)=>seg?new Date(seg*1000).toISOString():null;
    return {valido:t.is_valid,expira_em:iso(t.expires_at),sem_expiracao:t.expires_at===0,
      acesso_dados_expira_em:iso(t.data_access_expires_at),emitido_em:iso(t.issued_at),
      tipo:t.type||null,app:t.application||null,escopos:Array.isArray(t.scopes)?t.scopes:[],
      verificado_em:agora,erro:t.is_valid?null:String(t.error?.message||"Token Meta inválido/expirado.").split(token).join("[token]")};
  }catch(e){return {valido:null,expira_em:null,sem_expiracao:false,acesso_dados_expira_em:null,
    emitido_em:null,tipo:null,app:null,escopos:[],verificado_em:agora,
    erro:e?.name==="AbortError"?"Meta demorou para confirmar a validade (timeout de 7s).":"Falha de rede ao confirmar a validade na Meta."};}
  finally{clearTimeout(timer);} }
async function metaValidadeAtual(env,sessao,cfg){
  if(!cfg?.token) return cfg;
  const ver=cfg.meta_validade?.verificado_em?Date.parse(cfg.meta_validade.verificado_em):0;
  if(Date.now()-ver<5*60*1000) return cfg;
  cfg.meta_validade=await metaValidade(cfg.token);
  if(cfg.meta_validade.valido===false){cfg.testado_ok=false;cfg.erro=cfg.meta_validade.erro;}
  try{await salvarCfg(env,sessao,"meta_api",cfg);}catch{}
  return cfg; }
// ===== Prospecção Inteligente: Web pública/CNPJ + OSM grátis + Google fallback + Meta =====
// Web pública: NÃO raspa a página de resultados do Google (robots/termos
// vedam coleta automatizada de /search). Descobre empresas ativas por
// nicho+cidade em APIs públicas de CNPJ (Receita/dados abertos) e completa
// telefone/e-mail; site/redes só do site público da empresa, respeitando
// robots.txt. Sem login, sem captcha, sem cartão e sem API paga.
// OSM: Nominatim localiza a cidade (cache KV) e Overpass busca empresas por
// nicho/cidade, sem chave nem cartão. Google só entra se pedido e Web/OSM falhar
// ou voltar vazio (fallback), usando a chave global cifrada do ADM.
// Meta: contas conectadas (/me/accounts), Instagram Business Discovery por @
// exato e Pages Search somente se o app tiver Page Public Content Access.
// NUNCA: lista de seguidores, scraping com login, spam/blast. Contato é 1 a 1
// manual (WhatsApp/e-mail/Direct) e captação de seguidor só com opt-in.
const PLACES_FIELDS = "places.id,places.displayName,places.formattedAddress,places.types," +
  "places.businessStatus,places.nationalPhoneNumber,places.internationalPhoneNumber," +
  "places.websiteUri,places.rating,places.userRatingCount,places.googleMapsUri,places.regularOpeningHours," +
  "nextPageToken";
function erroPlaces(status, d) {
  const msg = String(d?.error?.message || d?.error?.status || "").slice(0, 240);
  const low = msg.toLowerCase();
  if (status === 400 && (low.includes("api key") || low.includes("api_key")))
    return "Chave do Google Places inválida. Confira a chave em Google Cloud → Credenciais (sem espaços) e se ela permite a Places API (New).";
  if (status === 403 && low.includes("billing"))
    return "Google Places exige faturamento ativo no projeto do Google Cloud. Ative o billing do projeto (há franquia mensal) e teste de novo.";
  if (status === 403)
    return "Google recusou a Places API (403)" + (msg ? ": " + msg : "") +
      ". Ative a Places API (New) no projeto e confira a restrição da chave.";
  if (status === 429) return "Cota do Google Places atingida por agora. Aguarde e tente de novo.";
  return "Google Places respondeu " + status + (msg ? ": " + msg : "") + ".";
}
async function placesSearch(chaveApi, consulta, limite) {
  // Places (New) entrega no máximo 20 por página: para a quantidade pedida
  // (até 100) pagina com nextPageToken, sem inventar resultado quando acaba.
  const alvo = Math.min(100, Math.max(1, parseInt(limite) || 10));
  const places = [];
  let pageToken = "";
  while (places.length < alvo) {
    let r, d;
    try {
      const corpo = { textQuery: consulta, languageCode: "pt-BR", regionCode: "BR",
        pageSize: Math.min(20, alvo - places.length), rankPreference: "RELEVANCE" };
      if (pageToken) corpo.pageToken = pageToken;
      r = await fetch("https://places.googleapis.com/v1/places:searchText", {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": chaveApi, "x-goog-fieldmask": PLACES_FIELDS },
        body: JSON.stringify(corpo) });
      d = await r.json().catch(() => ({}));
    } catch {
      if (places.length) break;
      return { ok: false, erro: "Falha de rede ao falar com o Google Places." };
    }
    if (!r.ok) {
      if (places.length) break; // página seguinte falhou: entrega o que já veio
      return { ok: false, erro: erroPlaces(r.status, d) };
    }
    const pagina = Array.isArray(d.places) ? d.places : [];
    places.push(...pagina);
    pageToken = d.nextPageToken || "";
    if (!pagina.length || !pageToken) break;
  }
  return { ok: true, places: places.slice(0, alvo) };
}
const urlSeguraPublica = (valor) => {
  try {
    const u = new URL(String(valor || ""));
    if (!["http:", "https:"].includes(u.protocol)) return null;
    const h = u.hostname.toLowerCase();
    if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return null;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
      const [a, b] = h.split(".").map(Number);
      if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) ||
          (a === 192 && b === 168) || (a === 169 && b === 254)) return null;
    }
    if (h.includes(":")) return null;
    return u;
  } catch { return null; }
};
function extrairContatoPublico(html) {
  const txt = String(html || "").slice(0, 350000);
  const emails = [];
  const pushEmail = (v) => {
    let e = "";
    try { e = decodeURIComponent(String(v || "")).trim().toLowerCase(); } catch { e = String(v || "").trim().toLowerCase(); }
    e = e.replace(/^mailto:/, "").split("?")[0].replace(/[),.;]+$/, "");
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(e)) return;
    if (/(example|exemplo|seudominio|yourdomain|sentry|wixpress|wordpress|schema\.org|googleapis|gstatic|\.png$|\.jpg$|\.gif$|\.svg$)/.test(e)) return;
    if (!emails.includes(e)) emails.push(e);
  };
  for (const m of txt.matchAll(/mailto:([^"'<>\s]+)/gi)) pushEmail(m[1]);
  for (const m of txt.matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi)) pushEmail(m[0]);
  emails.sort((a, b) => {
    const peso = (e) => /^(contato|comercial|vendas|atendimento|oi|ola|hello|info)@/.test(e) ? 0 : 1;
    return peso(a) - peso(b);
  });
  let instagram = "", facebook = "";
  for (const m of txt.matchAll(/https?:\/\/(?:www\.)?instagram\.com\/([a-z0-9._]{2,30})/gi)) {
    const h = m[1].toLowerCase();
    if (!["p","reel","reels","explore","accounts","stories","direct"].includes(h)) { instagram = h; break; }
  }
  for (const m of txt.matchAll(/https?:\/\/(?:www\.|m\.)?facebook\.com\/([a-z0-9._-]{2,60})/gi)) {
    const h = m[1].toLowerCase();
    if (!["sharer","share","plugins","dialog","login","groups","events","watch","marketplace"].includes(h)) { facebook = h; break; }
  }
  return { email: emails[0] || "", instagram, facebook };
}
function robotsPermite(txt, caminho) {
  // Parser mínimo do Robots Exclusion Protocol: grupos User-agent
  // prospectaai/*, regra mais longa vence, Allow vence empate.
  const grupos = []; let atual = null;
  for (const linhaBruta of String(txt || "").split(/\r?\n/)) {
    const linha = linhaBruta.replace(/#.*$/, "").trim();
    const m = linha.match(/^([a-z-]+)\s*:\s*(.*)$/i); if (!m) continue;
    const campo = m[1].toLowerCase(), valor = m[2].trim();
    if (campo === "user-agent") {
      if (!atual || atual.regras.length) { atual = { agentes: [], regras: [] }; grupos.push(atual); }
      atual.agentes.push(valor.toLowerCase());
    } else if (atual && (campo === "allow" || campo === "disallow")) {
      atual.regras.push({ tipo: campo, padrao: valor });
    }
  }
  const especifico = grupos.filter((g) => g.agentes.includes("prospectaai"));
  const aplicaveis = especifico.length ? especifico : grupos.filter((g) => g.agentes.includes("*"));
  let melhor = null;
  for (const g of aplicaveis) for (const regra of g.regras) {
    if (!regra.padrao) continue;
    const fim = regra.padrao.endsWith("$");
    const base = fim ? regra.padrao.slice(0, -1) : regra.padrao;
    const re = new RegExp("^" + base.split("*").map((x) =>
      x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + (fim ? "$" : ""));
    if (!re.test(caminho)) continue;
    const peso = base.length;
    if (!melhor || peso > melhor.peso || (peso === melhor.peso && regra.tipo === "allow"))
      melhor = { peso, tipo: regra.tipo };
  }
  return !melhor || melhor.tipo === "allow";
}
async function contatoDoSite(site) {
  const vazio = { email: "", instagram: "", facebook: "", texto: "", url_final: "" };
  const u = urlSeguraPublica(site);
  if (!u) return vazio;
  if (/(instagram|facebook)\.com$/.test(u.hostname)) return vazio;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  const headers = { "user-agent": "ProspectaAI/1.0 (contato publico da empresa)", accept: "text/html" };
  try {
    // robots.txt primeiro: 401/403 = não visitar; ausência/erro = permitido.
    try {
      const rb = await fetch(u.origin + "/robots.txt", { redirect: "follow", signal: ctrl.signal,
        headers: { ...headers, accept: "text/plain" } });
      if (rb.status === 401 || rb.status === 403) return vazio;
      if (rb.ok && !robotsPermite(await rb.text(), u.pathname || "/")) return vazio;
    } catch (e) { if (e?.name === "AbortError") return vazio; }
    const r = await fetch(u.toString(), { redirect: "follow", signal: ctrl.signal, headers });
    if (!r.ok || !String(r.headers.get("content-type") || "").includes("text/html")) return vazio;
    const html = await r.text();
    return { ...extrairContatoPublico(html),
      texto: html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 30000),
      url_final: r.url || u.toString() };
  } catch { return vazio; }
  finally { clearTimeout(timer); }
}
function scoreProspeccao(e) {
  let score = 45; const sinais = [];
  if (!e.site) { score += 18; sinais.push("Sem site localizado"); }
  if (!e.email) { score += 6; sinais.push("Sem e-mail público localizado"); }
  if (!e.instagram && !e.facebook) { score += 10; sinais.push("Sem rede social localizada"); }
  if (e.telefone) { score += 8; sinais.push("Telefone público disponível"); }
  if (e.rating != null && e.rating < 4.2) { score += 8; sinais.push("Avaliação abaixo de 4,2"); }
  if (e.avaliacoes != null && e.avaliacoes < 30) { score += 7; sinais.push("Poucas avaliações"); }
  if (e.rating != null && e.rating >= 4.7 && (e.avaliacoes || 0) >= 100) { score -= 8; sinais.push("Presença forte nas avaliações"); }
  if (e.seguidores != null && e.seguidores < 1000) { score += 6; sinais.push("Audiência social ainda pequena"); }
  return { score: Math.max(5, Math.min(98, score)), sinais };
}
async function prospeccaoGoogle(env, sessao, v) {
  const cfg = await lerCfg(env, sessao, "google_places");
  if (!cfg?.token) return { ok: false, empresas: [],
    erro: sessao.papel==="adm" ? "Google Places não conectado. Cole a chave global da Places API (New) em Conexões (fica cifrada e vale para todos os clientes)." : "Google Places ainda não foi configurado pelo ADM." };
  const consulta = v.nicho + " em " + v.cidade + (v.estado ? " " + v.estado : "");
  const r = await placesSearch(cfg.token, consulta, v.limite);
  if (!r.ok) return { ok: false, empresas: [], erro: r.erro };
  const empresas = r.places.map((p) => ({
    id: "google:" + (p.id || p.displayName?.text || ""), fonte: "Google Places",
    nome: p.displayName?.text || "Empresa", nicho: v.nicho, cidade: v.cidade, estado: v.estado,
    endereco: p.formattedAddress || "", telefone: p.nationalPhoneNumber || p.internationalPhoneNumber || "",
    email: "", site: p.websiteUri || "", rating: p.rating ?? null,
    avaliacoes: p.userRatingCount ?? null, maps_url: p.googleMapsUri || "",
    status: p.businessStatus || "", aberto_agora: p.regularOpeningHours?.openNow ?? null,
    instagram: "", facebook: "", seguidores: null, foto: "" }));
  // E-mail/redes só quando a própria empresa expõe na página inicial do site.
  // Com quantidade até 100, completa só as 24 primeiras (limite de
  // subrequisições/tempo do Workers); o restante volta com os dados da fonte.
  const completar = empresas.slice(0, 24);
  for (let i = 0; i < completar.length; i += 8) {
    await Promise.all(completar.slice(i, i + 8).map(async (e) => {
      if (!e.site) return;
      const c = await contatoDoSite(e.site);
      e.email = c.email; e.instagram = c.instagram; e.facebook = c.facebook;
    }));
  }
  for (const e of empresas) Object.assign(e, scoreProspeccao(e));
  return { ok: true, empresas };
}

// ===== OpenStreetMap (Overpass + Nominatim): grátis, sem chave/cartão =====
// Nicho em português -> tags OSM. Sem correspondência, cai para nome do local.
const OSM_NICHOS = [
  [/estetica automotiva|lava.?jato|lavagem|detailing/, ['amenity=car_wash','shop=car_repair','shop=car']],
  [/oficina|mecanica|autopecas|borracharia|funilaria/, ['shop=car_repair','shop=car_parts','craft=car_repair']],
  [/barbearia|barbeiro/, ['shop=hairdresser']],
  [/salao|beleza|estetica|cabelo|manicure|unha/, ['shop=beauty','shop=hairdresser','shop=cosmetics']],
  [/academia|musculacao|crossfit|pilates|yoga/, ['leisure=fitness_centre','leisure=sports_centre','sport=fitness']],
  [/restaurante|comida|almoco|marmita/, ['amenity=restaurant','amenity=fast_food','amenity=food_court']],
  [/pizzaria|pizza/, ['amenity=restaurant','amenity=fast_food']],
  [/hamburguer|lanche|burger/, ['amenity=fast_food','amenity=restaurant']],
  [/cafe|cafeteria|padaria|confeitaria|bolo/, ['amenity=cafe','shop=bakery','shop=confectionery']],
  [/bar|boteco|pub|cerveja/, ['amenity=bar','amenity=pub','amenity=biergarten']],
  [/farmacia|drogaria/, ['amenity=pharmacy']],
  [/mercado|supermercado|mercearia|atacado/, ['shop=supermarket','shop=convenience','shop=wholesale']],
  [/pet|veterinari|racao/, ['shop=pet','amenity=veterinary']],
  [/hotel|pousada|hospedagem|hostel/, ['tourism=hotel','tourism=guest_house','tourism=hostel','tourism=motel']],
  [/dentista|odonto/, ['amenity=dentist','healthcare=dentist']],
  [/clinica|medico|saude|hospital|fisioterapia|psicolog/, ['amenity=clinic','healthcare=clinic','amenity=doctors','amenity=hospital']],
  [/advogad|advocacia|juridico/, ['office=lawyer']],
  [/contabil|contador|contabilidade/, ['office=accountant']],
  [/imobiliaria|imovel|corretor/, ['office=estate_agent']],
  [/escola|colegio|curso|educacao|faculdade/, ['amenity=school','amenity=college','amenity=kindergarten','amenity=language_school']],
  [/igreja|templo/, ['amenity=place_of_worship']],
  [/roupa|moda|vestuario|calcado|sapato/, ['shop=clothes','shop=shoes','shop=fashion']],
  [/moveis|decoracao|colchao/, ['shop=furniture','shop=houseware']],
  [/drywall|gesso|gesseiro|divisoria|forro|steel frame|construcao a seco|placa de gesso/,
    ['craft=plasterer','shop=building_materials','shop=doityourself','craft=builder','office=construction_company']],
  [/eletricista|eletrica|instalacao eletrica/, ['craft=electrician','shop=electrical']],
  [/encanador|hidraulica|desentupidora/, ['craft=plumber']],
  [/pintor|pintura/, ['craft=painter','shop=paint']],
  [/serralheria|serralheiro|esquadria/, ['craft=metal_construction','craft=blacksmith','shop=hardware']],
  [/vidracaria|vidraceiro|vidro/, ['craft=glaziery','shop=glaziery']],
  [/marcenaria|marceneiro|movel planejado/, ['craft=carpenter','craft=cabinet_maker','shop=furniture']],
  [/pedreiro|empreiteira|construtora|reforma/, ['craft=builder','office=construction_company','shop=building_materials']],
  [/material de construcao|construcao|ferragem/, ['shop=doityourself','shop=hardware','shop=building_materials']],
  [/informatica|celular|assistencia tecnica|eletronico/, ['shop=computer','shop=mobile_phone','shop=electronics','craft=electronics_repair']],
  [/grafica|impressao|papelaria/, ['shop=copyshop','shop=stationery','craft=printshop']],
  [/flor|floricultura/, ['shop=florist']],
  [/otica|oculos/, ['shop=optician']],
  [/joia|relogio/, ['shop=jewelry','shop=watches']],
  [/acougue|carne/, ['shop=butcher']],
  [/sorvete|acai/, ['amenity=ice_cream','shop=ice_cream']],
  [/posto|combustivel|gasolina/, ['amenity=fuel']],
  [/banco|financeira|credito/, ['amenity=bank','office=financial']],
  [/seguro|seguradora/, ['office=insurance']],
  [/arquitetura|engenharia|projeto/, ['office=architect','office=engineer']],
  [/marketing|agencia|publicidade/, ['office=advertising_agency','office=marketing']],
  [/loja|comercio|varejo/, ['shop']],
];
// Sinônimos do nicho: quem procura "drywall" também quer "gesso/divisória/
// forro" (é assim que a empresa se cadastra no mapa e nas redes). Usado na
// busca por nome do OSM e no casamento das contas Meta conectadas.
const SINONIMOS_NICHO = [
  [/drywall|gesso|gesseiro|divisoria|forro|steel frame|construcao a seco/,
    ["drywall","gesso","gesseiro","divisoria","divisorias","forro","steel frame","construcao a seco"]],
  [/estetica automotiva|lava.?jato|detailing/, ["estetica automotiva","lava jato","lavajato","detailing","polimento"]],
  [/salao|beleza|cabelo/, ["salao","beleza","cabelo","cabeleireiro","estetica"]],
  [/barbearia|barbeiro/, ["barbearia","barbeiro","barber"]],
  [/academia|musculacao/, ["academia","musculacao","fitness","crossfit"]],
  [/material de construcao|construcao/, ["material de construcao","construcao","ferragem","deposito"]],
  [/eletricista|eletrica/, ["eletricista","eletrica","instalacoes eletricas"]],
  [/encanador|hidraulica/, ["encanador","hidraulica","desentupidora"]],
  [/vidracaria|vidro/, ["vidracaria","vidraceiro","vidros","esquadrias"]],
  [/marcenaria|movel planejado/, ["marcenaria","marceneiro","moveis planejados","planejados"]],
];
function termosDoNicho(nicho) {
  const norm = normalizarBusca(nicho);
  const achado = SINONIMOS_NICHO.find(([re]) => re.test(norm));
  const palavras = norm.split(/\s+/).filter((w) => w.length > 3 &&
    !["para","com","sem","loja","empresa","servicos","servico","de","em"].includes(w));
  return [...new Set([...(achado ? achado[1] : []), ...palavras])].slice(0, 10);
}
const osmEscapeRegex = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
async function fetchComTimeout(url, opcoes = {}, ms = 18000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...opcoes, signal: ctrl.signal }); }
  finally { clearTimeout(timer); }
}
async function osmCidade(env, v) {
  const chave = "osm_geo:" + normalizarBusca(v.cidade) + ":" + (v.estado || "BR");
  try {
    const cache = env.PROSPECTAAI_KV && await env.PROSPECTAAI_KV.get(chave);
    if (cache) return JSON.parse(cache);
  } catch {}
  const q = new URLSearchParams({ q: v.cidade + (v.estado ? ", " + v.estado : "") + ", Brasil",
    format: "jsonv2", limit: "1", addressdetails: "1", countrycodes: "br" });
  let r;
  try {
    r = await fetchComTimeout("https://nominatim.openstreetmap.org/search?" + q, {
      headers: { "user-agent": "ProspectaAI/1.0 (busca de empresas; contato pelo site)", accept: "application/json" } }, 10000);
  } catch { return null; }
  if (!r.ok) return null;
  const d = await r.json().catch(() => []);
  const hit = Array.isArray(d) ? d[0] : null;
  if (!hit?.lat || !hit?.lon) return null;
  const bb = Array.isArray(hit.boundingbox) ? hit.boundingbox.map(Number) : null;
  const geo = { lat: Number(hit.lat), lon: Number(hit.lon),
    osm_type: hit.osm_type || "", osm_id: Number(hit.osm_id) || 0,
    bbox: bb && bb.every(Number.isFinite) ? bb : null, // [sul, norte, oeste, leste]
    nome: hit.display_name || v.cidade };
  try { await env.PROSPECTAAI_KV.put(chave, JSON.stringify(geo), { expirationTtl: 2592000 }); } catch {}
  return geo;
}
function osmConsulta(v, geo, escopoForcado) {
  const nichoNorm = normalizarBusca(v.nicho);
  const achado = OSM_NICHOS.find(([re]) => re.test(nichoNorm));
  const tags = achado ? achado[1] : [];
  // Pizzaria/hambúrguer: refina pelo nome/cuisine quando possível.
  const filtroNome = /pizza/.test(nichoNorm) ? '["name"~"pizza",i]'
    : /hamburguer|burger/.test(nichoNorm) ? '["name"~"burger|hamburg",i]' : "";
  // Bbox da cidade: consulta indexada e rápida no Overpass público
  // (área de município grande pode demorar dezenas de segundos).
  // escopoForcado = raio ampliado (around:30000/60000) quando a cidade
  // volta vazia ou com pouquíssimas empresas.
  let escopo = escopoForcado || "";
  if (!escopo) {
    if (geo.bbox) escopo = `(${geo.bbox[0]},${geo.bbox[2]},${geo.bbox[1]},${geo.bbox[3]})`;
    else escopo = `(around:15000,${geo.lat},${geo.lon})`;
  }
  const seletores = [];
  for (const t of tags) {
    const [k, val] = t.split("=");
    seletores.push(`nwr${escopo}["name"]["${k}"${val ? `="${val}"` : ""}]${filtroNome};`);
  }
  // Nome/descrição/operador com o nicho ou sinônimo, em QUALQUER tipo de
  // cadastro (craft, office, building, shop...). É o que acha "Gesso
  // Pontual" quando ninguém pôs a tag certa. Rua/bairro com o termo são
  // descartados depois, no filtro de não-empresa.
  const termos = termosDoNicho(v.nicho);
  if (termos.length) {
    const re = termos.map(osmEscapeRegex).join("|");
    seletores.push(`nwr${escopo}["name"~"${re}",i];`);
    seletores.push(`nwr${escopo}["description"~"${re}",i]["name"];`);
    seletores.push(`nwr${escopo}["operator"~"${re}",i]["name"];`);
    seletores.push(`nwr${escopo}["brand"~"${re}",i]["name"];`);
  }
  if (!seletores.length)
    seletores.push(`nwr${escopo}["name"]["shop"];`, `nwr${escopo}["name"]["amenity"];`);
  const limiteQl = Math.min(600, Math.max(30, v.limite * 6));
  return `[out:json][timeout:${v.limite > 50 ? 15 : 10}];(${seletores.join("")});out center tags ${limiteQl};`;
}
async function osmOverpass(ql, limite = 20) {
  // Espelhos públicos em corrida escalonada: dois de imediato; o próximo
  // entra se um falhar ou demorar. O primeiro sucesso cancela os outros —
  // um espelho em 504/timeout não segura mais a busca inteira.
  const endpoints = ["https://overpass-api.de/api/interpreter",
                     "https://overpass.kumi.systems/api/interpreter",
                     "https://overpass.private.coffee/api/interpreter",
                     "https://overpass.nchc.org.tw/api/interpreter"];
  const timeoutMs = limite > 50 ? 14000 : 9000;
  const controladores = endpoints.map(() => new AbortController());
  const tentar = async (i) => {
    const timer = setTimeout(() => controladores[i].abort(), timeoutMs);
    try {
      const r = await fetch(endpoints[i], { method: "POST", signal: controladores[i].signal,
        headers: { "content-type": "application/x-www-form-urlencoded",
          "user-agent": "ProspectaAI/1.0 (busca de empresas)" },
        body: "data=" + encodeURIComponent(ql) });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const d = await r.json().catch(() => null);
      if (!d || !Array.isArray(d.elements)) throw new Error("resposta inválida");
      return { ok: true, elements: d.elements, espelho: endpoints[i] };
    } finally { clearTimeout(timer); }
  };
  return await new Promise((resolve) => {
    let iniciadas = 0, falhas = 0, terminou = false;
    const motivos = [], hedges = [];
    const iniciarProxima = () => {
      if (terminou || iniciadas >= endpoints.length) return;
      const i = iniciadas++;
      tentar(i).then((vencedor) => {
        if (terminou) return;
        terminou = true;
        for (const h of hedges) clearTimeout(h);
        for (const c of controladores) c.abort();
        resolve(vencedor);
      }).catch((e) => {
        if (terminou) return;
        motivos.push(e?.name === "AbortError" ? "timeout" : String(e?.message || "falha"));
        falhas++;
        if (falhas >= endpoints.length) {
          terminou = true;
          for (const h of hedges) clearTimeout(h);
          resolve({ ok: false,
            erro: "OpenStreetMap instável agora (" +
              ([...new Set(motivos)].join(", ") || "sem resposta") +
              " nos espelhos públicos). As outras fontes seguem valendo; tente de novo em instantes." });
        } else iniciarProxima();
      });
    };
    iniciarProxima(); iniciarProxima();
    hedges.push(setTimeout(iniciarProxima, 1200), setTimeout(iniciarProxima, 2600));
  });
}
function osmEndereco(t, v) {
  const rua = [t["addr:street"], t["addr:housenumber"]].filter(Boolean).join(", ");
  return [rua, t["addr:suburb"] || t["addr:neighbourhood"] || "",
    t["addr:city"] || v.cidade, t["addr:state"] || v.estado,
    t["addr:postcode"] || ""].filter(Boolean).join(" - ");
}
const distanciaKm = (lat1, lon1, lat2, lon2) => {
  const rad = (g) => g * Math.PI / 180;
  const dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 10) / 10;
};
// Cadastro nomeado que NÃO é empresa (rua, bairro, rio...) fora do resultado,
// mesmo quando o nome contém o termo do nicho.
const osmNaoEmpresa = (t) => !!(t.highway || t.waterway || t.railway || t.route ||
  t.boundary || t.natural || t.public_transport ||
  ["city","town","village","suburb","neighbourhood","hamlet","state","country"].includes(t.place || "") ||
  ["residential","apartments","house","detached","terrace","dormitory"].includes(t.building || ""));
async function prospeccaoOsm(env, sessao, v) {
  // Cache do resultado (só quando achou empresa): repetir a mesma busca
  // volta na hora, sem bater de novo nos espelhos públicos.
  const cacheChave = "osm:busca:v2:" + normalizarBusca(v.nicho) + ":" +
    normalizarBusca(v.cidade) + ":" + (v.estado || "BR") + ":" + v.limite;
  try {
    const cache = env.PROSPECTAAI_KV && await env.PROSPECTAAI_KV.get(cacheChave);
    if (cache) { const salvo = JSON.parse(cache);
      if (salvo?.empresas?.length) return { ...salvo, cache: true }; }
  } catch {}
  const geo = await osmCidade(env, v);
  if (!geo) return { ok: false, empresas: [], avisos: [],
    erro: "Não localizei " + v.cidade + (v.estado ? "/" + v.estado : "") + " no OpenStreetMap. Confira a cidade/UF." };
  const termos = termosDoNicho(v.nicho);
  const vistos = new Set();
  const empresas = [];
  const avisos = [];
  let raioUsado = 0, ultimoErro = null, algumaResposta = false;
  // Etapas: cidade (bbox) -> raio 30 km -> raio 60 km, parando quando já há
  // empresas suficientes. Cidade pequena/nicho de ofício costuma só aparecer
  // no raio ampliado ou na cidade vizinha — e isso fica avisado, não escondido.
  // Cidade pequena/média: já entra direto no raio de 30 km (inclui a cidade
  // e a vizinhança, ordenada depois) em vez de gastar uma consulta vazia na
  // bbox e outra no raio. Cidade grande usa a bbox primeiro. Se a primeira
  // consulta falhar nos espelhos, não tenta uma ainda maior: devolve o erro
  // rápido e as outras fontes (em paralelo) entregam o resultado.
  const bboxGrande = geo.bbox && Math.max(Math.abs(geo.bbox[1] - geo.bbox[0]),
    Math.abs(geo.bbox[3] - geo.bbox[2])) > 0.45;
  const etapas = bboxGrande
    ? [{ escopo: null, raio: 0 }, { escopo: `(around:60000,${geo.lat},${geo.lon})`, raio: 60 }]
    : [{ escopo: `(around:30000,${geo.lat},${geo.lon})`, raio: 30 },
       { escopo: `(around:60000,${geo.lat},${geo.lon})`, raio: 60 }];
  // Quantidade pequena: 3 já basta (não amplia à toa). Quantidade grande
  // (até 100): continua ampliando até tentar alcançar o pedido.
  const metaEtapas = v.limite > 20 ? v.limite : Math.min(v.limite, 3);
  for (const etapa of etapas) {
    if (empresas.length >= metaEtapas) break;
    const r = await osmOverpass(osmConsulta(v, geo, etapa.escopo), v.limite);
    if (!r.ok) { ultimoErro = r.erro; break; }
    algumaResposta = true;
    const antesEtapa = empresas.length;
    for (const el of r.elements) {
      const t = el.tags || {};
      const nome = limparTexto(t.name || t.brand || t.operator, 120);
      if (!nome || osmNaoEmpresa(t)) continue;
      const chave = normalizarBusca(nome) + "|" + (t.phone || t["contact:phone"] || "");
      const chaveId = el.type + "/" + el.id;
      if (vistos.has(chave) || vistos.has(chaveId)) continue;
      vistos.add(chave); vistos.add(chaveId);
      const siteBruto = t.website || t["contact:website"] || t.url || "";
      const site = siteBruto && !/^https?:\/\//i.test(siteBruto) ? "https://" + siteBruto : siteBruto;
      const igBruto = String(t["contact:instagram"] || t.instagram || "");
      const fbBruto = String(t["contact:facebook"] || t.facebook || "");
      const lat = Number(el.lat ?? el.center?.lat), lon = Number(el.lon ?? el.center?.lon);
      const cidadeEmpresa = t["addr:city"] || "";
      const nomeNorm = normalizarBusca(nome + " " + (t.description || "") + " " + (t.operator || ""));
      const e = { id: "osm:" + el.type + "/" + el.id, fonte: "OpenStreetMap",
        nome, nicho: v.nicho, cidade: cidadeEmpresa || v.cidade,
        estado: t["addr:state"] || v.estado, endereco: osmEndereco(t, v),
        telefone: t.phone || t["contact:phone"] || t["contact:mobile"] || t.mobile || "",
        email: t.email || t["contact:email"] || "", site,
        rating: null, avaliacoes: null,
        maps_url: "https://www.openstreetmap.org/" + el.type + "/" + el.id,
        status: "", aberto_agora: null, horario: t.opening_hours || "",
        categoria: t.craft || t.shop || t.amenity || t.office || t.tourism || t.leisure || t.healthcare || t.building || "",
        instagram: igBruto.replace(/^https?:\/\/(www\.)?instagram\.com\//i, "").replace(/^@/, "").replace(/\/.*$/, ""),
        facebook: fbBruto.replace(/^https?:\/\/(www\.|m\.)?facebook\.com\//i, "").replace(/\/.*$/, ""),
        seguidores: null, foto: "",
        distancia_km: Number.isFinite(lat) && Number.isFinite(lon) ? distanciaKm(geo.lat, geo.lon, lat, lon) : null,
        cidade_vizinha: !!cidadeEmpresa && normalizarBusca(cidadeEmpresa) !== normalizarBusca(v.cidade),
        _relevancia: termos.some((termo) => nomeNorm.includes(termo)) ? 2 : (t.craft ? 1 : 0) };
      // Tag ampla (material de construção, construtora...) sem o nicho no
      // nome só vale perto da cidade: a 50 km vira ruído (ex.: distribuidora
      // de bebidas com shop=trade). Nome/sinônimo e ofício específico ficam.
      if (e._relevancia === 0 && (e.distancia_km ?? 0) > 20) { vistos.delete(chave); continue; }
      empresas.push(e);
    }
    if (etapa.raio && empresas.length > antesEtapa &&
        empresas.some((e) => e.cidade_vizinha || (e.distancia_km ?? 0) > 15))
      raioUsado = etapa.raio;
  }
  if (!algumaResposta) return { ok: false, empresas: [], avisos,
    erro: ultimoErro || "OpenStreetMap não respondeu agora. Tente de novo em instantes." };
  if (raioUsado && empresas.length)
    avisos.push("Pouco cadastro em " + v.cidade + " no OpenStreetMap: ampliei a busca para um raio de " +
      raioUsado + " km (cidades vizinhas podem aparecer, marcadas pela cidade/distância).");
  // Prioriza: mesma cidade, nome do nicho/sinônimo, quem tem contato, perto.
  const contato = (e) => (e.telefone ? 2 : 0) + (e.site ? 1 : 0) + (e.email ? 1 : 0);
  empresas.sort((a, b2) => (a.cidade_vizinha - b2.cidade_vizinha) ||
    (b2._relevancia - a._relevancia) || contato(b2) - contato(a) ||
    ((a.distancia_km ?? 999) - (b2.distancia_km ?? 999)));
  const selecionadas = empresas.slice(0, v.limite);
  for (const e of selecionadas) delete e._relevancia;
  // Completa e-mail/redes pelo site público, igual ao fluxo Google — só nas
  // 24 primeiras selecionadas (quantidade até 100 não pode estourar o limite
  // de subrequisições/tempo do Workers visitando 100 sites).
  const completar = selecionadas.slice(0, 24);
  for (let i = 0; i < completar.length; i += 8) {
    await Promise.all(completar.slice(i, i + 8).map(async (e) => {
      if (!e.site || (e.email && e.instagram)) return;
      const c = await contatoDoSite(e.site);
      e.email = e.email || c.email; e.instagram = e.instagram || c.instagram;
      e.facebook = e.facebook || c.facebook;
    }));
  }
  for (const e of selecionadas) Object.assign(e, scoreProspeccao(e));
  const resultado = { ok: true, empresas: selecionadas, avisos, raio_km: raioUsado };
  if (selecionadas.length) {
    try { await env.PROSPECTAAI_KV.put(cacheChave, JSON.stringify(resultado),
      { expirationTtl: 43200 }); } catch {}
  }
  return resultado;
}

// ===== Web pública/CNPJ: empresas por nicho+cidade, sem mapa/cartão =====
// Descoberta: API pública Radar CNPJ (dados abertos da Receita; robots.txt
// permite /api/busca e /api/ref) por nome/fantasia/sinônimo e por CNAE, só
// empresas ATIVAS no município. Enriquecimento: CNPJá keyless (cortesia
// pública documentada, 5 req/s/IP) para telefone/e-mail/endereço, com cache
// KV de 30 dias e no máximo 24 fichas por busca. Site/redes: só quando o
// domínio do e-mail corporativo responde e a página pública (robots
// respeitado) confirma a empresa. Nada de SERP do Google/Bing/DuckDuckGo,
// login, captcha ou contorno de cota: 402/429 viram aviso honesto.
const CNAES_NICHO = [
  [/drywall|gesso|gesseiro|divisoria|forro|steel frame|construcao a seco/, ["4330403","4330402"]],
  [/estetica automotiva|lava.?jato|detailing/, ["4520005","4520001"]],
  [/oficina|mecanica|autopecas|borracharia|funilaria/, ["4520001","4530703"]],
  [/barbearia|barbeiro|salao|beleza|cabelo|manicure|unha/, ["9602501","9602502"]],
  [/academia|musculacao|crossfit|pilates|yoga/, ["9313100","8591100"]],
  [/restaurante|pizzaria|pizza|comida|almoco|marmita/, ["5611201","5611203"]],
  [/hamburguer|lanche|burger/, ["5611203","5611201"]],
  [/cafe|cafeteria|padaria|confeitaria|bolo/, ["1091102","4721102","5611203"]],
  [/bar|boteco|pub|cerveja/, ["5611205","5611204"]],
  [/farmacia|drogaria/, ["4771701"]],
  [/mercado|supermercado|mercearia|atacado/, ["4711302","4712100","4639701"]],
  [/pet|racao/, ["4789004"]], [/veterinari/, ["7500100","4789004"]],
  [/hotel|pousada|hospedagem|hostel/, ["5510801","5590601"]],
  [/dentista|odonto/, ["8630504"]],
  [/clinica|medico|saude|hospital|fisioterapia|psicolog/, ["8630503","8650003","8650006"]],
  [/advogad|advocacia|juridico/, ["6911701"]],
  [/contabil|contador|contabilidade/, ["6920601"]],
  [/imobiliaria|imovel|corretor/, ["6821801","6821802"]],
  [/escola|colegio|curso|educacao|faculdade/, ["8512100","8599604","8599699"]],
  [/igreja|templo/, ["9491000"]],
  [/roupa|moda|vestuario|calcado|sapato/, ["4781400","4782201"]],
  [/moveis|decoracao|colchao/, ["4754701","4754703"]],
  [/eletricista|eletrica|instalacao eletrica/, ["4321500"]],
  [/encanador|hidraulica|desentupidora/, ["4322301","8122200"]],
  [/pintor|pintura/, ["4330404"]],
  [/serralheria|serralheiro|esquadria/, ["2542000","2512800"]],
  [/vidracaria|vidraceiro|vidro/, ["4330499","4742300"]],
  [/marcenaria|marceneiro|movel planejado/, ["3101200","4330402"]],
  [/pedreiro|empreiteira|construtora|reforma/, ["4399103","4120400"]],
  [/material de construcao|construcao|ferragem/, ["4744099","4744005","4744001"]],
  [/informatica|celular|assistencia tecnica|eletronico/, ["4751201","9511800","4752100"]],
  [/grafica|impressao|papelaria/, ["1813099","4761003"]],
  [/flor|floricultura/, ["4789002"]], [/otica|oculos/, ["4774100"]],
  [/joia|relogio/, ["4783101"]], [/acougue|carne/, ["4722901"]],
  [/sorvete|acai/, ["5611203","1053800"]], [/posto|combustivel|gasolina/, ["4731800"]],
  [/marketing|agencia|publicidade/, ["7311400","7319002"]],
  [/arquitetura|engenharia|projeto/, ["7111100","7112000"]],
  [/seguro|seguradora/, ["6621501","6621502"]],
];
const tituloEmpresa = (v) => String(v || "").toLowerCase()
  .replace(/\b\w/g, (c) => c.toUpperCase()).replace(/\b(Ltda|Me|Epp|Eireli|Sa|S\/a)\b/g, (c) => c.toUpperCase());
const formatarTelefoneBr = (area, numero) => {
  let d = String(numero || "").replace(/\D/g, "");
  const a = String(area || "").replace(/\D/g, "");
  if (d.length === 8 && /^[6-9]/.test(d)) d = "9" + d; // celular antigo sem o 9
  if (!a || ![8, 9].includes(d.length)) return d ? (a ? `(${a}) ${d}` : d) : "";
  return `(${a}) ${d.slice(0, d.length - 4)}-${d.slice(-4)}`;
};
async function radarJson(env, caminho, cacheChave, ttl) {
  if (cacheChave) {
    try { const c = await env.PROSPECTAAI_KV.get(cacheChave); if (c) return { ok: true, d: JSON.parse(c), cache: true }; } catch {}
  }
  let r;
  try {
    r = await fetchComTimeout("https://radar-cnpj.com" + caminho, {
      headers: { accept: "application/json", "user-agent": "ProspectaAI/1.0 (busca publica de empresas)" } }, 9000);
  } catch { return { ok: false, status: 0, erro: "Web pública/CNPJ não respondeu agora. Tente de novo em instantes." }; }
  const d = await r.json().catch(() => null);
  if (!r.ok || !d || d.ok === false) {
    if (r.status === 402) return { ok: false, status: 402,
      erro: "Web pública/CNPJ: a fonte gratuita pediu conta/cota para esta consulta (402). Não contornamos cota nem captcha; as outras fontes seguem valendo." };
    if (r.status === 429) return { ok: false, status: 429,
      erro: "Web pública/CNPJ atingiu o limite gratuito por agora (429). Aguarde e tente de novo; as outras fontes seguem valendo." };
    return { ok: false, status: r.status, erro: "Web pública/CNPJ respondeu " + r.status + ". Tente de novo em instantes." };
  }
  if (cacheChave) { try { await env.PROSPECTAAI_KV.put(cacheChave, JSON.stringify(d), { expirationTtl: ttl || 86400 }); } catch {} }
  return { ok: true, d };
}
async function municipioReceita(env, v) {
  const q = new URLSearchParams({ tipo: "municipio", q: v.cidade, limit: "20" });
  const r = await radarJson(env, "/api/ref?" + q,
    "webpub:municipio:" + normalizarBusca(v.cidade) + ":" + (v.estado || "BR"), 2592000);
  if (!r.ok) return r;
  const lista = Array.isArray(r.d.results) ? r.d.results : [];
  const exato = lista.find((m) => normalizarBusca(m.descricao) === normalizarBusca(v.cidade) &&
    (!v.estado || String(m.uf || "").toUpperCase() === v.estado));
  const escolhido = exato || (!v.estado && lista.length === 1 ? lista[0] : null);
  if (!escolhido?.codigo) return { ok: false, status: 404,
    erro: "Web pública/CNPJ não localizou o município " + v.cidade + (v.estado ? "/" + v.estado : "") + ". Selecione a cidade no autocomplete (preenche a UF)." };
  return { ok: true, codigo: escolhido.codigo, uf: String(escolhido.uf || v.estado || "").toUpperCase() };
}
async function cnaesDoNichoWeb(env, v) {
  const achado = CNAES_NICHO.find(([re]) => re.test(normalizarBusca(v.nicho)));
  if (achado) return achado[1];
  // Nicho sem mapa: vocabulário oficial de CNAE da própria fonte pública.
  const codigos = [];
  for (const termo of termosDoNicho(v.nicho).slice(0, 3)) {
    if (termo.length < 4) continue;
    const q = new URLSearchParams({ tipo: "cnae", q: termo, limit: "10" });
    const r = await radarJson(env, "/api/ref?" + q, "webpub:cnae:" + termo, 2592000);
    if (!r.ok) continue;
    for (const item of r.d.results || []) {
      const codigo = String(item.codigo || "").replace(/\D/g, "");
      if (/^\d{7}$/.test(codigo) && normalizarBusca(item.descricao).includes(termo) && !codigos.includes(codigo))
        codigos.push(codigo);
      if (codigos.length >= 3) break;
    }
    if (codigos.length >= 3) break;
  }
  return codigos;
}
const DOMINIOS_EMAIL_LIVRE = new Set(["gmail.com","hotmail.com","outlook.com","yahoo.com.br","yahoo.com",
  "bol.com.br","uol.com.br","terra.com.br","ig.com.br","live.com","icloud.com","proton.me","protonmail.com"]);
async function enriquecerCnpjWeb(env, e) {
  const chave = "webpub:cnpj:" + e.cnpj;
  let ficha = null, cacheSite = null;
  try { const c = await env.PROSPECTAAI_KV.get(chave);
    if (c) { const salvo = JSON.parse(c);
      if (salvo && salvo.ficha) { ficha = salvo.ficha; cacheSite = salvo.site || null; }
      else ficha = salvo; } } catch {}
  if (!ficha) {
    try {
      const r = await fetchComTimeout("https://api.cnpja.com/office/" + e.cnpj, {
        headers: { accept: "application/json", "user-agent": "ProspectaAI/1.0 (ficha publica CNPJ)" } }, 7000);
      if (r.ok) ficha = await r.json().catch(() => null);
    } catch {}
    if (ficha) { try { await env.PROSPECTAAI_KV.put(chave, JSON.stringify({ ficha }), { expirationTtl: 2592000 }); } catch {} }
  }
  if (ficha) {
    const tel = (ficha.phones || [])[0] || {};
    e.telefone = e.telefone || formatarTelefoneBr(tel.area, tel.number);
    const email = String((ficha.emails || [])[0]?.address || "").toLowerCase();
    if (email) e.email = e.email || email;
    const a = ficha.address || {};
    if (a.street) e.endereco = [a.street, a.number, a.details, a.district,
      (a.city || e.cidade) + (a.state ? "/" + a.state : ""), a.zip].filter(Boolean).join(" - ");
    if (ficha.alias) e.nome = tituloEmpresa(ficha.alias);
  }
  // Site/redes: domínio corporativo do e-mail público, confirmado na página
  // inicial (robots respeitado em contatoDoSite). Sem confirmação, sem site.
  if (cacheSite) { e.site = cacheSite.site || ""; e.instagram = cacheSite.instagram || "";
    e.facebook = cacheSite.facebook || ""; if (cacheSite.email) e.email = cacheSite.email; return e; }
  const dominio = String(e.email || "").split("@")[1] || "";
  if (dominio && !DOMINIOS_EMAIL_LIVRE.has(dominio) && !e.site) {
    const c = await contatoDoSite("https://" + dominio + "/");
    const texto = normalizarBusca(c.texto || "");
    const tokens = normalizarBusca(e.nome).split(/\s+/).filter((w) => w.length > 3 &&
      !["ltda","empresa","servicos","comercio","industria"].includes(w));
    const confirma = tokens.some((t) => texto.includes(t)) ||
      termosDoNicho(e.nicho).some((t) => texto.includes(t)) ||
      texto.includes(normalizarBusca(e.cidade));
    if (c.url_final && confirma) {
      e.site = c.url_final;
      e.instagram = e.instagram || c.instagram;
      e.facebook = e.facebook || c.facebook;
      if (c.email && !DOMINIOS_EMAIL_LIVRE.has(c.email.split("@")[1] || "")) e.email = c.email;
    }
    if (ficha) { try { await env.PROSPECTAAI_KV.put(chave, JSON.stringify({ ficha,
      site: { site: e.site || "", instagram: e.instagram || "", facebook: e.facebook || "",
        email: e.email || "" } }), { expirationTtl: 2592000 }); } catch {} }
  }
  return e;
}
async function prospeccaoWebPublica(env, sessao, v) {
  const [mun, cnaes] = await Promise.all([municipioReceita(env, v), cnaesDoNichoWeb(env, v)]);
  if (!mun.ok) return { ok: false, empresas: [], avisos: [], erro: mun.erro };
  const uf = v.estado || mun.uf;
  const termos = [...new Set([normalizarBusca(v.nicho), ...termosDoNicho(v.nicho)])]
    .filter((t) => t.length >= 3).slice(0, 3);
  const pageSize = Math.min(50, Math.max(12, v.limite));
  const consultas = [];
  for (const termo of termos)
    consultas.push({ tipo: "nome", q: termo, relevancia: termo === normalizarBusca(v.nicho) ? 5 : 4 });
  consultas.push({ tipo: "fantasia", q: normalizarBusca(v.nicho), relevancia: 6 });
  for (const cnae of cnaes.slice(0, 3)) consultas.push({ cnae, relevancia: 3 });
  const porCnpj = new Map();
  let algumaResposta = false, ultimoErro = null;
  // Nome/fantasia/sinônimos/CNAE em paralelo (antes era um atrás do outro).
  const respostas = await Promise.all(consultas.map(async (consulta) => {
    const params = new URLSearchParams({ uf, municipio: String(mun.codigo), situacao: "2",
      page: "0", pageSize: String(pageSize) });
    if (consulta.q) { params.set("q", consulta.q); params.set("tipo", consulta.tipo); }
    if (consulta.cnae) params.set("cnae", consulta.cnae);
    const cacheChave = "webpub:busca:" + normalizarBusca(v.nicho) + ":" + mun.codigo + ":" +
      (consulta.cnae || consulta.tipo + ":" + consulta.q) + ":" + pageSize;
    return { consulta, r: await radarJson(env, "/api/busca?" + params, cacheChave, 86400) };
  }));
  for (const { consulta, r } of respostas) {
    if (!r.ok) { ultimoErro = r.erro; continue; }
    algumaResposta = true;
    for (const x of r.d.results || []) {
      const cnpj = String(x.cnpj || "").replace(/\D/g, "");
      if (!/^\d{14}$/.test(cnpj)) continue;
      if (x.situacao && Number(x.situacao.codigo) !== 2) continue;
      if (normalizarBusca(x.municipio) !== normalizarBusca(v.cidade)) continue;
      const nomeBruto = x.nomeFantasia || x.razaoSocial || "Empresa";
      const nomeNorm = normalizarBusca(nomeBruto + " " + (x.razaoSocial || ""));
      let relevancia = consulta.relevancia;
      if (termos.some((t) => nomeNorm.includes(t))) relevancia += 3;
      if (x.temTelefone) relevancia += 1;
      if (x.temEmail) relevancia += 1;
      const existente = porCnpj.get(cnpj);
      if (existente) { existente._relevancia = Math.max(existente._relevancia, relevancia); continue; }
      porCnpj.set(cnpj, { id: "web:" + cnpj, fonte: "Web pública/CNPJ", cnpj,
        cnpj_formatado: x.cnpjFormatted || "", nome: tituloEmpresa(nomeBruto),
        razao_social: tituloEmpresa(x.razaoSocial || ""), nicho: v.nicho,
        cidade: tituloEmpresa(x.municipio || v.cidade), estado: x.uf || uf,
        endereco: [[x.logradouro, x.numero].filter(Boolean).join(", "), x.bairro,
          (x.municipio || v.cidade) + "/" + (x.uf || uf), x.cep].filter(Boolean).join(" - "),
        telefone: "", email: "", site: "", rating: null, avaliacoes: null,
        maps_url: "", status: x.situacao?.label || "Ativa", aberto_agora: null,
        categoria: x.cnae?.descricao || "", cnae: x.cnae?.codigo || null,
        instagram: "", facebook: "", seguidores: null, foto: "",
        tem_telefone_cadastrado: !!x.temTelefone, tem_email_cadastrado: !!x.temEmail,
        _relevancia: relevancia });
    }
  }
  if (!algumaResposta) return { ok: false, empresas: [], avisos: [],
    erro: ultimoErro || "Web pública/CNPJ não respondeu agora." };
  const empresas = [...porCnpj.values()]
    .sort((a, b2) => b2._relevancia - a._relevancia ||
      Number(b2.tem_telefone_cadastrado) - Number(a.tem_telefone_cadastrado) ||
      a.nome.localeCompare(b2.nome, "pt-BR"))
    .slice(0, v.limite);
  // Telefone/e-mail/site/redes nas 24 primeiras (cortesia pública + tempo do
  // Workers); cache de 30 dias por CNPJ evita repetir consulta.
  const completar = empresas.slice(0, 24);
  for (let i = 0; i < completar.length; i += 5)
    await Promise.all(completar.slice(i, i + 5).map((e) => enriquecerCnpjWeb(env, e)));
  for (const e of empresas) { delete e._relevancia; Object.assign(e, scoreProspeccao(e)); }
  const avisos = [];
  if (empresas.length) avisos.push("Web pública/CNPJ (dados abertos da Receita, sem mapa e sem cartão): " +
    "só empresas ativas no município, por nome/sinônimo e CNAE do nicho. Telefone/e-mail são os do cadastro " +
    "(podem ser do contador); site/redes só quando o site público da empresa confirma. Confira antes de abordar.");
  if (empresas.length > completar.length) avisos.push("Quantidade grande: telefone/e-mail/site foram completados " +
    "nas 24 primeiras empresas (limite da fonte pública gratuita); as demais voltam com nome, endereço e CNAE.");
  return { ok: true, empresas, avisos };
}

const normalizarBusca = (v) => String(v || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
function metaEmpresaBase(v) {
  return { nicho: v.nicho, cidade: v.cidade, estado: v.estado, endereco: "", telefone: "",
    email: "", site: "", rating: null, avaliacoes: null, maps_url: "", status: "",
    aberto_agora: null, instagram: "", facebook: "", seguidores: null, foto: "", bio: "" };
}
// Card do @ exato informado: SEMPRE volta clicável, mesmo se a Meta não
// confirmar (sem token, sem IG conectado, perfil pessoal/restrito ou erro da
// API). A API oficial só enriquece/confirma — nunca faz o @ sumir da tela.
function metaCardExato(v, rede, handle) {
  const ig = rede === "instagram";
  const e = { ...metaEmpresaBase(v),
    id: (ig ? "instagram-exato:" : "facebook-exato:") + handle,
    fonte: ig ? "Instagram (@ exato informado)" : "Facebook (@ exato informado)",
    nome: "@" + handle, categoria: "Perfil informado pelo @ exato",
    status: "Não confirmado pela API oficial — conferir no perfil",
    bio: "Card criado pelo @ exato que você informou. Clique para abrir o perfil e conferir se é a empresa certa.",
    perfil_exato: true, perfil_confirmado: false,
    instagram: ig ? handle : "", instagram_url: ig ? "https://www.instagram.com/" + handle + "/" : "",
    facebook: ig ? "" : handle, facebook_url: ig ? "" : "https://www.facebook.com/" + handle };
  Object.assign(e, scoreProspeccao(e));
  e.sinais = ["@ exato informado — conferir no perfil"];
  return e;
}
function metaConfirmarExato(e, fonte) {
  e.perfil_confirmado = true;
  e.fonte = fonte;
  e.status = "Confirmado pela API oficial da Meta";
  e.sinais = ["@ exato confirmado pela API oficial"];
  return e;
}
const META_PERMISSOES_BUSCA = ["pages_show_list", "pages_read_engagement",
  "instagram_basic", "business_management"];
const META_PERMISSOES_COMENTARISTAS = [...META_PERMISSOES_BUSCA,
  "instagram_manage_comments", "pages_read_user_content"];
async function metaPermissoes(token, necessarias = META_PERMISSOES_BUSCA) {
  const r = await metaFetch(token, "/me/permissions");
  if (!r.ok) return { ok: false, concedidas: [], faltando: [...necessarias], erro: r.erro };
  const concedidas = (r.d.data || []).filter((x) => x.status === "granted")
    .map((x) => x.permission);
  const set = new Set(concedidas);
  return { ok: true, concedidas, faltando: necessarias.filter((x) => !set.has(x)), erro: null };
}
async function metaDiagnosticoPermissoes(token, necessarias = META_PERMISSOES_BUSCA) {
  const p = await metaPermissoes(token, necessarias);
  if (!p.ok) return "não consegui ler as permissões do token (" + p.erro + ")";
  return p.faltando.length
    ? "permissões faltando no token: " + p.faltando.join(", ")
    : "permissões principais presentes (" + necessarias.join(", ") + ")";
}
// Paginação oficial por cursor (paging.cursors.after), com teto de itens e
// páginas para não estourar cota/tempo do Worker.
async function metaColetarPaginado(token, caminho, limiteItens = 25) {
  const itens = []; let depois = "", ultimo = null;
  for (let pagina = 0; pagina < 5 && itens.length < limiteItens; pagina++) {
    const sep = caminho.includes("?") ? "&" : "?";
    const r = await metaFetch(token, caminho + (depois
      ? sep + "after=" + encodeURIComponent(depois) : ""));
    ultimo = r;
    if (!r.ok) return { ok: itens.length > 0, itens, erro: r.erro, codigo: r.codigo || null };
    itens.push(...(r.d.data || []));
    depois = r.d.paging?.cursors?.after || "";
    if (!depois || !(r.d.data || []).length) break;
  }
  return { ok: true, itens: itens.slice(0, limiteItens), erro: null };
}
// Contas conectadas incluindo token da Página (necessário p/ comentaristas
// do Facebook), com fallback de campos se alguma permissão derrubar a query.
async function metaContasComTokenPagina(token, limite = 50) {
  const tentativas = [
    "id,name,username,link,access_token,fan_count,followers_count," +
      "instagram_business_account{id,username,name,followers_count,media_count,profile_picture_url}",
    "id,name,username,access_token,fan_count,followers_count," +
      "instagram_business_account{id,username,name,followers_count,media_count}",
    "id,name,username,instagram_business_account{id,username,name,followers_count,media_count}",
  ];
  let ultimo = null;
  for (const fields of tentativas) {
    const r = await metaFetch(token,
      "/me/accounts?fields=" + encodeURIComponent(fields) + "&limit=" + limite);
    if (r.ok) return { ok: true, contas: r.d.data || [] };
    ultimo = r;
  }
  return { ok: false, contas: [], erro: ultimo?.erro || "Meta não retornou as contas conectadas.",
    codigo: ultimo?.codigo || null };
}
// /me/accounts resiliente: se um campo (e-mail/telefone/seguidores) derrubar a
// consulta por permissão, tenta campos menores em vez de perder tudo — é o
// instagram_business_account da Página que importa para o Business Discovery.
async function metaContasConectadas(token, limite = 100) {
  const tentativas = [
    "id,name,username,link,category,about,phone,emails,website,fan_count,followers_count," +
      "location{city,state,country,street,zip}," +
      "instagram_business_account{id,username,name,biography,website,followers_count,media_count,profile_picture_url}",
    "id,name,username,link,category,website,fan_count,followers_count," +
      "instagram_business_account{id,username,name,biography,website,followers_count,media_count,profile_picture_url}",
    "id,name,username,instagram_business_account{id,username,name,followers_count,media_count}",
  ];
  let ultimo = null;
  for (const fields of tentativas) {
    const r = await metaFetch(token,
      "/me/accounts?fields=" + encodeURIComponent(fields) + "&limit=" + limite);
    if (r.ok) return { ok: true, contas: r.d.data || [] };
    ultimo = r;
  }
  return { ok: false, contas: [], erro: ultimo?.erro || "Meta não retornou as contas conectadas.",
    codigo: ultimo?.codigo || null };
}
async function prospeccaoMeta(env, sessao, v) {
  const avisos = [];
  const empresas = [];
  const querIg = v.fontes.includes("instagram"), querFb = v.fontes.includes("facebook");
  // @ exato entra primeiro e nunca some: a API confirma/enriquece se der.
  const exatoIg = v.handle ? metaCardExato(v, "instagram", v.handle) : null;
  const exatoFb = v.facebookHandle ? metaCardExato(v, "facebook", v.facebookHandle) : null;
  if (exatoIg) empresas.push(exatoIg);
  if (exatoFb) empresas.push(exatoFb);
  const cfg = await lerCfg(env, sessao, "meta_api");
  if (!cfg?.token) {
    const erro = sessao.papel === "adm"
      ? "Meta não conectado. Cole o token global oficial da Meta em Conexões — permissões pages_show_list, pages_read_engagement, instagram_basic e business_management."
      : "Meta ainda não foi configurado pelo ADM.";
    if (empresas.length) avisos.push(erro + " O card do @ exato foi mantido para você abrir o perfil.");
    return { ok: empresas.length > 0, empresas, avisos, erro: empresas.length ? null : erro };
  }
  // Pages Search (quando aplicável) roda em paralelo com as contas conectadas.
  const pagesSearchPromise = querFb && !v.facebookHandle
    ? metaFetch(cfg.token, "/pages/search?q=" +
        encodeURIComponent(v.nicho + " " + v.cidade + (v.estado ? " " + v.estado : "")) +
        "&fields=" + encodeURIComponent(
          "id,name,username,link,category,about,phone,emails,website,fan_count,followers_count,location{city,state,street}") +
        "&limit=" + v.limite)
    : null;
  const contas = await metaContasConectadas(cfg.token, 100);
  // A ponte do Business Discovery é o Instagram profissional vinculado a uma
  // Página conectada — NUNCA o ID do usuário do token (cfg.conta), que era a
  // causa do erro "(#100) Tried accessing nonexisting field (business_discovery)".
  let igConectadoId = "", igConectadoUsername = "";
  const termos = termosDoNicho(v.nicho);
  let contasVerificadas = 0, conectadasCasaram = 0;
  if (contas.ok) {
    for (const pg of contas.contas) {
      contasVerificadas++;
      const ig = pg.instagram_business_account || null;
      if (ig?.id && !igConectadoId) { igConectadoId = ig.id; igConectadoUsername = ig.username || ""; }
      const texto = normalizarBusca([pg.name, pg.username, pg.category, pg.about,
        ig?.name, ig?.username, ig?.biography].join(" "));
      const bateNicho = termos.some((t) => texto.includes(t));
      const bateHandleIg = !!v.handle && (ig?.username || "").toLowerCase() === v.handle;
      const bateHandleFb = !!v.facebookHandle &&
        (pg.username || "").toLowerCase() === v.facebookHandle;
      if (!bateNicho && !bateHandleIg && !bateHandleFb) continue;
      conectadasCasaram++;
      if (querFb || bateHandleFb) {
        if (bateHandleFb && exatoFb) {
          Object.assign(exatoFb, { nome: pg.name || exatoFb.nome, categoria: pg.category || exatoFb.categoria,
            bio: pg.about || exatoFb.bio, telefone: pg.phone || "", email: (pg.emails || [])[0] || "",
            site: pg.website || "", facebook_id: pg.id,
            facebook_url: pg.link || exatoFb.facebook_url,
            seguidores: pg.followers_count ?? pg.fan_count ?? null,
            seguidores_facebook: pg.followers_count ?? pg.fan_count ?? null,
            instagram: ig?.username || exatoFb.instagram, instagram_id: ig?.id || "" });
          metaConfirmarExato(exatoFb, "Facebook conectado (@ exato)");
        } else if (!exatoFb || (pg.username || "").toLowerCase() !== v.facebookHandle) {
          const e = { ...metaEmpresaBase(v), id: "facebook:" + pg.id, fonte: "Facebook conectado",
            nome: pg.name || "Página", categoria: pg.category || "", bio: pg.about || "",
            endereco: [pg.location?.street, pg.location?.city, pg.location?.state].filter(Boolean).join(", "),
            cidade: pg.location?.city || v.cidade, estado: pg.location?.state || v.estado,
            telefone: pg.phone || "", email: (pg.emails || [])[0] || "", site: pg.website || "",
            facebook: pg.username || pg.id, facebook_id: pg.id,
            facebook_url: pg.link || ("https://www.facebook.com/" + (pg.username || pg.id)),
            seguidores: pg.followers_count ?? pg.fan_count ?? null,
            seguidores_facebook: pg.followers_count ?? pg.fan_count ?? null,
            seguidores_instagram: ig?.followers_count ?? null,
            instagram: ig?.username || "", instagram_id: ig?.id || "" };
          Object.assign(e, scoreProspeccao(e)); empresas.push(e);
        }
      }
      if ((querIg || bateHandleIg) && ig?.username) {
        if (bateHandleIg && exatoIg) {
          Object.assign(exatoIg, { nome: ig.name || exatoIg.nome, bio: ig.biography || exatoIg.bio,
            site: ig.website || pg.website || "", telefone: pg.phone || "",
            email: (pg.emails || [])[0] || "", instagram_id: ig.id,
            seguidores: ig.followers_count ?? null, seguidores_instagram: ig.followers_count ?? null,
            publicacoes: ig.media_count ?? null, foto: ig.profile_picture_url || "",
            facebook: pg.username || pg.id, facebook_id: pg.id });
          metaConfirmarExato(exatoIg, "Instagram conectado (@ exato)");
        } else if (!exatoIg || ig.username.toLowerCase() !== v.handle) {
          const e = { ...metaEmpresaBase(v), id: "instagram:" + ig.id, fonte: "Instagram conectado",
            nome: ig.name || pg.name || ("@" + ig.username), bio: ig.biography || "",
            site: ig.website || pg.website || "", telefone: pg.phone || "",
            email: (pg.emails || [])[0] || "", instagram: ig.username,
            instagram_url: "https://www.instagram.com/" + ig.username + "/",
            facebook: pg.username || pg.id, facebook_id: pg.id,
            seguidores: ig.followers_count ?? null, seguidores_instagram: ig.followers_count ?? null,
            seguidores_facebook: pg.followers_count ?? pg.fan_count ?? null, instagram_id: ig.id,
            publicacoes: ig.media_count ?? null, foto: ig.profile_picture_url || "" };
          Object.assign(e, scoreProspeccao(e)); empresas.push(e);
        }
      }
    }
    if (!conectadasCasaram && !v.handle && !v.facebookHandle)
      avisos.push("Instagram/Facebook: verifiquei " + contasVerificadas + " conta(s) conectada(s) ao ADM e nenhuma bateu com \"" +
        v.nicho + "\" (nem sinônimos) em nome/@/categoria. A API oficial da Meta NÃO faz busca aberta por nicho+cidade — " +
        "as empresas existem na rede, mas só aparecem aqui se a conta estiver conectada ou se você informar o @ exato (perfil profissional).");
  } else {
    avisos.push("Contas Meta conectadas não lidas: " + contas.erro +
      " Diagnóstico: " + await metaDiagnosticoPermissoes(cfg.token) +
      ". Gere o token como usuário com acesso às Páginas (não token de app) e aprove as permissões.");
  }
  // Instagram @ exato via Business Discovery, usando o IG conectado como ponte.
  if (v.handle && exatoIg && !exatoIg.perfil_confirmado) {
    if (!igConectadoId) {
      const diag = contas.ok
        ? "o token leu " + contasVerificadas + " Página(s), mas nenhuma tem Instagram profissional (Business/Criador) vinculado"
        : "não foi possível ler as Páginas conectadas";
      exatoIg.bio = "A API oficial não confirmou este @ porque " + diag +
        ". O card foi mantido: clique para abrir o perfil.";
      avisos.push("Instagram @" + v.handle + ": card mantido, mas sem confirmação da API — " + diag +
        ". Diagnóstico: " + await metaDiagnosticoPermissoes(cfg.token) +
        ". Vincule um Instagram profissional à Página do ADM e gere um token novo com essas permissões.");
    } else {
      const f = "business_discovery.username(" + v.handle +
        "){id,username,name,biography,website,followers_count,media_count,profile_picture_url}";
      const r = await metaFetch(cfg.token, "/" + igConectadoId + "?fields=" + encodeURIComponent(f));
      const bd = r.d?.business_discovery;
      if (r.ok && bd?.username) {
        Object.assign(exatoIg, { nome: bd.name || ("@" + bd.username), bio: bd.biography || exatoIg.bio,
          site: bd.website || "", instagram: bd.username,
          instagram_url: "https://www.instagram.com/" + bd.username + "/",
          seguidores: bd.followers_count ?? null, seguidores_instagram: bd.followers_count ?? null,
          instagram_id: bd.id || "", publicacoes: bd.media_count ?? null,
          foto: bd.profile_picture_url || "" });
        metaConfirmarExato(exatoIg, "Instagram Business Discovery (@ exato)");
      } else {
        exatoIg.bio = "A API oficial não confirmou este @ (perfil pessoal, restrito ou permissão faltando). " +
          "O card foi mantido: clique para abrir o perfil e conferir.";
        avisos.push("Instagram @" + v.handle + ": card mantido, mas a API oficial não confirmou" +
          (r.codigo ? " (erro #" + r.codigo + ": " + r.erro + ")" : ": " + (r.erro || "sem retorno")) +
          ". Ponte usada: Instagram conectado @" + (igConectadoUsername || igConectadoId) +
          ". Diagnóstico: " + await metaDiagnosticoPermissoes(cfg.token) +
          ". O perfil alvo precisa ser profissional (Business/Criador), sem restrição de idade.");
      }
    }
  }
  // Facebook @ exato: tenta Pages Search; sem Page Public Content Access a
  // API não confirma, mas o card clicável fica.
  if (v.facebookHandle && exatoFb && !exatoFb.perfil_confirmado) {
    const pf = "id,name,username,link,category,about,phone,emails,website,fan_count,followers_count,location{city,state,street}";
    const r = await metaFetch(cfg.token, "/pages/search?q=" + encodeURIComponent(v.facebookHandle) +
      "&fields=" + encodeURIComponent(pf) + "&limit=10");
    const pg = r.ok ? (r.d.data || []).find((x) =>
      (x.username || "").toLowerCase() === v.facebookHandle) : null;
    if (pg) {
      Object.assign(exatoFb, { nome: pg.name || exatoFb.nome, categoria: pg.category || exatoFb.categoria,
        bio: pg.about || exatoFb.bio, telefone: pg.phone || "", email: (pg.emails || [])[0] || "",
        site: pg.website || "", facebook_id: pg.id, facebook_url: pg.link || exatoFb.facebook_url,
        seguidores: pg.followers_count ?? pg.fan_count ?? null,
        seguidores_facebook: pg.followers_count ?? pg.fan_count ?? null });
      metaConfirmarExato(exatoFb, "Facebook Pages Search (@ exato)");
    } else {
      exatoFb.bio = "A API oficial não confirmou esta Página (busca aberta do Facebook exige Page Public Content Access aprovado). " +
        "O card foi mantido: clique para abrir e conferir.";
      avisos.push("Facebook @" + v.facebookHandle + ": card mantido, mas sem confirmação da API oficial" +
        (r.ok ? " (nenhuma Página com esse @ no Pages Search)" : " (" + r.erro + ")") +
        ". Sem Page Public Content Access aprovado no App Review, a Meta só confirma Página conectada ao ADM.");
    }
  }
  if (pagesSearchPromise) {
    const r = await pagesSearchPromise;
    if (r.ok) {
      for (const pg of r.d.data || []) {
        if (empresas.some((e) => e.id === "facebook:" + pg.id || e.facebook_id === pg.id)) continue;
        const e = { ...metaEmpresaBase(v), id: "facebook:" + pg.id, fonte: "Facebook Pages Search",
          nome: pg.name || "Página", categoria: pg.category || "", bio: pg.about || "",
          endereco: [pg.location?.street, pg.location?.city, pg.location?.state].filter(Boolean).join(", "),
          cidade: pg.location?.city || v.cidade, estado: pg.location?.state || v.estado,
          telefone: pg.phone || "", email: (pg.emails || [])[0] || "", site: pg.website || "",
          facebook: pg.username || pg.id, facebook_id: pg.id,
          facebook_url: pg.link || ("https://www.facebook.com/" + (pg.username || pg.id)),
          seguidores: pg.followers_count ?? pg.fan_count ?? null,
          seguidores_facebook: pg.followers_count ?? pg.fan_count ?? null };
        Object.assign(e, scoreProspeccao(e)); empresas.push(e);
      }
    } else if (!conectadasCasaram && !v.handle && !v.facebookHandle) {
      avisos.push("Facebook: busca aberta de Páginas exige Page Public Content Access aprovado no App Review da Meta (não aprovado neste app). Sem isso, a API oficial só entrega as contas conectadas e o Instagram por @ exato — não é que a empresa não exista no Facebook.");
    }
  }
  return { ok: empresas.length > 0 || contas.ok, empresas, avisos,
    erro: empresas.length || contas.ok ? null : (avisos[0] || "Meta não retornou perfis.") };
}
// ===== Autocomplete de cidade/UF (IBGE, fallback Nominatim) =====
// Digitar o começo do nome já lista "Cidade/UF" para selecionar — sem precisar
// digitar a UF. Fonte principal: API de Localidades do IBGE (municípios
// oficiais, sem chave), lista mínima cacheada no KV por 30 dias. Se o IBGE
// falhar, cai para o Nominatim (OpenStreetMap). Sem chave nem cartão.
const UFS_BR = ["AC","AL","AP","AM","BA","CE","DF","ES","GO","MA","MT","MS","MG","PA","PB","PR","PE","PI","RJ","RN","RS","RO","RR","SC","SP","SE","TO"];
const UF_POR_NOME_ESTADO = { acre:"AC", alagoas:"AL", amapa:"AP", amazonas:"AM", bahia:"BA",
  ceara:"CE", "distrito federal":"DF", "espirito santo":"ES", goias:"GO", maranhao:"MA",
  "mato grosso":"MT", "mato grosso do sul":"MS", "minas gerais":"MG", para:"PA", paraiba:"PB",
  parana:"PR", pernambuco:"PE", piaui:"PI", "rio de janeiro":"RJ", "rio grande do norte":"RN",
  "rio grande do sul":"RS", rondonia:"RO", roraima:"RR", "santa catarina":"SC", "sao paulo":"SP",
  sergipe:"SE", tocantins:"TO" };
let cacheMunicipiosIbge = null, cacheMunicipiosEm = 0;
async function listarMunicipiosIbge(env) {
  if (cacheMunicipiosIbge && Date.now() - cacheMunicipiosEm < 2592000000) return cacheMunicipiosIbge;
  try {
    const cache = env.PROSPECTAAI_KV && await env.PROSPECTAAI_KV.get("ibge:municipios:v1");
    if (cache) {
      const lista = JSON.parse(cache);
      if (Array.isArray(lista) && lista.length > 1000) {
        cacheMunicipiosIbge = lista; cacheMunicipiosEm = Date.now(); return lista;
      }
    }
  } catch {}
  let r;
  try {
    r = await fetchComTimeout(
      "https://servicodados.ibge.gov.br/api/v1/localidades/municipios?view=nivelado",
      { headers: { accept: "application/json", "user-agent": "ProspectaAI/1.0 (autocomplete de cidade)" } }, 12000);
  } catch { return null; }
  if (!r.ok) return null;
  const d = await r.json().catch(() => null);
  if (!Array.isArray(d) || !d.length) return null;
  const vistos = new Set(), lista = [];
  for (const m of d) {
    const nome = limparTexto(m["municipio-nome"] || m.nome, 80);
    const uf = limparTexto(m["UF-sigla"] || m.microrregiao?.mesorregiao?.UF?.sigla ||
      m["regiao-imediata"]?.["regiao-intermediaria"]?.UF?.sigla, 2).toUpperCase();
    if (!nome || !UFS_BR.includes(uf)) continue;
    const chave = normalizarBusca(nome) + "/" + uf;
    if (vistos.has(chave)) continue;
    vistos.add(chave);
    lista.push({ nome, uf, ibge_id: Number(m["municipio-id"] || m.id) || null });
  }
  if (!lista.length) return null;
  cacheMunicipiosIbge = lista; cacheMunicipiosEm = Date.now();
  // Só cacheia no KV a lista completa (evita guardar resposta parcial).
  if (lista.length > 1000) {
    try { await env.PROSPECTAAI_KV.put("ibge:municipios:v1", JSON.stringify(lista),
      { expirationTtl: 2592000 }); } catch {}
  }
  return lista;
}
function ranquearCidades(lista, termo, ufFiltro, limite, fonte) {
  const termoNorm = normalizarBusca(termo).replace(/\s*\/\s*[a-z]{2}$/, "").trim();
  const tokens = termoNorm.split(/\s+/).filter(Boolean);
  const achadas = [];
  for (const c of lista) {
    if (ufFiltro && c.uf !== ufFiltro) continue;
    const nomeNorm = normalizarBusca(c.nome);
    const alvo = nomeNorm + " " + c.uf.toLowerCase();
    let peso = null;
    if (nomeNorm.startsWith(termoNorm)) peso = 0;
    else if (nomeNorm.split(/\s+/).some((w) => w.startsWith(tokens[0] || "")) &&
             tokens.every((t) => alvo.includes(t))) peso = 1;
    else if (nomeNorm.includes(termoNorm)) peso = 2;
    else if (tokens.length > 1 && tokens.every((t) => alvo.includes(t))) peso = 3;
    if (peso == null) continue;
    achadas.push({ ...c, _peso: peso });
  }
  achadas.sort((a, b2) => (a._peso - b2._peso) || (a.nome.length - b2.nome.length) ||
    a.nome.localeCompare(b2.nome, "pt-BR") || a.uf.localeCompare(b2.uf));
  return achadas.slice(0, limite).map((c) => ({ nome: c.nome, cidade: c.nome, uf: c.uf,
    estado: c.uf, rotulo: c.nome + "/" + c.uf, ibge_id: c.ibge_id || null, fonte }));
}
async function cidadesAutocomplete(env, b) {
  const termo = limparTexto(b.termo ?? b.q ?? b.cidade, 60);
  const limite = Math.min(12, Math.max(1, parseInt(b.limite) || 8));
  const ufFiltro = limparTexto(b.estado ?? b.uf, 2).toUpperCase();
  if (termo.length < 2) return { ok: true, cidades: [], fonte: "IBGE" };
  const municipios = await listarMunicipiosIbge(env);
  if (municipios) {
    const cidades = ranquearCidades(municipios, termo,
      UFS_BR.includes(ufFiltro) ? ufFiltro : "", limite, "IBGE");
    return { ok: true, cidades, fonte: "IBGE" };
  }
  // Fallback: Nominatim (OpenStreetMap), também sem chave/cartão.
  const q = new URLSearchParams({ q: termo + ", Brasil", format: "jsonv2", limit: "10",
    addressdetails: "1", countrycodes: "br" });
  let r;
  try {
    r = await fetchComTimeout("https://nominatim.openstreetmap.org/search?" + q, {
      headers: { "user-agent": "ProspectaAI/1.0 (autocomplete de cidade)",
        accept: "application/json", "accept-language": "pt-BR" } }, 10000);
  } catch { return { ok: false, cidades: [], erro: "Autocomplete de cidade indisponível agora. Digite a cidade e a UF manualmente." }; }
  if (!r.ok) return { ok: false, cidades: [], erro: "Autocomplete de cidade indisponível agora. Digite a cidade e a UF manualmente." };
  const d = await r.json().catch(() => []);
  const vistos = new Set(), lista = [];
  for (const hit of Array.isArray(d) ? d : []) {
    const a = hit.address || {};
    const nome = limparTexto(a.city || a.town || a.municipality || a.village || hit.name, 80);
    const uf = (String(a["ISO3166-2-lvl4"] || "").split("-").pop() ||
      UF_POR_NOME_ESTADO[normalizarBusca(a.state || "")] || "").toUpperCase();
    if (!nome || !UFS_BR.includes(uf)) continue;
    const chave = normalizarBusca(nome) + "/" + uf;
    if (vistos.has(chave)) continue;
    vistos.add(chave);
    lista.push({ nome, uf, ibge_id: null });
  }
  return { ok: true, fonte: "OpenStreetMap/Nominatim",
    cidades: ranquearCidades(lista, termo, UFS_BR.includes(ufFiltro) ? ufFiltro : "", limite,
      "OpenStreetMap/Nominatim") };
}
// Seguidores dos @ encontrados na busca (Web/OSM/Meta): Business Discovery
// em paralelo p/ até 8 perfis profissionais sem seguidores ainda. É a
// quantidade oficial — nunca lista de seguidores.
async function metaEnriquecerSeguidores(env, sessao, empresas) {
  const alvos = empresas.filter((e) => e.instagram && e.seguidores_instagram == null)
    .slice(0, 8);
  if (!alvos.length) return 0;
  const cfg = await lerCfg(env, sessao, "meta_api");
  if (!cfg?.token) return 0;
  const contas = await metaContasConectadas(cfg.token, 50);
  if (!contas.ok) return 0;
  let ponteId = "";
  for (const pg of contas.contas)
    if (pg.instagram_business_account?.id) { ponteId = pg.instagram_business_account.id; break; }
  if (!ponteId) return 0;
  let enriquecidos = 0;
  await Promise.all(alvos.map(async (e) => {
    const handle = String(e.instagram).replace(/^@/, "").toLowerCase();
    if (!/^[a-z0-9._]{2,30}$/.test(handle)) return;
    const f = "business_discovery.username(" + handle + "){id,username,name," +
      "followers_count,media_count,profile_picture_url}";
    const r = await metaFetch(cfg.token, "/" + ponteId + "?fields=" + encodeURIComponent(f));
    const bd = r.d?.business_discovery;
    if (!r.ok || !bd?.username) return;
    e.seguidores = bd.followers_count ?? e.seguidores;
    e.seguidores_instagram = bd.followers_count ?? null;
    e.publicacoes = bd.media_count ?? e.publicacoes ?? null;
    e.instagram_id = e.instagram_id || bd.id || "";
    if (!e.foto && bd.profile_picture_url) e.foto = bd.profile_picture_url;
    e.seguidores_fonte = "Instagram Business Discovery";
    enriquecidos++;
  }));
  return enriquecidos;
}
async function prospeccaoBuscar(env, sessao, b) {
  const nicho = limparTexto(b.nicho, 100), cidade = limparTexto(b.cidade, 100);
  const estado = limparTexto(b.estado, 2).toUpperCase();
  if (nicho.length < 2) return { ok: false, erro: "Informe o nicho (ex.: estética automotiva)." };
  if (cidade.length < 2) return { ok: false, erro: "Informe a cidade." };
  if (estado && !UFS_BR.includes(estado)) return { ok: false, erro: "Estado inválido: use a sigla (MG, SP, RJ...)." };
  let fontes = Array.isArray(b.fontes) ? b.fontes.map((f) => limparTexto(f, 20).toLowerCase()) : ["web", "osm"];
  fontes = [...new Set(fontes.filter((f) => ["web","osm","google","instagram","facebook"].includes(f)))];
  if (!fontes.length) return { ok: false, erro: "Escolha ao menos uma fonte: Web pública/CNPJ (grátis), OpenStreetMap (grátis), Google, Instagram ou Facebook." };
  const extrairHandle = (valor, rede) => limparTexto(valor, 120)
    .replace(new RegExp("^https?://(www\\.|m\\.)?" + rede + "\\.com/", "i"), "")
    .replace(/^@/, "").split(/[/?#]/)[0].toLowerCase();
  const handle = extrairHandle(b.handle, "instagram");
  if (handle && !/^[a-z0-9._]{2,30}$/.test(handle))
    return { ok: false, erro: "@ do Instagram inválido: use só letras, números, ponto e underline." };
  const facebookHandle = extrairHandle(b.facebook_handle ?? b.facebookHandle, "facebook");
  if (facebookHandle && !/^[a-z0-9._-]{3,50}$/.test(facebookHandle))
    return { ok: false, erro: "@ do Facebook inválido: use o nome de usuário da Página (letras, números, ponto)." };
  const limite = Math.min(100, Math.max(5, parseInt(b.limite) || 20));
  const hora = new Date().toISOString().slice(0, 13);
  const rlKey = "prospeccao_rl:" + sessao.papel + ":" + sessao.id + ":" + hora;
  try {
    const usos = parseInt((await env.PROSPECTAAI_KV.get(rlKey)) || "0", 10);
    if (usos >= 60) return { ok: false, erro: "Limite de buscas desta hora atingido (proteção de cota/custo). Tente na próxima hora." };
    await env.PROSPECTAAI_KV.put(rlKey, String(usos + 1), { expirationTtl: 3700 });
  } catch {}
  const v = { nicho, cidade, estado, fontes, handle, facebookHandle, limite };
  const querWeb = fontes.includes("web"), querOsm = fontes.includes("osm"), querGoogle = fontes.includes("google");
  // Web pública/CNPJ + OSM primeiro (grátis, sem cartão); Google Places só
  // como fallback se Web/OSM falharem ou voltarem vazios — ou direto, se só
  // o Google foi escolhido.
  // Todas as fontes em paralelo; o tempo total é o da fonte mais lenta.
  // @ exato informado sempre entra (mesmo se a caixinha da rede estiver
  // desmarcada): o card clicável não pode sumir.
  const tempos = {};
  const medir = async (nome, promessa) => {
    const inicio = Date.now();
    try { return await promessa; }
    finally { tempos[nome] = Date.now() - inicio; }
  };
  const inicioTotal = Date.now();
  const [web, osm, meta] = await Promise.all([
    querWeb ? medir("web", prospeccaoWebPublica(env, sessao, v)) : Promise.resolve(null),
    querOsm ? medir("osm", prospeccaoOsm(env, sessao, v)) : Promise.resolve(null),
    (fontes.includes("instagram") || fontes.includes("facebook") || handle || facebookHandle)
      ? medir("meta", prospeccaoMeta(env, sessao, v)) : Promise.resolve(null) ]);
  let google = null, googleFallback = false;
  const gratisVazio = (!querWeb || !web?.ok || !(web.empresas || []).length) &&
    (!querOsm || !osm?.ok || !(osm.empresas || []).length);
  if (querGoogle && gratisVazio) {
    googleFallback = querWeb || querOsm;
    google = await medir("google", prospeccaoGoogle(env, sessao, v));
  }
  const todas = [...(web?.empresas || []), ...(osm?.empresas || []), ...(google?.empresas || []), ...(meta?.empresas || [])];
  const empresas = [];
  const hostDe = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
  const compacto = (v) => normalizarBusca(v).replace(/[^a-z0-9]/g, "");
  const casaHandleNome = (handle, nome) => {
    const h = compacto(handle), n = compacto(nome);
    if (h.length < 6 || n.length < 6) return false;
    return h.startsWith(n.slice(0, 10)) || n.startsWith(h.slice(0, 10)) ||
      h.includes(n) || n.includes(h);
  };
  for (const e of todas) {
    const existente = empresas.find((x) =>
      (e.instagram && x.instagram && e.instagram === x.instagram) ||
      (e.site && x.site && hostDe(e.site) && hostDe(e.site) === hostDe(x.site)) ||
      (normalizarBusca(e.nome).replace(/^@/, "") === normalizarBusca(x.nome).replace(/^@/, "") &&
       e.nome.length > 3) ||
      // @ exato que casa com o nome da empresa achada (ex.:
      // @ssdrywallforros_e_divisorias + "SS Drywall Forros e Divisorias")
      // funde no mesmo card: telefone da empresa + perfil clicável.
      (e.perfil_exato && ((e.instagram && casaHandleNome(e.instagram, x.nome)) ||
        (e.facebook && casaHandleNome(e.facebook, x.nome)))));
    if (!existente) { empresas.push(e); continue; }
    for (const [k, val] of Object.entries(e))
      if ((existente[k] === "" || existente[k] == null) && val !== "" && val != null) existente[k] = val;
    if (!existente.fonte.includes(e.fonte)) existente.fonte += " + " + e.fonte;
    existente.perfil_exato = !!(existente.perfil_exato || e.perfil_exato);
    existente.perfil_confirmado = !!(existente.perfil_confirmado || e.perfil_confirmado);
    if (e.perfil_exato && !existente.instagram_url) existente.instagram_url = e.instagram_url || "";
    if (e.perfil_exato && !existente.facebook_url) existente.facebook_url = e.facebook_url || "";
    existente.sinais = [...new Set([...(existente.sinais || []), ...(e.sinais || [])])];
    existente.score = Math.max(existente.score || 0, e.score || 0);
  }
  if (fontes.includes("instagram") || handle)
    await medir("meta_seguidores", metaEnriquecerSeguidores(env, sessao, empresas));
  const contatoFinal = (e) => (e.telefone ? 2 : 0) + (e.site ? 1 : 0) + (e.email ? 1 : 0);
  // @ exato primeiro; depois quem tem contato direto e melhor score.
  empresas.sort((a, b2) => Number(!!b2.perfil_exato) - Number(!!a.perfil_exato) ||
    contatoFinal(b2) - contatoFinal(a) || (b2.score || 0) - (a.score || 0));
  const erros = { web: web && !web.ok ? web.erro : null,
                  osm: osm && !osm.ok ? osm.erro : null,
                  google: google && !google.ok ? google.erro : null,
                  meta: meta && !meta.ok ? meta.erro : null };
  const avisos = [...(web?.avisos || []), ...(osm?.avisos || []), ...(meta?.avisos || [])];
  if (querOsm)
    avisos.push("Dados © colaboradores do OpenStreetMap (ODbL), gratuitos e sem cartão: cobertura varia por cidade e telefone/site só aparecem quando cadastrados no mapa. Confira antes de abordar.");
  if (googleFallback && google?.ok)
    avisos.push("Web pública/CNPJ e OpenStreetMap não retornaram empresas aqui, então o Google Places entrou como fallback.");
  if (google?.ok)
    avisos.push("Dados do Google Places: confira antes de abordar; e-mail/rede social só aparecem quando a empresa expõe no próprio site.");
  // Zero resultado não significa "não existe": diz o que foi tentado e o
  // próximo passo concreto, sem empurrar cartão/Google como única saída.
  const sugestoes = [];
  if (!empresas.length) {
    const sinonimos = termosDoNicho(nicho).filter((t) => t !== normalizarBusca(nicho));
    if (sinonimos.length) sugestoes.push("tentar o nicho como \"" + sinonimos.slice(0, 3).join("\", \"") + "\"");
    sugestoes.push("informar o @ exato do Instagram da empresa (perfil profissional)");
    sugestoes.push("buscar numa cidade vizinha maior");
    avisos.push("Nenhuma empresa de \"" + nicho + "\" em " + cidade + (estado ? "/" + estado : "") +
      " foi localizada nas fontes escolhidas" +
      (querWeb || querOsm ? " (" + [querWeb ? "Web pública/CNPJ por nome/sinônimo/CNAE no município" : "",
        querOsm ? "OpenStreetMap ampliado para raio de até 60 km e por sinônimos" : ""].filter(Boolean).join("; ") + ")" : "") +
      ". Isso não quer dizer que não exista: o cadastro no CNPJ/mapa pode estar incompleto e a Meta não libera busca aberta. Próximos passos: " +
      sugestoes.join("; ") + "." +
      (querGoogle ? "" : " O Google Places é opcional e exige faturamento/cartão; a busca interna usa Web pública/CNPJ + OpenStreetMap + Meta oficial."));
  }
  // Quantidade pedida (até 100) é o teto do retorno somando as fontes.
  const empresasFinais = empresas.slice(0, limite);
  tempos.total = Date.now() - inicioTotal;
  return { ok: empresasFinais.length > 0 || !!(web?.ok || osm?.ok || google?.ok || meta?.ok),
    empresas: empresasFinais, erros, avisos, tempos,
    sugestoes, consulta: { nicho, cidade, estado, fontes, handle, facebook_handle: facebookHandle, limite } };
}


// Seguidores (só quantidade) + quem comentou (público) via Meta oficial.
// Funcional nos dois caminhos que a API oficial libera:
//  1) Conta CONECTADA ao ADM (IG profissional vinculado à Página e/ou a
//     própria Página): publicações + comentários com nome/@ de quem comentou
//     (instagram_manage_comments / pages_read_user_content + token da Página).
//  2) Outra empresa por @ exato: Business Discovery entrega seguidores,
//     publicações e contagem de comentários — a Meta NÃO entrega os nomes de
//     quem comentou em conta de terceiro, nem lista de seguidores. Sem
//     scraping/login: o card do perfil volta clicável p/ Direct/Messenger e
//     o diagnóstico diz exatamente qual permissão/vínculo falta.
async function prospeccaoComentaristas(env, sessao, b) {
  const handle = limparTexto(b.instagram, 40)
    .replace(/^https?:\/\/(www\.)?instagram\.com\//i, "").replace(/^@/, "")
    .split(/[/?#]/)[0].toLowerCase();
  const igIdPedido = /^\d+$/.test(String(b.instagram_id || "")) ? String(b.instagram_id) : "";
  const fbUser = limparTexto(b.facebook, 80)
    .replace(/^https?:\/\/(www\.|m\.)?facebook\.com\//i, "").replace(/^@/, "")
    .split(/[/?#]/)[0];
  let fbIdPedido = /^\d+$/.test(String(b.facebook_id || "")) ? String(b.facebook_id)
    : (/^\d+$/.test(fbUser) ? fbUser : "");
  if (handle && !/^[a-z0-9._]{2,30}$/.test(handle))
    return { ok: false, erro: "@ do Instagram inválido." };
  if (!handle && !igIdPedido && !fbUser && !fbIdPedido)
    return { ok: false, erro: "Essa empresa não tem Instagram/Facebook localizado para consultar." };
  const alvo = { nome: limparTexto(b.nome, 120), instagram: handle, facebook: fbUser,
    instagram_url: handle ? "https://www.instagram.com/" + handle + "/" : "",
    facebook_url: fbUser ? "https://www.facebook.com/" + fbUser : "" };
  const cfg = await lerCfg(env, sessao, "meta_api");
  if (!cfg?.token) {
    const erro = sessao.papel === "adm"
      ? "Meta não conectado. Cole o token global oficial no card Meta de Conexões com: " +
        META_PERMISSOES_COMENTARISTAS.join(", ") + "."
      : "Meta ainda não foi configurado pelo ADM.";
    return { ok: true, seguidores: { instagram: null, facebook: null },
      publicacoes: [], comentaristas: [], avisos: [erro], alvo,
      diagnostico: { token: false, permissoes_faltando: [...META_PERMISSOES_COMENTARISTAS],
        proximo_passo: "ADM: conectar o token Meta em Conexões e vincular um Instagram profissional à Página." } };
  }
  const hora = new Date().toISOString().slice(0, 13);
  const rlKey = "prospeccao_coment_rl:" + sessao.papel + ":" + sessao.id + ":" + hora;
  try {
    const usos = parseInt((await env.PROSPECTAAI_KV.get(rlKey)) || "0", 10);
    if (usos >= 60) return { ok: false, erro: "Limite de consultas desta hora atingido (proteção de cota). Tente na próxima hora." };
    await env.PROSPECTAAI_KV.put(rlKey, String(usos + 1), { expirationTtl: 3700 });
  } catch {}
  const avisos = [];
  const seguidores = { instagram: null, facebook: null };
  const publicacoes = [];
  const mapa = new Map();
  const addComentarista = (c) => {
    const chaveC = c.rede + ":" + (c.usuario || c.nome || "").toLowerCase();
    if (!c.nome && !c.usuario) return;
    const atual = mapa.get(chaveC);
    if (!atual) { mapa.set(chaveC, { ...c, comentarios: 1 }); return; }
    atual.comentarios++;
    if (String(c.ultima_data || "") > String(atual.ultima_data || "")) {
      atual.ultimo_comentario = c.ultimo_comentario; atual.ultima_data = c.ultima_data;
      atual.publicacao_url = c.publicacao_url;
    }
  };
  // Permissões + contas conectadas em paralelo (diagnóstico sempre presente).
  const [permissoes, contas] = await Promise.all([
    metaPermissoes(cfg.token, META_PERMISSOES_COMENTARISTAS),
    metaContasComTokenPagina(cfg.token, 50) ]);
  let pagina = null, igConectado = null, igPonte = null;
  if (contas.ok) {
    for (const pg of contas.contas) {
      const ig = pg.instagram_business_account || null;
      if (ig?.id && !igPonte) igPonte = { ...ig, pagina: pg.name || "", pagina_id: pg.id };
      if ((fbIdPedido && pg.id === fbIdPedido) ||
          (fbUser && pg.username && pg.username.toLowerCase() === fbUser.toLowerCase())) pagina = pg;
      if (ig && ((igIdPedido && ig.id === igIdPedido) ||
          (handle && ig.username && ig.username.toLowerCase() === handle))) {
        igConectado = ig; if (!pagina) pagina = pg;
      }
    }
  } else {
    avisos.push("Contas Meta conectadas não lidas: " + contas.erro +
      " Diagnóstico: " + (permissoes.faltando.length
        ? "permissões faltando no token: " + permissoes.faltando.join(", ")
        : "permissões principais presentes") +
      ". Gere o token como usuário com acesso às Páginas (não token de app).");
  }
  if (pagina) seguidores.facebook = pagina.followers_count ?? pagina.fan_count ?? null;
  if (igConectado) seguidores.instagram = igConectado.followers_count ?? null;

  // Instagram conectado: publicações paginadas + quem comentou (inclui
  // respostas aos comentários), em paralelo com teto de cota.
  if (igConectado?.id) {
    const mf = "id,caption,permalink,timestamp,comments_count,like_count,media_type";
    const medias = await metaColetarPaginado(cfg.token,
      "/" + igConectado.id + "/media?fields=" + encodeURIComponent(mf) + "&limit=25", 25);
    if (medias.ok) {
      for (const m of medias.itens) publicacoes.push({ rede: "Instagram", id: m.id,
        url: m.permalink || "", data: m.timestamp || "",
        comentarios_total: m.comments_count ?? null, curtidas: m.like_count ?? null });
      const comComentarios = medias.itens.filter((x) => (x.comments_count || 0) > 0).slice(0, 10);
      const resultados = await Promise.all(comComentarios.map((m) =>
        metaColetarPaginado(cfg.token, "/" + m.id + "/comments?fields=" +
          encodeURIComponent("id,text,timestamp,username,like_count," +
            "replies{id,text,timestamp,username}") + "&limit=50", 100)
          .then((cs) => ({ m, cs }))));
      let erroComentarios = null;
      for (const { m, cs } of resultados) {
        if (!cs.ok) { erroComentarios = cs.erro; continue; }
        const registrar = (c) => {
          const u = String(c.username || "").toLowerCase();
          if (!u || u === handle) return;
          addComentarista({ nome: "@" + u, usuario: u, rede: "Instagram",
            perfil_url: "https://www.instagram.com/" + u + "/",
            mensagem_url: "https://www.instagram.com/" + u + "/",
            ultimo_comentario: limparTexto(c.text, 220), ultima_data: c.timestamp || "",
            publicacao_url: m.permalink || "" });
        };
        for (const c of cs.itens) {
          registrar(c);
          for (const resp of c.replies?.data || []) registrar(resp);
        }
      }
      if (erroComentarios) avisos.push("Comentários do Instagram não lidos: " + erroComentarios +
        " Confira instagram_manage_comments no token e o vínculo do IG profissional à Página.");
      else if (comComentarios.length && !mapa.size)
        avisos.push("Publicações lidas, mas a Meta não retornou comentaristas públicos nelas.");
    } else {
      avisos.push("Publicações do Instagram conectado não lidas: " + medias.erro +
        " Confira instagram_basic + instagram_manage_comments.");
    }
  } else if (handle && igPonte?.id) {
    // Outra empresa: Business Discovery = seguidores + publicações/contagem.
    const f = "business_discovery.username(" + handle + "){id,username,name,biography,website," +
      "followers_count,media_count,profile_picture_url," +
      "media.limit(25){id,permalink,timestamp,comments_count,like_count}}";
    const r = await metaFetch(cfg.token, "/" + igPonte.id + "?fields=" + encodeURIComponent(f));
    const bd = r.d?.business_discovery;
    if (r.ok && bd?.username) {
      seguidores.instagram = bd.followers_count ?? null;
      alvo.nome = bd.name || alvo.nome; alvo.foto = bd.profile_picture_url || "";
      alvo.confirmado_instagram = true; alvo.publicacoes_total = bd.media_count ?? null;
      for (const m of bd.media?.data || []) publicacoes.push({ rede: "Instagram", id: m.id,
        url: m.permalink || "", data: m.timestamp || "",
        comentarios_total: m.comments_count ?? null, curtidas: m.like_count ?? null });
      avisos.push("Instagram de outra empresa confirmado pela API oficial: seguidores e " +
        "comentários por publicação acima. A Meta não libera os nomes de quem comentou " +
        "em conta de terceiro (Business Discovery) nem lista de seguidores — nomes só em " +
        "conta conectada ao ADM com instagram_manage_comments, ou captura opt-in. " +
        "Use o card do perfil para abrir o Direct e abordar 1 a 1.");
    } else {
      avisos.push("Instagram @" + handle + " não retornou pela API oficial" +
        (r.codigo ? " (erro #" + r.codigo + ": " + r.erro + ")" : ": " + (r.erro || "sem retorno")) +
        ". Ponte usada: @" + (igPonte.username || igPonte.id) +
        ". O alvo precisa ser profissional (Business/Criador), sem restrição de idade; " +
        "permissões faltando: " + (permissoes.faltando.join(", ") || "nenhuma das principais") + ".");
    }
  } else if (handle) {
    avisos.push("Para consultar @" + handle + " falta um Instagram profissional (Business/Criador) " +
      "vinculado a uma Página conectada — ele é a ponte do Business Discovery. " +
      "Permissões faltando: " + (permissoes.faltando.join(", ") || "nenhuma das principais") + ".");
  }

  // Facebook: resolve @ -> Página via Pages Search quando possível (exige
  // Page Public Content Access p/ terceiros); Página conectada usa o token
  // da Página e entrega quem comentou com pages_read_user_content.
  if (!pagina && !fbIdPedido && fbUser) {
    const pf = "id,name,username,link,fan_count,followers_count";
    const r = await metaFetch(cfg.token, "/pages/search?q=" + encodeURIComponent(fbUser) +
      "&fields=" + encodeURIComponent(pf) + "&limit=10");
    const pg = r.ok ? (r.d.data || []).find((x) =>
      (x.username || "").toLowerCase() === fbUser.toLowerCase()) : null;
    if (pg) {
      fbIdPedido = pg.id;
      seguidores.facebook = pg.followers_count ?? pg.fan_count ?? null;
      alvo.facebook_url = pg.link || alvo.facebook_url; alvo.confirmado_facebook = true;
    }
  }
  const fbAlvo = pagina?.id || fbIdPedido;
  if (fbAlvo) {
    const tokenPagina = pagina?.access_token || cfg.token;
    const pf = "id,message,permalink_url,created_time";
    const posts = await metaColetarPaginado(tokenPagina,
      "/" + fbAlvo + "/posts?fields=" + encodeURIComponent(pf) + "&limit=25", 25);
    if (posts.ok) {
      const comPosts = posts.itens.slice(0, 10);
      const lerComentarios = async (post) => {
        let cs = await metaColetarPaginado(tokenPagina, "/" + post.id +
          "/comments?filter=stream&summary=1&fields=" +
          encodeURIComponent("id,message,created_time,from{id,name,link,picture{url}}") +
          "&limit=50", 100);
        if (!cs.ok) // campo link/foto pode derrubar por permissão: tenta o básico
          cs = await metaColetarPaginado(tokenPagina, "/" + post.id +
            "/comments?filter=stream&summary=1&fields=" +
            encodeURIComponent("id,message,created_time,from{id,name}") + "&limit=50", 100);
        return { post, cs };
      };
      const resultados = await Promise.all(comPosts.map(lerComentarios));
      let semNome = 0, lidos = 0, erroComentarios = null;
      for (const { post, cs } of resultados) {
        publicacoes.push({ rede: "Facebook", id: post.id, url: post.permalink_url || "",
          data: post.created_time || "",
          comentarios_total: cs.ok ? cs.itens.length : null, curtidas: null });
        if (!cs.ok) { erroComentarios = cs.erro; continue; }
        lidos++;
        for (const c of cs.itens) {
          const nome = limparTexto(c.from?.name, 80), fid = String(c.from?.id || "");
          if (!nome) { semNome++; continue; }
          if (fid && fid === String(fbAlvo)) continue;
          const perfil = c.from?.link || (fid ? "https://www.facebook.com/" + fid : "");
          addComentarista({ nome, usuario: fid, rede: "Facebook", perfil_url: perfil,
            mensagem_url: perfil, foto: c.from?.picture?.data?.url || "",
            ultimo_comentario: limparTexto(c.message, 220),
            ultima_data: c.created_time || "", publicacao_url: post.permalink_url || "" });
        }
      }
      if (erroComentarios) avisos.push("Comentários do Facebook não lidos: " + erroComentarios +
        " Confira pages_read_user_content e use a Página conectada (token da Página).");
      if (semNome > 0)
        avisos.push(semNome + " comentário(s) do Facebook vieram sem nome: a Meta só entrega o nome de quem comentou com pages_read_user_content na Página conectada (ou Page Public Content Access aprovado, ainda assim sem garantia de nome).");
      if (!pagina && lidos && ![...mapa.values()].some((c) => c.rede === "Facebook"))
        avisos.push("Página de outra empresa: sem Page Public Content Access aprovado no App Review, a Meta não entrega os comentaristas dela — seguidores/publicações acima são o que a API libera.");
    } else if (!pagina) {
      avisos.push("Publicações do Facebook não lidas: " + posts.erro +
        " Página de outra empresa exige Page Public Content Access aprovado no App Review.");
    } else {
      avisos.push("Publicações da Página conectada não lidas: " + posts.erro +
        " Confira pages_read_engagement + pages_read_user_content no token.");
    }
    if (seguidores.facebook == null && !pagina) {
      const r = await metaFetch(cfg.token, "/" + fbAlvo + "?fields=" +
        encodeURIComponent("id,name,username,followers_count,fan_count"));
      if (r.ok) seguidores.facebook = r.d.followers_count ?? r.d.fan_count ?? null;
    }
  } else if (fbUser) {
    avisos.push("Facebook @" + fbUser + ": a API oficial não resolveu o ID da Página " +
      "(busca aberta exige Page Public Content Access aprovado). Card mantido para abrir " +
      "o perfil/Messenger; seguidores e comentaristas só de Página conectada ou com esse acesso aprovado.");
  }

  const comentaristas = [...mapa.values()]
    .sort((a, b2) => (b2.comentarios - a.comentarios) ||
      String(b2.ultima_data || "").localeCompare(String(a.ultima_data || "")))
    .slice(0, 100);
  const diagnostico = {
    token: true,
    permissoes_concedidas: permissoes.concedidas,
    permissoes_faltando: permissoes.faltando,
    paginas_conectadas: contas.ok ? contas.contas.length : 0,
    instagram_ponte: igPonte ? "@" + (igPonte.username || igPonte.id) : null,
    instagram_alvo_conectado: !!igConectado,
    facebook_alvo_conectado: !!pagina,
    pode_quem_comentou_instagram: !!igConectado &&
      !permissoes.faltando.includes("instagram_manage_comments"),
    pode_quem_comentou_facebook: !!pagina &&
      !permissoes.faltando.includes("pages_read_user_content"),
    proximo_passo: permissoes.faltando.length
      ? "Gerar token novo aprovando: " + permissoes.faltando.join(", ") + "."
      : !igPonte
        ? "Vincular um Instagram profissional (Business/Criador) à Página do ADM no Meta Business Suite."
        : (!igConectado && !pagina)
          ? "Seguidores por @ já funcionam; nomes de quem comentou só na conta conectada (ou Page Public Content Access p/ Facebook de terceiro)."
          : "Conta conectada: quem comentou e seguidores vêm da API oficial." };
  return { ok: true, seguidores, publicacoes, comentaristas, avisos, alvo, diagnostico,
    empresa: { nome: alvo.nome, instagram: handle, facebook: fbUser } };
}

async function testarServico(sv,cfg){
  const t=cfg.token||"";
  if(sv==="google_places"){ if(!t) return {ok:false,erro:"Informe a chave da Places API (New)."};
    const r=await placesSearch(t,"empresa em São Paulo SP",1);
    return r.ok?{ok:true,conta:"Places API (New)",conta_nome:"Google Places"}:r; }
  if(sv==="meta_api"){ if(!t) return {ok:false,erro:"Informe o token oficial da Meta."};
    const [r,validade]=await Promise.all([metaFetch(t,"/me?fields=id,name"),metaValidade(t)]);
    return r.ok&&r.d.id?{ok:true,conta:"",conta_nome:r.d.name||"",meta_validade:validade}
      :{ok:false,erro:r.erro||"Token Meta recusado.",meta_validade:validade}; }
  return {ok:false,erro:"Serviço inválido."};
}
export async function onRequestGet({request,env}){
  const sessao=await lerSessao(env,request);
  if(!sessao) return json({ok:false,erro:"Sessão expirada. Entre novamente."},401);
  const semAcesso=await exigirAcesso(env,sessao); if(semAcesso) return semAcesso;
  const out=[{servico:"web_publica",global:true,pode_configurar:false,conectado:true,
    configurado:true,conta:"",conta_nome:"Web pública/CNPJ (grátis, sem chave)",testado_em:null,erro:null},
    {servico:"openstreetmap",global:true,pode_configurar:false,conectado:true,
    configurado:true,conta:"",conta_nome:"OpenStreetMap (grátis, sem chave)",testado_em:null,erro:null}];
  for(const sv of SERVICOS){ let cfg=await lerCfg(env,sessao,sv);
    if(sv==="meta_api"&&sessao.papel==="adm"&&cfg) cfg=await metaValidadeAtual(env,sessao,cfg);
    out.push(statusDe(sv,cfg,sessao.papel)); }
  return json({ok:true,conexoes:out});
}
export async function onRequestPost({request,env}){
  const sessao=await lerSessao(env,request);
  if(!sessao) return json({ok:false,erro:"Sessão expirada. Entre novamente."},401);
  const semAcesso=await exigirAcesso(env,sessao); if(semAcesso) return semAcesso;
  if(!env.PROSPECTAAI_KV||!env.SESSION_SECRET) return json({ok:false,erro:"Backend sem KV/SESSION_SECRET configurado."},503);
  const b=await request.json().catch(()=>({}));
  if(b.acao==="cidades_buscar"){ const r=await cidadesAutocomplete(env,b);
    return json(r,r.ok?200:400); }
  if(b.acao==="prospeccao_buscar"){ const r=await prospeccaoBuscar(env,sessao,b);
    await log(env,sessao.id,"prospeccao_buscar",ipDe(request),r.ok?(r.empresas?.length||0)+" empresas":(r.erro||"falha"));
    return json(r,r.ok?200:400); }
  if(b.acao==="prospeccao_comentaristas"){ const r=await prospeccaoComentaristas(env,sessao,b);
    await log(env,sessao.id,"prospeccao_comentaristas",ipDe(request),r.ok?(r.comentaristas?.length||0)+" comentaristas":(r.erro||"falha"));
    return json(r,r.ok?200:400); }
  const sv=limparTexto(b.servico,30);
  if(!SERVICOS.includes(sv)) return json({ok:false,erro:"Serviço inválido."},400);
  if(sessao.papel!=="adm") return json({ok:false,erro:"Só o ADM configura as APIs globais."},403);
  if(b.acao==="desconectar"){ await env.PROSPECTAAI_KV.delete(chaveGlobal(sv));
    await env.PROSPECTAAI_KV.delete(chaveLegadaAdm(sv));
    await log(env,sessao.id,"conexao_global_"+sv+"_desconectar",ipDe(request),"ok");
    return json({ok:true,status:statusDe(sv,null,sessao.papel)}); }
  const anterior=await lerCfg(env,sessao,sv);
  const cfg={conta:limparTexto(b.conta,120)||anterior?.conta||"",token:String(b.token||"").trim()||anterior?.token||""};
  if(!cfg.token) return json({ok:false,erro:"Informe a chave/token."},400);
  const teste=await testarServico(sv,cfg);
  cfg.testado_ok=teste.ok; cfg.testado_em=new Date().toISOString(); cfg.erro=teste.erro||null;
  if(teste.conta) cfg.conta=teste.conta; if(teste.conta_nome) cfg.conta_nome=teste.conta_nome;
  if(teste.meta_validade) cfg.meta_validade=teste.meta_validade;
  await salvarCfg(env,sessao,sv,cfg);
  await log(env,sessao.id,"conexao_global_"+sv,ipDe(request),teste.ok?"ok":"falha");
  return json({ok:teste.ok,status:statusDe(sv,cfg,sessao.papel),erro:teste.erro||null},teste.ok?200:400);
}
