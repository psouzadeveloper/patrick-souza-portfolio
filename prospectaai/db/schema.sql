-- ProspectaAI — D1 (SQLite). Aplicar: wrangler d1 execute prospectaai-db --remote --file=db/schema.sql
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS usuarios (
  id TEXT PRIMARY KEY, nome TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
  senha_hash TEXT NOT NULL, empresa TEXT, nicho TEXT,
  papel TEXT NOT NULL DEFAULT 'cliente' CHECK (papel IN ('cliente','adm')),
  plano TEXT NOT NULL DEFAULT 'trial' CHECK (plano IN ('trial','start','pro','premium','pausado')),
  ativo INTEGER NOT NULL DEFAULT 1,
  criado_em TEXT NOT NULL DEFAULT (datetime('now')), ultimo_login TEXT
);
CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY, dono_id TEXT NOT NULL,
  nome TEXT, empresa TEXT, nicho TEXT, cidade TEXT, estado TEXT,
  telefone TEXT, email TEXT, site TEXT, instagram TEXT, facebook TEXT,
  endereco TEXT, origem TEXT, score INTEGER DEFAULT 0,
  etapa TEXT NOT NULL DEFAULT 'novo', observacao TEXT,
  criado_em TEXT NOT NULL DEFAULT (datetime('now')),
  atualizado_em TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS logs (
  id TEXT PRIMARY KEY, usuario_id TEXT, acao TEXT NOT NULL, ip TEXT, detalhe TEXT,
  criado_em TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS recuperacao (
  token_hash TEXT PRIMARY KEY, usuario_id TEXT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  expira_em TEXT NOT NULL, usado INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS lead_eventos (
  id TEXT PRIMARY KEY, lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  dono_id TEXT NOT NULL, tipo TEXT NOT NULL, detalhe TEXT,
  criado_em TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_leads_dono ON leads(dono_id, etapa);
CREATE INDEX IF NOT EXISTS idx_lead_eventos ON lead_eventos(lead_id, criado_em);
CREATE INDEX IF NOT EXISTS idx_logs_criado ON logs(criado_em);
