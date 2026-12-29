-- ProspectaAI — assinantes gerenciáveis pelo ADM + tickets de suporte.
-- Rodar no D1 publicado ANTES de subir o código novo (uma única vez).
ALTER TABLE usuarios ADD COLUMN bloqueado INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usuarios ADD COLUMN bloqueado_em TEXT;
ALTER TABLE usuarios ADD COLUMN motivo_bloqueio TEXT;

CREATE TABLE IF NOT EXISTS tickets_suporte (
  id TEXT PRIMARY KEY,
  usuario_id TEXT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  assunto TEXT NOT NULL,
  categoria TEXT NOT NULL DEFAULT 'erro'
    CHECK (categoria IN ('erro','duvida','pagamento','acesso','outro')),
  prioridade TEXT NOT NULL DEFAULT 'normal'
    CHECK (prioridade IN ('baixa','normal','alta','urgente')),
  status TEXT NOT NULL DEFAULT 'aguardando_adm'
    CHECK (status IN ('aberto','aguardando_adm','aguardando_cliente','fechado')),
  fechado_em TEXT, fechado_por TEXT,
  criado_em TEXT NOT NULL DEFAULT (datetime('now')),
  atualizado_em TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS ticket_mensagens (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets_suporte(id) ON DELETE CASCADE,
  autor_id TEXT NOT NULL,
  autor_papel TEXT NOT NULL CHECK (autor_papel IN ('cliente','adm')),
  mensagem TEXT NOT NULL,
  criado_em TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tickets_usuario ON tickets_suporte(usuario_id, status, atualizado_em);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets_suporte(status, prioridade, atualizado_em);
CREATE INDEX IF NOT EXISTS idx_ticket_mensagens ON ticket_mensagens(ticket_id, criado_em);
