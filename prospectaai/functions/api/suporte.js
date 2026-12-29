// ProspectaAI — tickets de suporte cliente <-> ADM.
// Cliente abre chamado mesmo sem assinatura ativa ou bloqueado (é o canal
// para pedir ajuda); ADM vê todos, responde e fecha. Cliente só vê os seus.
import { json, erroGenerico, uid, lerSessao, limparTexto, log, ipDe } from "./_lib.js";

const CATEGORIAS = ["erro", "duvida", "pagamento", "acesso", "outro"];
const PRIORIDADES = ["baixa", "normal", "alta", "urgente"];
const STATUS = ["aberto", "aguardando_adm", "aguardando_cliente", "fechado"];
const limparMensagem = (v, max = 4000) => String(v ?? "")
  .replace(/<[^>]*>/g, "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
  .trim().slice(0, max);

async function buscarTicket(env, id) {
  return env.DB.prepare(`SELECT t.*, u.nome AS cliente_nome, u.email AS cliente_email,
      u.empresa AS cliente_empresa
    FROM tickets_suporte t JOIN usuarios u ON u.id = t.usuario_id WHERE t.id = ?`)
    .bind(String(id || "")).first();
}
const podeVer = (sessao, ticket) =>
  !!ticket && (sessao.papel === "adm" || ticket.usuario_id === sessao.id);

async function detalhe(env, ticket) {
  const mensagens = (await env.DB.prepare(
    `SELECT id, autor_id, autor_papel, mensagem, criado_em
     FROM ticket_mensagens WHERE ticket_id = ? ORDER BY criado_em ASC, rowid ASC`)
    .bind(ticket.id).all()).results || [];
  return { ...ticket, mensagens };
}

export async function onRequestGet({ request, env }) {
  const sessao = await lerSessao(env, request);
  if (!sessao) return json({ ok: false, erro: "Sessão expirada. Entre novamente." }, 401);
  return listar(env, sessao, new URL(request.url).searchParams.get("status") || "");
}

async function listar(env, sessao, statusFiltro = "") {
  const status = STATUS.includes(statusFiltro) ? statusFiltro : "";
  const cond = [], args = [];
  if (sessao.papel !== "adm") { cond.push("t.usuario_id = ?"); args.push(sessao.id); }
  if (status) { cond.push("t.status = ?"); args.push(status); }
  const tickets = (await env.DB.prepare(
    `SELECT t.*, u.nome AS cliente_nome, u.email AS cliente_email, u.empresa AS cliente_empresa,
       (SELECT COUNT(*) FROM ticket_mensagens m WHERE m.ticket_id = t.id) AS total_mensagens,
       (SELECT m.mensagem FROM ticket_mensagens m WHERE m.ticket_id = t.id
         ORDER BY m.criado_em DESC, m.rowid DESC LIMIT 1) AS ultima_mensagem
     FROM tickets_suporte t JOIN usuarios u ON u.id = t.usuario_id
     ${cond.length ? "WHERE " + cond.join(" AND ") : ""}
     ORDER BY (t.status = 'fechado') ASC,
       CASE t.prioridade WHEN 'urgente' THEN 0 WHEN 'alta' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
       t.atualizado_em DESC LIMIT 200`).bind(...args).all()).results || [];
  const abertos = tickets.filter(t => t.status !== "fechado").length;
  const aguardandoAdm = tickets.filter(t => ["aberto", "aguardando_adm"].includes(t.status)).length;
  return json({ ok: true, tickets, totais: { abertos, aguardando_adm: aguardandoAdm, total: tickets.length } });
}

export async function onRequestPost({ request, env }) {
  try {
    const sessao = await lerSessao(env, request);
    if (!sessao) return json({ ok: false, erro: "Sessão expirada. Entre novamente." }, 401);
    const b = await request.json().catch(() => ({}));
    const acao = limparTexto(b.acao, 40);
    const ehAdm = sessao.papel === "adm";

    if (acao === "listar") return listar(env, sessao, limparTexto(b.status, 30));

    if (acao === "abrir") {
      const assunto = limparTexto(b.assunto, 140);
      const mensagem = limparMensagem(b.mensagem);
      const categoria = CATEGORIAS.includes(b.categoria) ? b.categoria : "erro";
      const prioridade = PRIORIDADES.includes(b.prioridade) ? b.prioridade : "normal";
      if (assunto.length < 5) return json({ ok: false, erro: "Dê um título curto ao chamado (mín. 5 caracteres)." }, 400);
      if (mensagem.length < 5) return json({ ok: false, erro: "Descreva o problema na mensagem (mín. 5 caracteres)." }, 400);
      let donoId = sessao.id;
      if (ehAdm) {
        // ADM pode abrir um chamado para um cliente específico (por e-mail/id).
        const email = limparTexto(b.email, 140).toLowerCase();
        const usuario = b.usuario_id
          ? await env.DB.prepare("SELECT id FROM usuarios WHERE id = ?").bind(limparTexto(b.usuario_id, 80)).first()
          : email
            ? await env.DB.prepare("SELECT id FROM usuarios WHERE email = ?").bind(email).first()
            : null;
        if (!usuario) return json({ ok: false, erro: "Informe o e-mail do cliente para abrir o chamado para ele." }, 400);
        donoId = usuario.id;
      }
      const abertos = await env.DB.prepare(
        "SELECT COUNT(*) AS c FROM tickets_suporte WHERE usuario_id = ? AND status != 'fechado'")
        .bind(donoId).first();
      if ((abertos?.c || 0) >= 5)
        return json({ ok: false, erro: "Você já tem 5 chamados abertos. Responda ou feche um deles antes de abrir outro." }, 429);
      const id = uid();
      const status = ehAdm ? "aguardando_cliente" : "aguardando_adm";
      await env.DB.prepare(`INSERT INTO tickets_suporte
          (id, usuario_id, assunto, categoria, prioridade, status)
          VALUES (?,?,?,?,?,?)`)
        .bind(id, donoId, assunto, categoria, prioridade, status).run();
      await env.DB.prepare(`INSERT INTO ticket_mensagens
          (id, ticket_id, autor_id, autor_papel, mensagem) VALUES (?,?,?,?,?)`)
        .bind(uid(), id, sessao.id, sessao.papel, mensagem).run();
      await log(env, sessao.id, "ticket_aberto", ipDe(request), assunto);
      return json({ ok: true, ticket: await detalhe(env, await buscarTicket(env, id)) });
    }

    if (["detalhe", "responder", "fechar", "reabrir", "adm_status"].includes(acao)) {
      const ticket = await buscarTicket(env, b.ticket_id || b.id);
      if (!podeVer(sessao, ticket))
        return json({ ok: false, erro: "Chamado não encontrado." }, 404);

      if (acao === "detalhe") return json({ ok: true, ticket: await detalhe(env, ticket) });

      if (acao === "responder") {
        const mensagem = limparMensagem(b.mensagem);
        if (mensagem.length < 2) return json({ ok: false, erro: "Escreva a resposta." }, 400);
        await env.DB.prepare(`INSERT INTO ticket_mensagens
            (id, ticket_id, autor_id, autor_papel, mensagem) VALUES (?,?,?,?,?)`)
          .bind(uid(), ticket.id, sessao.id, sessao.papel, mensagem).run();
        // Responder reabre chamado fechado e passa a vez para o outro lado.
        const status = ehAdm ? "aguardando_cliente" : "aguardando_adm";
        await env.DB.prepare(`UPDATE tickets_suporte SET status = ?, fechado_em = NULL,
            fechado_por = NULL, atualizado_em = datetime('now') WHERE id = ?`)
          .bind(status, ticket.id).run();
        await log(env, sessao.id, "ticket_resposta", ipDe(request), ticket.assunto);
        return json({ ok: true, ticket: await detalhe(env, await buscarTicket(env, ticket.id)) });
      }

      if (acao === "fechar") {
        await env.DB.prepare(`UPDATE tickets_suporte SET status = 'fechado',
            fechado_em = datetime('now'), fechado_por = ?, atualizado_em = datetime('now')
            WHERE id = ?`).bind(sessao.papel, ticket.id).run();
        await log(env, sessao.id, "ticket_fechado", ipDe(request), ticket.assunto);
        return json({ ok: true, ticket: await detalhe(env, await buscarTicket(env, ticket.id)) });
      }

      if (acao === "reabrir") {
        const status = ehAdm ? "aguardando_cliente" : "aguardando_adm";
        await env.DB.prepare(`UPDATE tickets_suporte SET status = ?, fechado_em = NULL,
            fechado_por = NULL, atualizado_em = datetime('now') WHERE id = ?`)
          .bind(status, ticket.id).run();
        await log(env, sessao.id, "ticket_reaberto", ipDe(request), ticket.assunto);
        return json({ ok: true, ticket: await detalhe(env, await buscarTicket(env, ticket.id)) });
      }

      if (acao === "adm_status") {
        if (!ehAdm) return json({ ok: false, erro: "Só o ADM." }, 403);
        const status = STATUS.includes(b.status) ? b.status : "";
        if (!status) return json({ ok: false, erro: "Status inválido." }, 400);
        await env.DB.prepare(`UPDATE tickets_suporte SET status = ?,
            fechado_em = CASE WHEN ? = 'fechado' THEN datetime('now') ELSE NULL END,
            fechado_por = CASE WHEN ? = 'fechado' THEN 'adm' ELSE NULL END,
            atualizado_em = datetime('now') WHERE id = ?`)
          .bind(status, status, status, ticket.id).run();
        return json({ ok: true, ticket: await detalhe(env, await buscarTicket(env, ticket.id)) });
      }
    }
    return erroGenerico();
  } catch { return erroGenerico(); }
}
