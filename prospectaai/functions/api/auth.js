// ProspectaAI — POST /api/auth {acao:"cadastro"|"login"|"adm"|"adm_2fa"|"recuperar"|adm_*}
import { json, erroGenerico, uid, hashSenha, conferirSenha, criarSessao, lerSessao, rateLimit, registrarFalha, limparFalhas, rateStatus, ipDe, log, limparTexto, base32Encode, conferirTotp, cifrarSegredo, decifrarSegredo, admTotpGet, admTotpSet, criarDesafioAdm, lerDesafioAdm } from "./_lib.js";
async function validarTurnstile(env, token, ip) {
  if (!env.TURNSTILE_SECRET) return true;
  if (!token) return false;
  try { const form = new FormData(); form.append("secret", env.TURNSTILE_SECRET);
    form.append("response", String(token)); if (ip && ip !== "desconhecido") form.append("remoteip", ip);
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    const d = await r.json(); return !!(d && d.success); } catch { return false; }
}
export async function onRequestPost({ request, env }) {
  const ip = ipDe(request);
  try {
    if (await rateLimit(env, ip)) return json({ ok:false, erro:"Muitas tentativas. Aguarde 15 minutos." }, 429);
    const b = await request.json().catch(() => ({}));
    const acao = limparTexto(b.acao, 30);
    if (["login","cadastro","adm"].includes(acao) && !(await validarTurnstile(env, b.turnstileToken, ip))) {
      if (!(acao === "adm" && b.turnstileFallback === true)) return json({ ok:false, erro:"Verificação de segurança não confirmada. Aguarde carregar e tente novamente." }, 400);
    }
    if (acao === "adm" || (acao === "login" && limparTexto(b.email,120).toLowerCase() === (env.ADM_USER || "patrick.adm").toLowerCase())) {
      if (!env.ADM_PASSWORD_HASH) return json({ ok:false, erro:"ADM ainda não configurado no servidor (ADM_PASSWORD_HASH). Veja o README." }, 503);
      const okUser = limparTexto(b.usuario || b.email,60).toLowerCase() === (env.ADM_USER || "patrick.adm").toLowerCase();
      const okSenha = await conferirSenha(String(b.senha||""), env.ADM_PASSWORD_HASH);
      if (!okUser || !okSenha) { await registrarFalha(env,ip); await log(env,null,"adm_login_falha",ip); return erroGenerico(); }
      const totp = await admTotpGet(env);
      if (totp?.ativo && totp.secretEnc) return json({ ok:false, precisa2fa:true, desafio: await criarDesafioAdm(env) });
      await limparFalhas(env,ip); await log(env,"adm","adm_login",ip);
      return json({ ok:true, token: await criarSessao(env,{id:"adm",papel:"adm"}), papel:"adm", usuario:{nome:"Administrador",email:""} });
    }
    if (acao === "adm_2fa") {
      const totp = await admTotpGet(env);
      const segredo = totp?.ativo && totp.secretEnc ? await decifrarSegredo(env, totp.secretEnc) : null;
      if (!(await lerDesafioAdm(env,b.desafio)) || !segredo || !(await conferirTotp(segredo,b.codigo))) { await registrarFalha(env,ip); return erroGenerico(); }
      await limparFalhas(env,ip); await log(env,"adm","adm_login_2fa",ip);
      return json({ ok:true, token: await criarSessao(env,{id:"adm",papel:"adm"}), papel:"adm", usuario:{nome:"Administrador",email:""} });
    }
    if (acao.startsWith("adm_")) {
      const sessao = await lerSessao(env, request);
      if (!sessao || sessao.papel !== "adm") return erroGenerico();
      const totp = await admTotpGet(env);
      if (acao === "adm_seguranca") {
        let logs=[]; try { logs=(await env.DB.prepare("SELECT usuario_id,acao,ip,detalhe,criado_em FROM logs ORDER BY criado_em DESC,rowid DESC LIMIT 50").all()).results||[]; } catch {}
        return json({ ok:true, totpAtivo:!!(totp?.ativo), totpPendente:!!(totp?.pendenteEnc), rate: await rateStatus(env,ip), logs });
      }
      if (acao === "adm_totp_gerar") {
        const segredo = base32Encode(crypto.getRandomValues(new Uint8Array(20)));
        const cfg = { ativo:!!(totp?.ativo), secretEnc: totp?.secretEnc||null, pendenteEnc: await cifrarSegredo(env,segredo) };
        if (!(await admTotpSet(env,cfg))) return erroGenerico();
        const conta = encodeURIComponent("ProspectaAI:"+(env.ADM_USER||"patrick.adm"));
        return json({ ok:true, segredo, otpauth:"otpauth://totp/"+conta+"?secret="+segredo+"&issuer=ProspectaAI&digits=6&period=30" });
      }
      if (acao === "adm_totp_ativar" || acao === "adm_totp_desativar") {
        const ativar = acao === "adm_totp_ativar";
        const enc = ativar ? totp?.pendenteEnc : totp?.secretEnc;
        const segredo = enc ? await decifrarSegredo(env,enc) : null;
        if (!segredo || !(await conferirTotp(segredo,b.codigo))) { await registrarFalha(env,ip); return erroGenerico(); }
        await admTotpSet(env, ativar ? {ativo:true,secretEnc:totp.pendenteEnc,pendenteEnc:null} : null);
        await limparFalhas(env,ip); return json({ ok:true, totpAtivo:ativar });
      }
      return erroGenerico();
    }
    const email = limparTexto(b.email,120).toLowerCase(), senha = String(b.senha||"");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || senha.length < 8) return json({ok:false,erro:"Informe e-mail válido e senha com pelo menos 8 caracteres."},400);
    if (acao === "cadastro") {
      const existe = await env.DB.prepare("SELECT id FROM usuarios WHERE email=?").bind(email).first();
      if (existe) return erroGenerico();
      const id = uid();
      await env.DB.prepare("INSERT INTO usuarios (id,nome,email,senha_hash,empresa,nicho) VALUES (?,?,?,?,?,?)")
        .bind(id, limparTexto(b.nome,80)||"Cliente", email, await hashSenha(senha), limparTexto(b.empresa,80), limparTexto(b.nicho,60)).run();
      await log(env,id,"cadastro",ip);
      return json({ ok:true, token: await criarSessao(env,{id,papel:"cliente"}), papel:"cliente", usuario:{nome:limparTexto(b.nome,80),email} });
    }
    if (acao === "login") {
      const u = await env.DB.prepare("SELECT * FROM usuarios WHERE email=? AND ativo=1").bind(email).first();
      if (!u || !(await conferirSenha(senha,u.senha_hash))) { await registrarFalha(env,ip); return erroGenerico(); }
      await limparFalhas(env,ip);
      await env.DB.prepare("UPDATE usuarios SET ultimo_login=datetime('now') WHERE id=?").bind(u.id).run();
      await log(env,u.id,"login",ip);
      return json({ ok:true, token: await criarSessao(env,u), papel:u.papel, usuario:{nome:u.nome,email:u.email,empresa:u.empresa,nicho:u.nicho,plano:u.plano} });
    }
    if (acao === "recuperar") {
      const u = await env.DB.prepare("SELECT id FROM usuarios WHERE email=?").bind(email).first();
      if (u) { const token=uid()+uid(); const hash=await hashSenha(token,"00".repeat(16));
        await env.DB.prepare("INSERT INTO recuperacao (token_hash,usuario_id,expira_em) VALUES (?,?,datetime('now','+30 minutes'))").bind(hash,u.id).run();
        await log(env,u.id,"recuperacao_solicitada",ip); }
      return json({ ok:true, mensagem:"Se o e-mail existir, enviaremos um link temporário de uso único." });
    }
    return erroGenerico();
  } catch { return erroGenerico(); }
}
