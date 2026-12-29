// ProspectaAI API — utilitários compartilhados (Cloudflare Pages Functions)
// Segurança: senha só hash PBKDF2, sessão token HMAC, erro genérico, sem segredo no código.
export const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
export const erroGenerico = () => json({ ok: false, erro: "Não foi possível concluir. Confira os dados e tente novamente." }, 400);
export const uid = () => crypto.randomUUID();
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const unhex = (h) => new Uint8Array(h.match(/../g).map(x => parseInt(x, 16)));

export async function hashSenha(senha, saltHex) {
  const salt = saltHex ? unhex(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", enc.encode(senha), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, key, 256);
  return hex(salt) + ":" + hex(bits);
}
export async function conferirSenha(senha, salvo) {
  if (!salvo || !salvo.includes(":")) return false;
  const calc = await hashSenha(senha, salvo.split(":")[0]);
  let diff = calc.length ^ salvo.length;
  for (let i = 0; i < Math.min(calc.length, salvo.length); i++) diff |= calc.charCodeAt(i) ^ salvo.charCodeAt(i);
  return diff === 0;
}
async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
export async function criarSessao(env, usuario) {
  const exp = Date.now() + 1000 * 60 * 60 * 12; // 12h
  const corpo = btoa(JSON.stringify({ id: usuario.id, papel: usuario.papel, exp })).replace(/=/g, "");
  return corpo + "." + (await hmac(env.SESSION_SECRET, corpo));
}
export async function lerSessao(env, request) {
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token.includes(".") || !env.SESSION_SECRET) return null;
  const [corpo, assinatura] = token.split(".");
  if ((await hmac(env.SESSION_SECRET, corpo)) !== assinatura) return null;
  try { const d = JSON.parse(atob(corpo)); return d.exp > Date.now() ? d : null; } catch { return null; }
}
// Rate-limit simples via KV: 8 tentativas erradas/IP/15min
export async function rateLimit(env, ip) {
  if (!env.PROSPECTAAI_KV) return false;
  const atual = parseInt((await env.PROSPECTAAI_KV.get("rl:" + ip)) || "0", 10);
  return atual >= 8;
}
export async function registrarFalha(env, ip) {
  if (!env.PROSPECTAAI_KV) return;
  const atual = parseInt((await env.PROSPECTAAI_KV.get("rl:" + ip)) || "0", 10);
  await env.PROSPECTAAI_KV.put("rl:" + ip, String(atual + 1), { expirationTtl: 900 });
}
export async function limparFalhas(env, ip) { if (env.PROSPECTAAI_KV) await env.PROSPECTAAI_KV.delete("rl:" + ip); }
export const ipDe = (request) => request.headers.get("cf-connecting-ip") || "desconhecido";
export async function log(env, usuarioId, acao, ip, detalhe = "") {
  try { await env.DB.prepare("INSERT INTO logs (id,usuario_id,acao,ip,detalhe) VALUES (?,?,?,?,?)").bind(uid(), usuarioId, acao, ip, detalhe).run(); } catch {}
}
export const limparTexto = (v, max = 300) => String(v ?? "").replace(/<[^>]*>/g, "").trim().slice(0, max);

