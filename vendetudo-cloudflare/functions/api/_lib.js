// VendeTudo API — utilitários compartilhados (Cloudflare Pages Functions)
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
  if (!env.VENDETUDO_KV) return false;
  const atual = parseInt((await env.VENDETUDO_KV.get("rl:" + ip)) || "0", 10);
  return atual >= 8;
}
export async function registrarFalha(env, ip) {
  if (!env.VENDETUDO_KV) return;
  const atual = parseInt((await env.VENDETUDO_KV.get("rl:" + ip)) || "0", 10);
  await env.VENDETUDO_KV.put("rl:" + ip, String(atual + 1), { expirationTtl: 900 });
}
export async function limparFalhas(env, ip) { if (env.VENDETUDO_KV) await env.VENDETUDO_KV.delete("rl:" + ip); }
export const ipDe = (request) => request.headers.get("cf-connecting-ip") || "desconhecido";
export async function log(env, usuarioId, acao, ip, detalhe = "") {
  try { await env.DB.prepare("INSERT INTO logs (id,usuario_id,acao,ip,detalhe) VALUES (?,?,?,?,?)").bind(uid(), usuarioId, acao, ip, detalhe).run(); } catch {}
}
export const limparTexto = (v, max = 300) => String(v ?? "").replace(/<[^>]*>/g, "").trim().slice(0, max);
