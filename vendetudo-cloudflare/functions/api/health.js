// GET /api/health — status sem expor versão/detalhes internos
import { json } from "./_lib.js";
export async function onRequestGet({ env }) {
  let db = false;
  try { db = !!(await env.DB.prepare("SELECT 1 AS ok").first()); } catch {}
  return json({ ok: true, servico: "vendetudo", banco: db ? "ok" : "pendente", kv: env.VENDETUDO_KV ? "ok" : "pendente" });
}