// ===== 2FA TOTP (RFC 6238) + segredo cifrado no KV =====
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32Encode(bytes) {
  let bits = 0, val = 0, out = "";
  for (const b of bytes) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s) {
  let bits = 0, val = 0; const out = [];
  for (const c of String(s).toUpperCase().replace(/[^A-Z2-7]/g, "")) { val = (val << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return new Uint8Array(out);
}
export async function totpCodigo(secretBase32, quandoMs = Date.now()) {
  const contador = Math.floor(quandoMs / 30000);
  const msg = new Uint8Array(8); let n = contador;
  for (let i = 7; i >= 0; i--) { msg[i] = n & 255; n = Math.floor(n / 256); }
  const key = await crypto.subtle.importKey("raw", base32Decode(secretBase32), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const off = sig[sig.length - 1] & 15;
  const bin = ((sig[off] & 127) << 24) | (sig[off + 1] << 16) | (sig[off + 2] << 8) | sig[off + 3];
  return String(bin % 1000000).padStart(6, "0");
}
export async function conferirTotp(secretBase32, codigo) {
  const c = String(codigo || "").replace(/\D/g, "");
  if (!secretBase32 || c.length !== 6) return false;
  for (const delta of [-30000, 0, 30000]) {
    const esperado = await totpCodigo(secretBase32, Date.now() + delta);
    let diff = 0; for (let i = 0; i < 6; i++) diff |= esperado.charCodeAt(i) ^ c.charCodeAt(i);
    if (diff === 0) return true;
  }
  return false;
}
async function chaveCifra(env) {
  const bits = await crypto.subtle.digest("SHA-256", enc.encode((env.SESSION_SECRET || "") + ":prospectaai-totp-v1"));
  return crypto.subtle.importKey("raw", bits, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}
export async function cifrarSegredo(env, texto) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await chaveCifra(env), enc.encode(texto));
  return hex(iv) + ":" + hex(ct);
}
export async function decifrarSegredo(env, salvo) {
  try {
    const [ivHex, ctHex] = String(salvo || "").split(":");
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unhex(ivHex) }, await chaveCifra(env), unhex(ctHex));
    return new TextDecoder().decode(pt);
  } catch { return null; }
}
export async function admTotpGet(env) {
  if (!env.PROSPECTAAI_KV) return null;
  try { return JSON.parse((await env.PROSPECTAAI_KV.get("adm:totp")) || "null"); } catch { return null; }
}
export async function admTotpSet(env, cfg) {
  if (!env.PROSPECTAAI_KV) return false;
  if (cfg) await env.PROSPECTAAI_KV.put("adm:totp", JSON.stringify(cfg));
  else await env.PROSPECTAAI_KV.delete("adm:totp");
  return true;
}
export async function criarDesafioAdm(env) {
  const corpo = btoa(JSON.stringify({ papel: "adm-2fa", exp: Date.now() + 5 * 60 * 1000, n: uid() })).replace(/=/g, "");
  return corpo + "." + (await hmac(env.SESSION_SECRET || "", "desafio:" + corpo));
}
export async function lerDesafioAdm(env, token) {
  const [corpo, assinatura] = String(token || "").split(".");
  if (!corpo || !assinatura || !env.SESSION_SECRET) return false;
  if ((await hmac(env.SESSION_SECRET, "desafio:" + corpo)) !== assinatura) return false;
  try { const d = JSON.parse(atob(corpo)); return d.papel === "adm-2fa" && d.exp > Date.now(); } catch { return false; }
}
export async function rateStatus(env, ip) {
  if (!env.PROSPECTAAI_KV) return { falhas: 0, bloqueado: false, limite: 8, janelaMin: 15 };
  const falhas = parseInt((await env.PROSPECTAAI_KV.get("rl:" + ip)) || "0", 10);
  return { falhas, bloqueado: falhas >= 8, limite: 8, janelaMin: 15 };
}

