// ProspectaAI — busca gratuita OpenStreetMap (Overpass/Nominatim, sem chave/cartão),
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
  conectado:!!(cfg&&cfg.testado_ok),configurado:!!cfg,
  conta:papel==="adm"?(cfg?.conta||""):"",conta_nome:papel==="adm"?(cfg?.conta_nome||""):"",
  testado_em:cfg?.testado_em||null,erro:papel==="adm"?(cfg?.erro||null):null});
const META_GRAPH="https://graph.facebook.com/v21.0";
async function metaFetch(token,caminho,opcoes={}){ try{const r=await fetch(META_GRAPH+caminho,{...opcoes,headers:{authorization:`Bearer ${token}`,"content-type":"application/json",...(opcoes.headers||{})}}); const d=await r.json().catch(()=>({})); if(!r.ok||d.error) return {ok:false,status:r.status,erro:d.error?.error_user_msg||d.error?.message||`Meta respondeu ${r.status}.`}; return {ok:true,d};}catch{return {ok:false,erro:"Falha de rede ao falar com a Meta."};} }
// ===== Prospecção Inteligente: OpenStreetMap grátis + Google fallback + Meta =====
// OSM: Nominatim localiza a cidade (cache KV) e Overpass busca empresas por
// nicho/cidade, sem chave nem cartão. Google só entra se pedido e o OSM falhar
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
async function contatoDoSite(site) {
  const u = urlSeguraPublica(site);
  if (!u) return { email: "", instagram: "", facebook: "" };
  if (/(instagram|facebook)\.com$/.test(u.hostname)) return { email: "", instagram: "", facebook: "" };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3500);
  try {
    const r = await fetch(u.toString(), { redirect: "follow", signal: ctrl.signal,
      headers: { "user-agent": "ProspectaAI/1.0 (contato publico da empresa)", accept: "text/html" } });
    if (!r.ok || !String(r.headers.get("content-type") || "").includes("text/html"))
      return { email: "", instagram: "", facebook: "" };
    return extrairContatoPublico(await r.text());
  } catch { return { email: "", instagram: "", facebook: "" }; }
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
  for (let i = 0; i < completar.length; i += 6) {
    await Promise.all(completar.slice(i, i + 6).map(async (e) => {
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
  return `[out:json][timeout:25];(${seletores.join("")});out center tags ${limiteQl};`;
}
async function osmOverpass(ql) {
  const endpoints = ["https://overpass-api.de/api/interpreter",
                     "https://overpass.kumi.systems/api/interpreter"];
  let ultimoErro = "OpenStreetMap não respondeu agora. Tente de novo em instantes.";
  for (const ep of endpoints) {
    try {
      const r = await fetchComTimeout(ep, { method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded",
          "user-agent": "ProspectaAI/1.0 (busca de empresas)" },
        body: "data=" + encodeURIComponent(ql) }, 20000);
      if (!r.ok) { ultimoErro = "OpenStreetMap respondeu " + r.status + ". Tente de novo em instantes."; continue; }
      const d = await r.json().catch(() => null);
      if (d && Array.isArray(d.elements)) return { ok: true, elements: d.elements };
      ultimoErro = "OpenStreetMap retornou resposta inválida.";
    } catch { ultimoErro = "Falha de rede ao falar com o OpenStreetMap."; }
  }
  return { ok: false, erro: ultimoErro };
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
  const etapas = [{ escopo: null, raio: 0 },
    { escopo: `(around:30000,${geo.lat},${geo.lon})`, raio: 30 },
    { escopo: `(around:60000,${geo.lat},${geo.lon})`, raio: 60 }];
  // Quantidade pequena: 3 na cidade já basta (não amplia à toa). Quantidade
  // grande (até 100): continua ampliando até tentar alcançar o pedido.
  const metaEtapas = v.limite > 20 ? v.limite : Math.min(v.limite, 3);
  for (const etapa of etapas) {
    if (empresas.length >= metaEtapas) break;
    const r = await osmOverpass(osmConsulta(v, geo, etapa.escopo));
    if (!r.ok) { ultimoErro = r.erro; continue; }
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
    if (etapa.raio && empresas.length > antesEtapa) raioUsado = etapa.raio;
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
  for (let i = 0; i < completar.length; i += 6) {
    await Promise.all(completar.slice(i, i + 6).map(async (e) => {
      if (!e.site || (e.email && e.instagram)) return;
      const c = await contatoDoSite(e.site);
      e.email = e.email || c.email; e.instagram = e.instagram || c.instagram;
      e.facebook = e.facebook || c.facebook;
    }));
  }
  for (const e of selecionadas) Object.assign(e, scoreProspeccao(e));
  return { ok: true, empresas: selecionadas, avisos, raio_km: raioUsado };
}

const normalizarBusca = (v) => String(v || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
function metaEmpresaBase(v) {
  return { nicho: v.nicho, cidade: v.cidade, estado: v.estado, endereco: "", telefone: "",
    email: "", site: "", rating: null, avaliacoes: null, maps_url: "", status: "",
    aberto_agora: null, instagram: "", facebook: "", seguidores: null, foto: "", bio: "" };
}
async function prospeccaoMeta(env, sessao, v) {
  const cfg = await lerCfg(env, sessao, "meta_api");
  if (!cfg?.token) return { ok: false, empresas: [], avisos: [],
    erro: sessao.papel==="adm" ? "Meta não conectado. Cole o token global oficial da Meta em Conexões — permissões instagram_basic, instagram_manage_insights e pages_read_engagement." : "Meta ainda não foi configurado pelo ADM." };
  const avisos = [];
  const empresas = [];
  const querIg = v.fontes.includes("instagram"), querFb = v.fontes.includes("facebook");
  const fields = "id,name,username,link,category,about,phone,emails,website,fan_count,followers_count," +
    "location{city,state,country,street,zip}," +
    "instagram_business_account{id,username,name,biography,website,followers_count,media_count,profile_picture_url}";
  const contas = await metaFetch(cfg.token, "/me/accounts?fields=" + encodeURIComponent(fields) + "&limit=100");
  let igConectadoId = /^\d+$/.test(String(cfg.conta || "")) ? String(cfg.conta) : "";
  // Casamento nas contas conectadas: nome/@/categoria/bio com o nicho ou
  // sinônimo (drywall = gesso/divisória/forro). Cidade sozinha NÃO basta
  // (senão qualquer página da cidade entra) e @ exato casa com o @ da conta.
  const termos = termosDoNicho(v.nicho);
  let contasVerificadas = 0;
  if (contas.ok) {
    for (const pg of contas.d.data || []) {
      contasVerificadas++;
      const ig = pg.instagram_business_account || null;
      if (ig?.id && !igConectadoId) igConectadoId = ig.id;
      const texto = normalizarBusca([pg.name, pg.username, pg.category, pg.about,
        ig?.name, ig?.username, ig?.biography].join(" "));
      const bateNicho = termos.some((t) => texto.includes(t));
      const bateHandle = !!v.handle &&
        ((ig?.username || "").toLowerCase() === v.handle ||
         (pg.username || "").toLowerCase() === v.handle);
      if (!bateNicho && !bateHandle) continue;
      if (querFb) {
        const e = { ...metaEmpresaBase(v), id: "facebook:" + pg.id, fonte: "Facebook conectado",
          nome: pg.name || "Página", categoria: pg.category || "", bio: pg.about || "",
          endereco: [pg.location?.street, pg.location?.city, pg.location?.state].filter(Boolean).join(", "),
          cidade: pg.location?.city || v.cidade, estado: pg.location?.state || v.estado,
          telefone: pg.phone || "", email: (pg.emails || [])[0] || "", site: pg.website || "",
          facebook: pg.username || pg.id, facebook_id: pg.id, facebook_url: pg.link || ("https://www.facebook.com/" + (pg.username || pg.id)),
          seguidores: pg.followers_count ?? pg.fan_count ?? null,
          seguidores_facebook: pg.followers_count ?? pg.fan_count ?? null,
          seguidores_instagram: ig?.followers_count ?? null,
          instagram: ig?.username || "", instagram_id: ig?.id || "" };
        Object.assign(e, scoreProspeccao(e)); empresas.push(e);
      }
      if (querIg && ig?.username) {
        const e = { ...metaEmpresaBase(v), id: "instagram:" + ig.id, fonte: "Instagram conectado",
          nome: ig.name || pg.name || ("@" + ig.username), bio: ig.biography || "",
          site: ig.website || pg.website || "", telefone: pg.phone || "",
          email: (pg.emails || [])[0] || "", instagram: ig.username,
          instagram_url: "https://www.instagram.com/" + ig.username + "/",
          facebook: pg.username || pg.id, facebook_id: pg.id, seguidores: ig.followers_count ?? null,
          seguidores_instagram: ig.followers_count ?? null,
          seguidores_facebook: pg.followers_count ?? pg.fan_count ?? null, instagram_id: ig.id,
          publicacoes: ig.media_count ?? null, foto: ig.profile_picture_url || "" };
        Object.assign(e, scoreProspeccao(e)); empresas.push(e);
      }
    }
    if (!empresas.length && !v.handle)
      avisos.push("Instagram/Facebook: verifiquei " + contasVerificadas + " conta(s) conectada(s) ao ADM e nenhuma bateu com \"" +
        v.nicho + "\" (nem sinônimos) em nome/@/categoria. A API oficial da Meta NÃO faz busca aberta por nicho+cidade — " +
        "as empresas existem na rede, mas só aparecem aqui se a conta estiver conectada ou se você informar o @ exato (perfil profissional).");
  } else {
    avisos.push("Contas Meta conectadas não lidas: " + contas.erro);
  }
  if (querIg && v.handle) {
    if (!igConectadoId) {
      avisos.push("Para consultar @" + v.handle + " falta um Instagram profissional conectado à Página (Business Discovery usa a sua conta como ponte).");
    } else {
      const f = "business_discovery.username(" + v.handle + "){id,username,biography,website,followers_count,media_count}";
      const r = await metaFetch(cfg.token, "/" + igConectadoId + "?fields=" + encodeURIComponent(f));
      const bd = r.d?.business_discovery;
      if (r.ok && bd?.username) {
        const e = { ...metaEmpresaBase(v), id: "instagram:" + (bd.id || bd.username),
          fonte: "Instagram Business Discovery", nome: "@" + bd.username, bio: bd.biography || "",
          site: bd.website || "", instagram: bd.username,
          instagram_url: "https://www.instagram.com/" + bd.username + "/",
          seguidores: bd.followers_count ?? null, seguidores_instagram: bd.followers_count ?? null,
          instagram_id: bd.id || "", publicacoes: bd.media_count ?? null };
        Object.assign(e, scoreProspeccao(e)); empresas.unshift(e);
      } else {
        avisos.push("Instagram @" + v.handle + " não retornou pela API oficial: " +
          (r.erro || "perfil precisa ser profissional (Business/Criador) e não ter restrição de idade."));
      }
    }
  }
  if (querFb && !v.handle) {
    // Pages Search só existe com Page Public Content Access aprovado no App Review.
    const q = encodeURIComponent(v.nicho + " " + v.cidade + (v.estado ? " " + v.estado : ""));
    const pf = "id,name,username,link,category,about,phone,emails,website,fan_count,followers_count,location{city,state,street}";
    const r = await metaFetch(cfg.token, "/pages/search?q=" + q + "&fields=" + encodeURIComponent(pf) + "&limit=" + v.limite);
    if (r.ok) {
      for (const pg of r.d.data || []) {
        if (empresas.some((e) => e.id === "facebook:" + pg.id)) continue;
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
    } else if (!empresas.length) {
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
async function prospeccaoBuscar(env, sessao, b) {
  const nicho = limparTexto(b.nicho, 100), cidade = limparTexto(b.cidade, 100);
  const estado = limparTexto(b.estado, 2).toUpperCase();
  if (nicho.length < 2) return { ok: false, erro: "Informe o nicho (ex.: estética automotiva)." };
  if (cidade.length < 2) return { ok: false, erro: "Informe a cidade." };
  if (estado && !UFS_BR.includes(estado)) return { ok: false, erro: "Estado inválido: use a sigla (MG, SP, RJ...)." };
  let fontes = Array.isArray(b.fontes) ? b.fontes.map((f) => limparTexto(f, 20).toLowerCase()) : ["osm"];
  fontes = [...new Set(fontes.filter((f) => ["osm","google","instagram","facebook"].includes(f)))];
  if (!fontes.length) return { ok: false, erro: "Escolha ao menos uma fonte: OpenStreetMap (grátis), Google, Instagram ou Facebook." };
  const handle = limparTexto(b.handle, 40).replace(/^@/, "").toLowerCase();
  if (handle && !/^[a-z0-9._]{2,30}$/.test(handle))
    return { ok: false, erro: "@ do Instagram inválido: use só letras, números, ponto e underline." };
  const limite = Math.min(100, Math.max(5, parseInt(b.limite) || 20));
  const hora = new Date().toISOString().slice(0, 13);
  const rlKey = "prospeccao_rl:" + sessao.papel + ":" + sessao.id + ":" + hora;
  try {
    const usos = parseInt((await env.PROSPECTAAI_KV.get(rlKey)) || "0", 10);
    if (usos >= 60) return { ok: false, erro: "Limite de buscas desta hora atingido (proteção de cota/custo). Tente na próxima hora." };
    await env.PROSPECTAAI_KV.put(rlKey, String(usos + 1), { expirationTtl: 3700 });
  } catch {}
  const v = { nicho, cidade, estado, fontes, handle, limite };
  const querOsm = fontes.includes("osm"), querGoogle = fontes.includes("google");
  // OSM primeiro (grátis, sem cartão); Google só como fallback se o OSM
  // falhar ou voltar vazio — ou direto, se só o Google foi escolhido.
  const [osm, meta] = await Promise.all([
    querOsm ? prospeccaoOsm(env, sessao, v) : Promise.resolve(null),
    (fontes.includes("instagram") || fontes.includes("facebook"))
      ? prospeccaoMeta(env, sessao, v) : Promise.resolve(null) ]);
  let google = null, googleFallback = false;
  if (querGoogle && (!querOsm || !osm?.ok || !(osm.empresas || []).length)) {
    googleFallback = querOsm;
    google = await prospeccaoGoogle(env, sessao, v);
  }
  const todas = [...(osm?.empresas || []), ...(google?.empresas || []), ...(meta?.empresas || [])];
  const empresas = [];
  const hostDe = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
  for (const e of todas) {
    const existente = empresas.find((x) =>
      (e.instagram && x.instagram && e.instagram === x.instagram) ||
      (e.site && x.site && hostDe(e.site) && hostDe(e.site) === hostDe(x.site)) ||
      (normalizarBusca(e.nome).replace(/^@/, "") === normalizarBusca(x.nome).replace(/^@/, "") &&
       e.nome.length > 3));
    if (!existente) { empresas.push(e); continue; }
    for (const [k, val] of Object.entries(e))
      if ((existente[k] === "" || existente[k] == null) && val !== "" && val != null) existente[k] = val;
    if (!existente.fonte.includes(e.fonte)) existente.fonte += " + " + e.fonte;
    existente.sinais = [...new Set([...(existente.sinais || []), ...(e.sinais || [])])];
    existente.score = Math.max(existente.score || 0, e.score || 0);
  }
  const contatoFinal = (e) => (e.telefone ? 2 : 0) + (e.site ? 1 : 0) + (e.email ? 1 : 0);
  empresas.sort((a, b2) => contatoFinal(b2) - contatoFinal(a) || (b2.score || 0) - (a.score || 0));
  const erros = { osm: osm && !osm.ok ? osm.erro : null,
                  google: google && !google.ok ? google.erro : null,
                  meta: meta && !meta.ok ? meta.erro : null };
  const avisos = [...(osm?.avisos || []), ...(meta?.avisos || [])];
  if (querOsm)
    avisos.push("Dados © colaboradores do OpenStreetMap (ODbL), gratuitos e sem cartão: cobertura varia por cidade e telefone/site só aparecem quando cadastrados no mapa. Confira antes de abordar.");
  if (googleFallback && google?.ok)
    avisos.push("OpenStreetMap não retornou empresas aqui, então o Google Places entrou como fallback.");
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
    if (querOsm) avisos.push("Nenhuma empresa de \"" + nicho + "\" em " + cidade + (estado ? "/" + estado : "") +
      " foi localizada nas fontes escolhidas" + (querOsm ? " (OpenStreetMap já ampliado para raio de até 60 km e por sinônimos do nicho)" : "") +
      ". Isso não quer dizer que não exista: o cadastro no mapa pode estar incompleto e a Meta não libera busca aberta. Próximos passos: " +
      sugestoes.join("; ") + "." +
      (querGoogle ? "" : " O Google Places é opcional e exige faturamento/cartão no Google."));
  }
  // Quantidade pedida (até 100) é o teto do retorno somando as fontes.
  const empresasFinais = empresas.slice(0, limite);
  return { ok: empresasFinais.length > 0 || !!(osm?.ok || google?.ok || meta?.ok),
    empresas: empresasFinais, erros, avisos,
    sugestoes, consulta: { nicho, cidade, estado, fontes, handle, limite } };
}


// Seguidores (só quantidade) + comentaristas públicos via Meta oficial.
// Sem lista de seguidores e sem scraping: nomes de comentaristas só quando a
// API oficial entrega — Instagram/Página conectados (instagram_manage_comments
// / pages_read_user_content + token da Página) ou Page Public Content Access
// aprovado. Business Discovery de outra conta entrega seguidores e contagem
// de comentários por publicação, nunca quem comentou.
async function prospeccaoComentaristas(env, sessao, b) {
  const handle = limparTexto(b.instagram, 40).replace(/^@/, "").toLowerCase();
  const igIdPedido = /^\d+$/.test(String(b.instagram_id || "")) ? String(b.instagram_id) : "";
  const fbUser = limparTexto(b.facebook, 80).replace(/^@/, "");
  const fbIdPedido = /^\d+$/.test(String(b.facebook_id || "")) ? String(b.facebook_id)
    : (/^\d+$/.test(fbUser) ? fbUser : "");
  if (handle && !/^[a-z0-9._]{2,30}$/.test(handle))
    return { ok: false, erro: "@ do Instagram inválido." };
  if (!handle && !igIdPedido && !fbUser && !fbIdPedido)
    return { ok: false, erro: "Essa empresa não tem Instagram/Facebook localizado para consultar." };
  const cfg = await lerCfg(env, sessao, "meta_api");
  if (!cfg?.token) return { ok: false,
    erro: sessao.papel==="adm" ? "Meta não conectado. Cole o token global oficial no card Meta de Conexões (instagram_basic, instagram_manage_comments, pages_read_engagement, pages_read_user_content)." : "Meta ainda não foi configurado pelo ADM." };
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
  // Contas conectadas (Página + Instagram profissional) e token da Página.
  const fields = "id,name,username,access_token,fan_count,followers_count," +
    "instagram_business_account{id,username,name,followers_count,media_count}";
  const contas = await metaFetch(cfg.token, "/me/accounts?fields=" + encodeURIComponent(fields) + "&limit=50");
  let pagina = null, igConectado = null, igPonteId = /^\d+$/.test(String(cfg.conta || "")) ? String(cfg.conta) : "";
  if (contas.ok) {
    for (const pg of contas.d.data || []) {
      const ig = pg.instagram_business_account || null;
      if (ig?.id && !igPonteId) igPonteId = ig.id;
      if ((fbIdPedido && pg.id === fbIdPedido) ||
          (fbUser && pg.username && pg.username.toLowerCase() === fbUser.toLowerCase())) pagina = pg;
      if (ig && ((igIdPedido && ig.id === igIdPedido) ||
          (handle && ig.username && ig.username.toLowerCase() === handle))) {
        igConectado = ig; if (!pagina) pagina = pg;
      }
    }
  } else {
    avisos.push("Contas Meta conectadas não lidas: " + contas.erro);
  }
  if (pagina) seguidores.facebook = pagina.followers_count ?? pagina.fan_count ?? null;
  if (igConectado) seguidores.instagram = igConectado.followers_count ?? null;

  // Instagram conectado: publicações + quem comentou (username público).
  if (igConectado?.id) {
    const mf = "id,caption,permalink,timestamp,comments_count,like_count";
    const medias = await metaFetch(cfg.token,
      "/" + igConectado.id + "/media?fields=" + encodeURIComponent(mf) + "&limit=10");
    if (medias.ok) {
      const lista = (medias.d.data || []).slice(0, 10);
      for (const m of lista) publicacoes.push({ rede: "Instagram", id: m.id,
        url: m.permalink || "", data: m.timestamp || "",
        comentarios_total: m.comments_count ?? null, curtidas: m.like_count ?? null });
      for (const m of lista.filter((x) => (x.comments_count || 0) > 0).slice(0, 5)) {
        const cf = "id,text,timestamp,username,like_count";
        const cs = await metaFetch(cfg.token,
          "/" + m.id + "/comments?fields=" + encodeURIComponent(cf) + "&limit=50");
        if (!cs.ok) { avisos.push("Comentários do Instagram não lidos: " + cs.erro +
          " Confira a permissão instagram_manage_comments no token."); break; }
        for (const c of cs.d.data || []) {
          const u = String(c.username || "").toLowerCase();
          if (!u || u === handle) continue;
          addComentarista({ nome: "@" + u, usuario: u, rede: "Instagram",
            perfil_url: "https://www.instagram.com/" + u + "/",
            ultimo_comentario: limparTexto(c.text, 220), ultima_data: c.timestamp || "",
            publicacao_url: m.permalink || "" });
        }
      }
    } else {
      avisos.push("Publicações do Instagram conectado não lidas: " + medias.erro);
    }
  } else if (handle && igPonteId) {
    // Outra conta: Business Discovery = seguidores + contagem, sem comentaristas.
    const f = "business_discovery.username(" + handle + "){id,username,followers_count,media_count," +
      "media.limit(10){id,permalink,timestamp,comments_count,like_count}}";
    const r = await metaFetch(cfg.token, "/" + igPonteId + "?fields=" + encodeURIComponent(f));
    const bd = r.d?.business_discovery;
    if (r.ok && bd?.username) {
      seguidores.instagram = bd.followers_count ?? null;
      for (const m of bd.media?.data || []) publicacoes.push({ rede: "Instagram", id: m.id,
        url: m.permalink || "", data: m.timestamp || "",
        comentarios_total: m.comments_count ?? null, curtidas: m.like_count ?? null });
      avisos.push("Instagram de outra empresa: a Meta entrega a quantidade de seguidores e de comentários por publicação, mas não os nomes de quem comentou (Business Discovery não libera comentaristas). Nomes só aparecem em conta conectada com instagram_manage_comments — ou quando a pessoa entrar pela captura opt-in.");
    } else {
      avisos.push("Instagram @" + handle + " não retornou pela API oficial: " +
        (r.erro || "perfil precisa ser profissional (Business/Criador)."));
    }
  } else if (handle) {
    avisos.push("Para consultar @" + handle + " falta um Instagram profissional conectado à Página (Business Discovery usa a sua conta como ponte).");
  }

  // Facebook: Página conectada (token da Página) ou Page Public Content Access.
  const fbAlvo = pagina?.id || fbIdPedido;
  if (fbAlvo) {
    const tokenPagina = pagina?.access_token || cfg.token;
    const pf = "id,message,permalink_url,created_time";
    const posts = await metaFetch(tokenPagina,
      "/" + fbAlvo + "/posts?fields=" + encodeURIComponent(pf) + "&limit=10");
    if (posts.ok) {
      const lista = (posts.d.data || []).slice(0, 10);
      let semNome = 0, lidos = 0;
      for (const post of lista) {
        const cs = await metaFetch(tokenPagina, "/" + post.id +
          "/comments?filter=stream&summary=1&fields=" +
          encodeURIComponent("id,message,created_time,from{id,name}") + "&limit=50");
        const total = cs.ok ? (cs.d.summary?.total_count ?? (cs.d.data || []).length) : null;
        publicacoes.push({ rede: "Facebook", id: post.id, url: post.permalink_url || "",
          data: post.created_time || "", comentarios_total: total, curtidas: null });
        if (!cs.ok) {
          avisos.push("Comentários do Facebook não lidos: " + cs.erro +
            " Confira pages_read_user_content e use o token da Página (conta conectada).");
          break;
        }
        lidos++;
        for (const c of cs.d.data || []) {
          const nome = limparTexto(c.from?.name, 80), fid = String(c.from?.id || "");
          if (!nome) { semNome++; continue; }
          if (fid && fid === String(fbAlvo)) continue;
          addComentarista({ nome, usuario: fid, rede: "Facebook",
            perfil_url: fid ? "https://www.facebook.com/" + fid : "",
            ultimo_comentario: limparTexto(c.message, 220),
            ultima_data: c.created_time || "", publicacao_url: post.permalink_url || "" });
        }
      }
      if (semNome > 0)
        avisos.push(semNome + " comentário(s) do Facebook vieram sem nome: a Meta só entrega o nome de quem comentou com pages_read_user_content na Página conectada (ou Page Public Content Access aprovado, ainda assim sem garantia de nome).");
      if (!pagina && lidos && !mapa.size)
        avisos.push("Página de outra empresa: sem Page Public Content Access aprovado no App Review, a Meta não entrega os comentaristas dela.");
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
    avisos.push("Facebook @" + fbUser + ": sem o ID numérico da Página a API oficial não consulta seguidores/comentários. Informe o @ exato do Instagram ou conecte a Página.");
  }

  const comentaristas = [...mapa.values()]
    .sort((a, b2) => (b2.comentarios - a.comentarios) ||
      String(b2.ultima_data || "").localeCompare(String(a.ultima_data || "")))
    .slice(0, 100);
  return { ok: true, seguidores, publicacoes, comentaristas, avisos,
    empresa: { nome: limparTexto(b.nome, 120), instagram: handle, facebook: fbUser } };
}

async function testarServico(sv,cfg){
  const t=cfg.token||"";
  if(sv==="google_places"){ if(!t) return {ok:false,erro:"Informe a chave da Places API (New)."};
    const r=await placesSearch(t,"empresa em São Paulo SP",1);
    return r.ok?{ok:true,conta:"Places API (New)",conta_nome:"Google Places"}:r; }
  if(sv==="meta_api"){ if(!t) return {ok:false,erro:"Informe o token oficial da Meta."};
    const r=await metaFetch(t,"/me?fields=id,name");
    return r.ok&&r.d.id?{ok:true,conta:cfg.conta||r.d.id,conta_nome:r.d.name||""}:{ok:false,erro:r.erro||"Token Meta recusado."}; }
  return {ok:false,erro:"Serviço inválido."};
}
export async function onRequestGet({request,env}){
  const sessao=await lerSessao(env,request);
  if(!sessao) return json({ok:false,erro:"Sessão expirada. Entre novamente."},401);
  const semAcesso=await exigirAcesso(env,sessao); if(semAcesso) return semAcesso;
  const out=[{servico:"openstreetmap",global:true,pode_configurar:false,conectado:true,
    configurado:true,conta:"",conta_nome:"OpenStreetMap (grátis, sem chave)",testado_em:null,erro:null}];
  for(const sv of SERVICOS) out.push(statusDe(sv,await lerCfg(env,sessao,sv),sessao.papel));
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
  await salvarCfg(env,sessao,sv,cfg);
  await log(env,sessao.id,"conexao_global_"+sv,ipDe(request),teste.ok?"ok":"falha");
  return json({ok:teste.ok,status:statusDe(sv,cfg,sessao.papel),erro:teste.erro||null},teste.ok?200:400);
}
