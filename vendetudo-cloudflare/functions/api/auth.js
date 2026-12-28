// POST /api/auth  {acao:"cadastro"|"login"|"adm"|"recuperar", nome, negocio, nicho, email, usuario, senha}
// ADM: usuário em env.ADM_USER, hash da senha em env.ADM_PASSWORD_HASH (formato salt:hash PBKDF2)
//      gerar hash: ver README. Nunca senha em texto puro no código/repo.
import { json, erroGenerico, uid, hashSenha, conferirSenha, criarSessao, rateLimit, registrarFalha, limparFalhas, ipDe, log, limparTexto } from "./_lib.js";

export async function onRequestPost({ request, env }) {
  const ip = ipDe(request);
  try {
    if (await rateLimit(env, ip)) return json({ ok: false, erro: "Muitas tentativas. Aguarde 15 minutos." }, 429);
    const b = await request.json();
    const acao = limparTexto(b.acao, 20);

    if (acao === "adm") {
      const okUser = limparTexto(b.usuario, 60) === (env.ADM_USER || "patrick.adm");
      const okSenha = env.ADM_PASSWORD_HASH ? await conferirSenha(String(b.senha || ""), env.ADM_PASSWORD_HASH) : false;
      if (!okUser || !okSenha) { await registrarFalha(env, ip); await log(env, null, "adm_login_falha", ip); return erroGenerico(); }
      await limparFalhas(env, ip); await log(env, "adm", "adm_login", ip);
      return json({ ok: true, token: await criarSessao(env, { id: "adm", papel: "adm" }), papel: "adm" });
    }

    const email = limparTexto(b.email, 120).toLowerCase();
    const senha = String(b.senha || "");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || senha.length < 8) return erroGenerico();

    if (acao === "cadastro") {
      const existe = await env.DB.prepare("SELECT id FROM usuarios WHERE email=?").bind(email).first();
      if (existe) return erroGenerico();
      const id = uid(), negocioId = uid();
      await env.DB.prepare("INSERT INTO usuarios (id,nome,email,senha_hash) VALUES (?,?,?,?)")
        .bind(id, limparTexto(b.nome, 80), email, await hashSenha(senha)).run();
      await env.DB.prepare("INSERT INTO negocios (id,dono_id,nome,nicho) VALUES (?,?,?,?)")
        .bind(negocioId, id, limparTexto(b.negocio, 80) || "Meu negócio", limparTexto(b.nicho, 40)).run();
      await log(env, id, "cadastro", ip);
      return json({ ok: true, token: await criarSessao(env, { id, papel: "cliente" }), negocio_id: negocioId });
    }

    if (acao === "login") {
      const u = await env.DB.prepare("SELECT * FROM usuarios WHERE email=? AND ativo=1").bind(email).first();
      if (!u || !(await conferirSenha(senha, u.senha_hash))) { await registrarFalha(env, ip); return erroGenerico(); }
      await limparFalhas(env, ip);
      await env.DB.prepare("UPDATE usuarios SET ultimo_login=datetime('now') WHERE id=?").bind(u.id).run();
      const n = await env.DB.prepare("SELECT id,nome,nicho,plano FROM negocios WHERE dono_id=? LIMIT 1").bind(u.id).first();
      await log(env, u.id, "login", ip);
      return json({ ok: true, token: await criarSessao(env, u), papel: u.papel, negocio: n });
    }

    if (acao === "recuperar") {
      // Link temporário de uso único: grava só o hash; envio por e-mail é etapa de produção.
      const u = await env.DB.prepare("SELECT id FROM usuarios WHERE email=?").bind(email).first();
      if (u) {
        const token = uid() + uid();
        const hash = await hashSenha(token, "00".repeat(16));
        await env.DB.prepare("INSERT INTO recuperacao (token_hash,usuario_id,expira_em) VALUES (?,?,datetime('now','+30 minutes'))").bind(hash, u.id).run();
        await log(env, u.id, "recuperacao_solicitada", ip);
      }
      return json({ ok: true, mensagem: "Se o e-mail existir, enviaremos um link temporário de uso único." });
    }
    return erroGenerico();
  } catch { return erroGenerico(); }
}