// ===== E-mail SMTP (config do ADM cifrada no KV; envio via TCP do Workers) =====
export async function smtpGet(env) {
  if (!env.PROSPECTAAI_KV) return null;
  try { return JSON.parse((await env.PROSPECTAAI_KV.get("smtp:config")) || "null"); } catch { return null; }
}
export async function smtpSet(env, cfg) {
  if (!env.PROSPECTAAI_KV) return false;
  if (cfg) await env.PROSPECTAAI_KV.put("smtp:config", JSON.stringify(cfg));
  else await env.PROSPECTAAI_KV.delete("smtp:config");
  return true;
}
const b64 = (s) => { const bytes = new TextEncoder().encode(s); let bin = ""; for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192)); return btoa(bin); };
const b64linhas = (s) => b64(s).replace(/.{76}/g, "$&\r\n");
export async function enviarEmail(env, { para, assunto, texto, html }) {
  const cfg = await smtpGet(env);
  if (!cfg?.host || !cfg?.remetenteEmail) throw new Error("SMTP não configurado no ADM.");
  const senha = cfg.senhaEnc ? await decifrarSegredo(env, cfg.senhaEnc) : "";
  if (cfg.usuario && !senha) throw new Error("Senha SMTP não configurada.");
  const conectar = env.__smtpConnect || (await import("cloudflare:sockets")).connect;
  let socket = conectar({ hostname: cfg.host, port: Number(cfg.porta) || 587 },
    { secureTransport: cfg.seguranca === "tls" ? "on" : "starttls", allowHalfOpen: false });
  let leitor, escritor, resto = "";
  const preparar = () => { leitor = socket.readable.getReader(); escritor = socket.writable.getWriter(); resto = ""; };
  preparar();
  const dec = new TextDecoder();
  async function lerResposta() {
    for (;;) {
      const linhas = resto.split("\r\n");
      for (let i = 0; i < linhas.length - 1; i++) {
        if (/^\d{3} /.test(linhas[i])) { const r = linhas.slice(0, i + 1).join("\n"); resto = linhas.slice(i + 1).join("\r\n"); return r; }
      }
      const { value, done } = await leitor.read();
      if (done) throw new Error("Servidor SMTP encerrou a conexão.");
      resto += dec.decode(value, { stream: true });
    }
  }
  async function cmd(linha, esperado) {
    if (linha != null) await escritor.write(new TextEncoder().encode(linha + "\r\n"));
    const r = await lerResposta();
    if (esperado && !esperado.includes(Number(r.slice(0, 3)))) throw new Error("SMTP: " + r.slice(0, 180));
    return r;
  }
  try {
    await cmd(null, [220]);
    await cmd("EHLO prospectaai", [250]);
    if (cfg.seguranca === "starttls") {
      await cmd("STARTTLS", [220]);
      try { escritor.releaseLock(); } catch {}
      try { leitor.releaseLock(); } catch {}
      socket = socket.startTls();
      preparar();
      await cmd("EHLO prospectaai", [250]);
    }
    if (cfg.usuario) {
      await cmd("AUTH LOGIN", [334]);
      await cmd(b64(cfg.usuario), [334]);
      await cmd(b64(senha), [235]);
    }
    await cmd("MAIL FROM:<" + cfg.remetenteEmail + ">", [250]);
    await cmd("RCPT TO:<" + para + ">", [250, 251]);
    await cmd("DATA", [354]);
    const fronteira = "prospectaai-" + uid();
    const nome = String(cfg.remetenteNome || "ProspectaAI").replace(/[\r\n<>"]/g, "");
    const msg = [
      "From: " + nome + " <" + cfg.remetenteEmail + ">",
      "To: <" + para + ">",
      "Subject: =?UTF-8?B?" + b64(assunto) + "?=",
      "MIME-Version: 1.0",
      'Content-Type: multipart/alternative; boundary="' + fronteira + '"',
      "", "--" + fronteira,
      'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64", "",
      b64linhas(texto),
      "--" + fronteira,
      'Content-Type: text/html; charset="UTF-8"', "Content-Transfer-Encoding: base64", "",
      b64linhas(html || texto),
      "--" + fronteira + "--", "."
    ].join("\r\n");
    await cmd(msg, [250]);
    try { await cmd("QUIT", [221]); } catch {}
    return true;
  } finally { try { await socket.close(); } catch {} }
}

// ===== Acesso do cliente: trial autorizado ou plano pago vigente =====
// ADM sempre entra. Cliente sem assinatura ativa (trial de 7 dias já
// autorizado no gateway ou plano pago) fica só na tela Minha assinatura.
export async function assinaturaVigente(env, sessao) {
  if (!sessao) return null;
  if (sessao.papel === "adm") return { adm: true, status: "ativa" };
  try {
    // Cliente bloqueado pelo ADM não entra nas funções pagas mesmo com
    // assinatura vigente (continua logando para Minha assinatura/Suporte).
    return await env.DB.prepare(
      `SELECT a.* FROM assinaturas a JOIN usuarios u ON u.id = a.usuario_id
       WHERE a.usuario_id=? AND a.status='ativa' AND a.fim>datetime('now')
         AND COALESCE(u.bloqueado,0)=0 ORDER BY a.fim DESC LIMIT 1`)
      .bind(sessao.id).first();
  } catch {
    // D1 ainda sem a migração de suporte/assinantes: mantém o comportamento anterior.
    try {
      return await env.DB.prepare(
        "SELECT * FROM assinaturas WHERE usuario_id=? AND status='ativa' AND fim>datetime('now') ORDER BY fim DESC LIMIT 1")
        .bind(sessao.id).first();
    } catch { return null; }
  }
}
export async function exigirAcesso(env, sessao) {
  if (await assinaturaVigente(env, sessao)) return null;
  return json({ ok: false, assinatura_necessaria: true,
    erro: "Ative os 7 dias grátis cadastrando um meio de pagamento automático (cartão ou Pix Automático) ou pague um plano via Pix para liberar o acesso." }, 402);
}
