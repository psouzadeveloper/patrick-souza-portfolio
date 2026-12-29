-- ProspectaAI — migração trial 7 dias (rodar no D1 publicado ANTES de subir o código novo)
-- Recria assinaturas com status pendente + tipo/metodo/recorrência, preservando os dados.
PRAGMA foreign_keys = OFF;
CREATE TABLE IF NOT EXISTS assinaturas_nova (
  id TEXT PRIMARY KEY, usuario_id TEXT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  plano TEXT NOT NULL CHECK (plano IN ('start','pro','premium')),
  status TEXT NOT NULL DEFAULT 'ativa' CHECK (status IN ('pendente','ativa','cancelada','expirada')),
  tipo TEXT NOT NULL DEFAULT 'paga' CHECK (tipo IN ('trial','paga')),
  metodo TEXT, gateway TEXT, gateway_assinatura_id TEXT,
  inicio TEXT NOT NULL DEFAULT (datetime('now')), fim TEXT NOT NULL,
  proxima_cobranca TEXT, trial_ativado_em TEXT, cancelada_em TEXT,
  cancelamento_agendado INTEGER NOT NULL DEFAULT 0,
  criado_em TEXT NOT NULL DEFAULT (datetime('now')),
  atualizado_em TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO assinaturas_nova
  (id,usuario_id,plano,status,tipo,gateway,inicio,fim,cancelamento_agendado,criado_em,atualizado_em)
  SELECT id,usuario_id,plano,status,'paga',gateway,inicio,fim,cancelamento_agendado,criado_em,atualizado_em
  FROM assinaturas;
DROP TABLE assinaturas;
ALTER TABLE assinaturas_nova RENAME TO assinaturas;
CREATE INDEX IF NOT EXISTS idx_assinaturas_usuario ON assinaturas(usuario_id, status, fim);
CREATE INDEX IF NOT EXISTS idx_assinaturas_gateway ON assinaturas(gateway, gateway_assinatura_id);
PRAGMA foreign_keys = ON;
