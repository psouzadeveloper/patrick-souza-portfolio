import { json } from "./_lib.js";
export async function onRequestGet({ env }) {
  let db=false; try { db = !!(await env.DB.prepare("SELECT 1 AS ok").first()); } catch {}
  return json({ ok:true, servico:"prospectaai", banco: db?"ok":"pendente", kv: env.PROSPECTAAI_KV?"ok":"pendente" });
}
