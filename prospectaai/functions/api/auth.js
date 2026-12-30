// ProspectaAI — POST /api/auth {acao:"cadastro"|"login"|"adm"|"adm_2fa"|"recuperar"|"redefinir"|adm_*}
// GET /api/auth?config=turnstile -> {turnstile:{ativo,sitekey}} (sitekey é pública; a secret nunca sai do backend)
import { json, erroGenerico, uid, hashSenha, conferirSenha, criarSessao, lerSessao, rateLimit, registrarFalha, limparFalhas, rateStatus, ipDe, log, limparTexto, base32Encode, conferirTotp, cifrarSegredo, decifrarSegredo, admTotpGet, admTotpSet, criarDesafioAdm, lerDesafioAdm, smtpGet, smtpSet, enviarEmail } from "./_lib.js";

// ===== Turnstile Cloudflare (login, cadastro e recuperação de senha) =====
// Configuração: variáveis TURNSTILE_SITEKEY + TURNSTILE_SECRET no Pages (prioridade)
// ou ADM -> Turnstile (sitekey no KV, secret cifrada AES-GCM no KV, só ativa após
// a verificação de teste conferir o par). Sem par completo, fica inativo e o
// acesso não trava — o status aparece no ADM.
const TURNSTILE_ACOES = { login:"login", cadastro:"cadastro", adm:"login", recuperar:"recuperar", redefinir:"redefinir" };
async function turnstileConfig(env) {
  const envSitekey = limparTexto(env.TURNSTILE_SITEKEY, 100), envSecret = String(env.TURNSTILE_SECRET || "");
  if (envSitekey && envSecret)
    return { ativo:true, fonte:"env", sitekey:envSitekey, secret:envSecret, temSecret:true, envIncompleto:false };
  let salvo = null;
  try { salvo = JSON.parse((await env.PROSPECTAAI_KV?.get("turnstile:config")) || "null"); } catch {}
  const sitekey = limparTexto(salvo?.sitekey, 100);
  const secret = salvo?.secretEnc ? (await decifrarSegredo(env, salvo.secretEnc)) || "" : "";
  return { ativo:!!(sitekey && secret), fonte:(sitekey || secret) ? "adm" : "nenhuma",
    sitekey, secret, temSecret:!!secret, envIncompleto:!!(envSitekey || envSecret) };
}
async function verificarTurnstile(secret, token, ip, acaoEsperada, hostname) {
  if (!secret || !token) return false;
  try {
    const form = new FormData();
    form.append("secret", secret);
    form.append("response", String(token));
    if (ip && ip !== "desconhecido") form.append("remoteip", ip);
    form.append("idempotency_key", uid());
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    const d = await r.json().catch(() => null);
    if (!d?.success) return false;
    if (acaoEsperada && d.action && d.action !== acaoEsperada) return false;
    if (hostname && d.hostname && d.hostname !== hostname) return false;
    return true;
  } catch { return false; }
}
export async function onRequestGet({ env }) {
  const cfg = await turnstileConfig(env);
  return json({ ok:true, turnstile:{ ativo:cfg.ativo, sitekey:cfg.ativo ? cfg.sitekey : "" } });
}
export async function onRequestPost({ request, env }) {
  const ip = ipDe(request);
  let acaoAtual = "";
  try {
    if (await rateLimit(env, ip)) return json({ ok:false, erro:"Muitas tentativas. Aguarde 15 minutos." }, 429);
    const b = await request.json().catch(() => ({}));
    const acao = limparTexto(b.acao, 30); acaoAtual = acao;
    const acaoTurnstile = TURNSTILE_ACOES[acao];
    if (acaoTurnstile) {
      const cfg = await turnstileConfig(env);
      if (cfg.ativo && !(await verificarTurnstile(cfg.secret, b.turnstileToken, ip, acaoTurnstile, new URL(request.url).hostname))) {
        await log(env, null, "turnstile_falha", ip, acao);
        return json({ ok:false, turnstile:true, erro:"Verificação de segurança não confirmada. Complete o Turnstile e tente novamente." }, 400);
      }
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
      if (acao === "adm_smtp_get") {
        const c = await smtpGet(env);
        return json({ ok:true, configurado:!!(c?.host), host:c?.host||"", porta:c?.porta||587, seguranca:c?.seguranca||"starttls",
          usuario:c?.usuario||"", temSenha:!!c?.senhaEnc, remetenteNome:c?.remetenteNome||"ProspectaAI", remetenteEmail:c?.remetenteEmail||"" });
      }
      if (acao === "adm_smtp_salvar") {
        const host = limparTexto(b.host,120), porta = Number(b.porta)||587;
        const seguranca = ["tls","starttls","nenhuma"].includes(b.seguranca) ? b.seguranca : "starttls";
        const remetenteEmail = limparTexto(b.remetenteEmail,120).toLowerCase();
        if (!/^[a-zA-Z0-9.-]+$/.test(host) || porta < 1 || porta > 65535 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(remetenteEmail))
          return json({ ok:false, erro:"Confira host, porta e e-mail remetente." },400);
        const atual = await smtpGet(env);
        const cfg = { host, porta, seguranca, usuario:limparTexto(b.usuario,120),
          senhaEnc: b.senha ? await cifrarSegredo(env,String(b.senha)) : (atual?.senhaEnc||null),
          remetenteNome:limparTexto(b.remetenteNome,60)||"ProspectaAI", remetenteEmail };
        if (!(await smtpSet(env,cfg))) return erroGenerico();
        await log(env,"adm","smtp_salvo",ip,host);
        return json({ ok:true, configurado:true, temSenha:!!cfg.senhaEnc });
      }
      if (acao === "adm_smtp_testar") {
        const para = limparTexto(b.email,120).toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(para)) return json({ ok:false, erro:"Informe o e-mail que receberá o teste." },400);
        try {
          await enviarEmail(env,{ para, assunto:"ProspectaAI — teste de e-mail ✓",
            texto:"Funcionou! O e-mail do ProspectaAI está configurado. A recuperação de senha já pode enviar o link para os clientes.",
            html:"<p><b>Funcionou!</b> O e-mail do <b>ProspectaAI</b> está configurado.</p><p>A recuperação de senha já pode enviar o link para os clientes.</p>" });
          await log(env,"adm","smtp_teste_ok",ip,para);
          return json({ ok:true, mensagem:"E-mail de teste enviado para "+para+" ✓" });
        } catch (e) { await log(env,"adm","smtp_teste_falha",ip,String(e?.message||e).slice(0,180));
          return json({ ok:false, erro:"Falha no envio: "+String(e?.message||e).slice(0,180) },400); }
      }
      if (acao === "adm_smtp_remover") { await smtpSet(env,null); await log(env,"adm","smtp_removido",ip); return json({ ok:true }); }
      if (acao === "adm_turnstile_get") {
        const cfg = await turnstileConfig(env);
        return json({ ok:true, ativo:cfg.ativo, fonte:cfg.fonte, sitekey:cfg.sitekey,
          temSecret:cfg.temSecret, envIncompleto:cfg.envIncompleto });
      }
      if (acao === "adm_turnstile_salvar") {
        const atual = await turnstileConfig(env);
        if (atual.fonte === "env") return json({ ok:false, erro:"Turnstile configurado pelas variáveis do Cloudflare Pages (TURNSTILE_SITEKEY/TURNSTILE_SECRET). Altere por lá." },400);
        if (!env.PROSPECTAAI_KV || !env.SESSION_SECRET) return json({ ok:false, erro:"Servidor sem KV/SESSION_SECRET para guardar a secret cifrada." },503);
        const sitekey = limparTexto(b.sitekey,100);
        const secret = b.secret ? String(b.secret) : atual.secret;
        if (!/^[A-Za-z0-9_-]{10,100}$/.test(sitekey) || secret.length < 10)
          return json({ ok:false, erro:"Cole a Sitekey e a Secret Key do widget Turnstile." },400);
        // Só ativa se o token de teste (gerado com essa sitekey na tela do ADM)
        // conferir com essa secret: par errado não trava o login de ninguém.
        if (!(await verificarTurnstile(secret, b.tokenTeste, ip, "adm-teste", new URL(request.url).hostname)))
          return json({ ok:false, erro:"A verificação de teste não conferiu. Confira se Sitekey e Secret Key são do mesmo widget e se o domínio do site está autorizado nele." },400);
        await env.PROSPECTAAI_KV.put("turnstile:config", JSON.stringify({ sitekey, secretEnc: await cifrarSegredo(env, secret) }));
        await log(env,"adm","turnstile_ativado",ip);
        return json({ ok:true, ativo:true, fonte:"adm", sitekey, temSecret:true });
      }
      if (acao === "adm_turnstile_remover") {
        const atual = await turnstileConfig(env);
        if (atual.fonte === "env") return json({ ok:false, erro:"Turnstile configurado pelas variáveis do Cloudflare Pages. Remova por lá." },400);
        if (env.PROSPECTAAI_KV) await env.PROSPECTAAI_KV.delete("turnstile:config");
        await log(env,"adm","turnstile_removido",ip);
        return json({ ok:true, ativo:false });
      }
      return erroGenerico();
    }
    if (acao === "recuperar" || acao === "redefinir") {
      const sha256 = async (t) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)))].map(x=>x.toString(16).padStart(2,"0")).join("");
      if (acao === "redefinir") {
        const token = String(b.token||""), nova = String(b.senha||"");
        if (token.length < 32 || nova.length < 8) return json({ ok:false, erro:"Link inválido ou senha com menos de 8 caracteres." },400);
        const r = await env.DB.prepare("SELECT usuario_id FROM recuperacao WHERE token_hash=? AND usado=0 AND expira_em>datetime('now')").bind(await sha256(token)).first();
        if (!r) return json({ ok:false, erro:"Link inválido ou expirado. Peça um novo em Esqueci minha senha." },400);
        await env.DB.prepare("UPDATE usuarios SET senha_hash=? WHERE id=?").bind(await hashSenha(nova), r.usuario_id).run();
        await env.DB.prepare("UPDATE recuperacao SET usado=1 WHERE usuario_id=?").bind(r.usuario_id).run();
        await log(env,r.usuario_id,"senha_redefinida",ip);
        return json({ ok:true, mensagem:"Senha redefinida ✓ Entre com a nova senha." });
      }
      const emailRec = limparTexto(b.email,120).toLowerCase();
      const generica = json({ ok:true, mensagem:"Se o e-mail existir, enviaremos um link temporário de uso único (vale 30 minutos)." });
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailRec)) return generica;
      // anti-abuso: máx. 5 pedidos/IP a cada 15 min (resposta sempre genérica)
      if (env.PROSPECTAAI_KV) {
        const chave = "rec:" + ip, n = parseInt((await env.PROSPECTAAI_KV.get(chave))||"0",10);
        if (n >= 5) return generica;
        await env.PROSPECTAAI_KV.put(chave, String(n+1), { expirationTtl:900 });
      }
      const u = await env.DB.prepare("SELECT id,nome FROM usuarios WHERE email=? AND ativo=1").bind(emailRec).first();
      if (u) {
        const token = [...crypto.getRandomValues(new Uint8Array(32))].map(x=>x.toString(16).padStart(2,"0")).join("");
        await env.DB.prepare("UPDATE recuperacao SET usado=1 WHERE usuario_id=? AND usado=0").bind(u.id).run();
        await env.DB.prepare("INSERT INTO recuperacao (token_hash,usuario_id,expira_em) VALUES (?,?,datetime('now','+30 minutes'))").bind(await sha256(token),u.id).run();
        const link = new URL(request.url).origin + "/?redefinir=" + token;
        try {
          await enviarEmail(env,{ para:emailRec, assunto:"ProspectaAI — redefinir sua senha",
            texto:"Olá, "+(u.nome||"")+"!\n\nRecebemos um pedido para redefinir sua senha do ProspectaAI.\nAbra o link abaixo (vale 30 minutos, uso único):\n"+link+"\n\nSe não foi você, ignore este e-mail: sua senha continua a mesma.",
            html:"<p>Olá, <b>"+limparTexto(u.nome,60)+"</b>!</p><p>Recebemos um pedido para redefinir sua senha do <b>ProspectaAI</b>.</p><p><a href=\""+link+"\" style=\"background:#7C3AED;color:#fff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:bold\">Redefinir minha senha</a></p><p>O link vale <b>30 minutos</b> e é de uso único.</p><p>Se não foi você, ignore este e-mail: sua senha continua a mesma.</p>" });
          await log(env,u.id,"recuperacao_email_enviado",ip);
        } catch (e) { await log(env,u.id,"recuperacao_email_falha",ip,String(e?.message||e).slice(0,180)); }
      }
      return generica;
    }
    const email = limparTexto(b.email,120).toLowerCase(), senha = String(b.senha||"");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || senha.length < 8) return json({ok:false,erro:"Informe e-mail válido e senha com pelo menos 8 caracteres."},400);
    if (acao === "cadastro") {
      const nome = limparTexto(b.nome,80);
      if (!nome) return json({ok:false,codigo:"nome_obrigatorio",erro:"Informe seu nome para criar a conta."},400);
      if (!env.DB || !env.SESSION_SECRET)
        return json({ok:false,codigo:"cadastro_indisponivel",erro:"Cadastro temporariamente indisponível no servidor. Tente novamente em instantes."},503);
      const emailExistente = () => json({ok:false,codigo:"email_existente",
        erro:"Este e-mail já tem uma conta no ProspectaAI. Entre com sua senha ou use “Esqueci minha senha”."},409);
      try {
        const existe = await env.DB.prepare("SELECT id FROM usuarios WHERE email=?").bind(email).first();
        if (existe) return emailExistente();
        const id = uid();
        await env.DB.prepare("INSERT INTO usuarios (id,nome,email,senha_hash,empresa,nicho) VALUES (?,?,?,?,?,?)")
          .bind(id, nome, email, await hashSenha(senha), limparTexto(b.empresa,80), limparTexto(b.nicho,60)).run();
        await log(env,id,"cadastro",ip);
        return json({ ok:true, token: await criarSessao(env,{id,papel:"cliente"}), papel:"cliente", usuario:{nome,email} });
      } catch (e) {
        // Corrida entre duas tentativas: a UNIQUE do D1 confirma a duplicidade.
        if (/unique|constraint/i.test(String(e?.message || e))) return emailExistente();
        console.error("prospectaai cadastro falhou", String(e?.message || e).slice(0,180));
        return json({ok:false,codigo:"cadastro_indisponivel",
          erro:"Não foi possível criar sua conta agora por uma falha no servidor. Tente novamente em instantes."},503);
      }
    }
    if (acao === "login") {
      const u = await env.DB.prepare("SELECT * FROM usuarios WHERE email=? AND ativo=1").bind(email).first();
      if (!u || !(await conferirSenha(senha,u.senha_hash))) { await registrarFalha(env,ip); return erroGenerico(); }
      await limparFalhas(env,ip);
      await env.DB.prepare("UPDATE usuarios SET ultimo_login=datetime('now') WHERE id=?").bind(u.id).run();
      await log(env,u.id,"login",ip);
      return json({ ok:true, token: await criarSessao(env,u), papel:u.papel, usuario:{nome:u.nome,email:u.email,empresa:u.empresa,nicho:u.nicho,plano:u.plano} });
    }
    return erroGenerico();
  } catch (e) {
    if (acaoAtual === "cadastro") {
      console.error("prospectaai cadastro falhou", String(e?.message || e).slice(0,180));
      return json({ok:false,codigo:"cadastro_indisponivel",
        erro:"Não foi possível criar sua conta agora por uma falha no servidor. Tente novamente em instantes."},503);
    }
    return erroGenerico();
  }
}
