-- ProspectaAI — migração pagamentos (rodar no D1 já publicado; seguro repetir)
-- Pagamentos automáticos: checkout Pix/cartão, webhook libera 30 dias do plano.
CREATE TABLE IF NOT EXISTS assinaturas (
  id TEXT PRIMARY KEY, usuario_id TEXT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  plano TEXT NOT NULL CHECK (plano IN ('start','pro','premium')),
  status TEXT NOT NULL DEFAULT 'ativa' CHECK (status IN ('ativa','cancelada','expirada')),
  gateway TEXT, inicio TEXT NOT NULL DEFAULT (datetime('now')), fim TEXT NOT NULL,
  cancelamento_agendado INTEGER NOT NULL DEFAULT 0,
  criado_em TEXT NOT NULL DEFAULT (datetime('now')),
  atualizado_em TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS pagamentos (
  id TEXT PRIMARY KEY, usuario_id TEXT NOT NULL, assinatura_id TEXT,
  plano TEXT NOT NULL, valor_centavos INTEGER NOT NULL DEFAULT 0,
  metodo TEXT, gateway TEXT, gateway_id TEXT, checkout_url TEXT,
  status TEXT NOT NULL DEFAULT 'pendente'
    CHECK (status IN ('pendente','pago','recusado','expirado','reembolsado')),
  expira_em TEXT, pago_em TEXT,
  criado_em TEXT NOT NULL DEFAULT (datetime('now')),
  atualizado_em TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS webhook_eventos (
  id TEXT PRIMARY KEY, gateway TEXT NOT NULL, evento_id TEXT NOT NULL, tipo TEXT,
  criado_em TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (gateway, evento_id)
);
CREATE INDEX IF NOT EXISTS idx_assinaturas_usuario ON assinaturas(usuario_id, status, fim);
CREATE INDEX IF NOT EXISTS idx_pagamentos_usuario ON pagamentos(usuario_id, criado_em);
CREATE INDEX IF NOT EXISTS idx_pagamentos_gateway ON pagamentos(gateway, gateway_id);
