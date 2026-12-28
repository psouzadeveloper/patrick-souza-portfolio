-- VendeTudo — Schema D1 (SQLite) — Cloudflare Pages grátis
-- Aplicar: wrangler d1 execute vendetudo-db --remote --file=db/schema.sql
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS usuarios (
  id TEXT PRIMARY KEY,
  nome TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  senha_hash TEXT NOT NULL,          -- PBKDF2-SHA256 salt:hash, nunca texto puro
  papel TEXT NOT NULL DEFAULT 'cliente' CHECK (papel IN ('cliente','adm')),
  totp_secret TEXT,                  -- 2FA (opcional, cifrar em produção)
  ativo INTEGER NOT NULL DEFAULT 1,
  criado_em TEXT NOT NULL DEFAULT (datetime('now')),
  ultimo_login TEXT
);

CREATE TABLE IF NOT EXISTS negocios (
  id TEXT PRIMARY KEY,
  dono_id TEXT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  nicho TEXT,
  cidade TEXT,
  slug TEXT UNIQUE,                  -- vendetudo.site/loja/<slug>
  whatsapp TEXT,
  plano TEXT NOT NULL DEFAULT 'trial' CHECK (plano IN ('trial','start','pro','premium','pausado')),
  criado_em TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS produtos (
  id TEXT PRIMARY KEY,
  negocio_id TEXT NOT NULL REFERENCES negocios(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  codigo_barras TEXT,
  categoria TEXT,
  descricao TEXT,
  especificacoes TEXT,
  preco_centavos INTEGER NOT NULL DEFAULT 0,
  custo_centavos INTEGER NOT NULL DEFAULT 0,
  estoque INTEGER NOT NULL DEFAULT 0,
  estoque_minimo INTEGER NOT NULL DEFAULT 0,
  foto_url TEXT,
  ativo INTEGER NOT NULL DEFAULT 1,
  criado_em TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (negocio_id, codigo_barras)
);

CREATE TABLE IF NOT EXISTS estoque_movimentos (
  id TEXT PRIMARY KEY,
  negocio_id TEXT NOT NULL REFERENCES negocios(id) ON DELETE CASCADE,
  produto_id TEXT NOT NULL REFERENCES produtos(id) ON DELETE CASCADE,
  tipo TEXT NOT NULL CHECK (tipo IN ('entrada','saida','ajuste','venda','inventario')),
  quantidade INTEGER NOT NULL,
  motivo TEXT,
  criado_em TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS vendas (
  id TEXT PRIMARY KEY,
  negocio_id TEXT NOT NULL REFERENCES negocios(id) ON DELETE CASCADE,
  itens_json TEXT NOT NULL DEFAULT '[]',
  total_centavos INTEGER NOT NULL DEFAULT 0,
  desconto_centavos INTEGER NOT NULL DEFAULT 0,
  forma_pagamento TEXT CHECK (forma_pagamento IN ('pix','cartao','dinheiro')),
  nota_tipo TEXT CHECK (nota_tipo IN ('nfce','nfe')),
  nota_status TEXT CHECK (nota_status IN ('pendente','autorizada','cancelada')),
  criado_em TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY,
  negocio_id TEXT NOT NULL REFERENCES negocios(id) ON DELETE CASCADE,
  nome TEXT, empresa TEXT, cidade TEXT, whatsapp TEXT, interesse TEXT,
  origem TEXT, campanha TEXT, custo_centavos INTEGER DEFAULT 0,
  valor_centavos INTEGER DEFAULT 0, responsavel TEXT,
  etapa TEXT NOT NULL DEFAULT 'novo',
  criado_em TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS equipe (
  id TEXT PRIMARY KEY,
  negocio_id TEXT NOT NULL REFERENCES negocios(id) ON DELETE CASCADE,
  nome TEXT NOT NULL, contato TEXT, cargo TEXT,
  permissoes_json TEXT NOT NULL DEFAULT '[]',
  ativo INTEGER NOT NULL DEFAULT 1,
  criado_em TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tarefas (
  id TEXT PRIMARY KEY,
  negocio_id TEXT NOT NULL REFERENCES negocios(id) ON DELETE CASCADE,
  titulo TEXT NOT NULL, responsavel TEXT, prazo TEXT,
  prioridade TEXT DEFAULT 'media',
  status TEXT NOT NULL DEFAULT 'a_fazer' CHECK (status IN ('a_fazer','fazendo','concluida')),
  criado_em TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS chat_mensagens (
  id TEXT PRIMARY KEY,
  negocio_id TEXT NOT NULL REFERENCES negocios(id) ON DELETE CASCADE,
  canal TEXT NOT NULL DEFAULT 'geral',
  autor TEXT NOT NULL, texto TEXT NOT NULL,
  criado_em TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS dados_kv (
  negocio_id TEXT NOT NULL REFERENCES negocios(id) ON DELETE CASCADE,
  chave TEXT NOT NULL, valor_json TEXT NOT NULL,
  atualizado_em TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (negocio_id, chave)
);

CREATE TABLE IF NOT EXISTS logs (
  id TEXT PRIMARY KEY,
  usuario_id TEXT, acao TEXT NOT NULL, ip TEXT, detalhe TEXT,
  criado_em TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS recuperacao (
  token_hash TEXT PRIMARY KEY,       -- só hash do token, uso único
  usuario_id TEXT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  expira_em TEXT NOT NULL,
  usado INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_produtos_negocio ON produtos(negocio_id);
CREATE INDEX IF NOT EXISTS idx_vendas_negocio ON vendas(negocio_id, criado_em);
CREATE INDEX IF NOT EXISTS idx_leads_negocio ON leads(negocio_id, etapa);
CREATE INDEX IF NOT EXISTS idx_logs_criado ON logs(criado_em);
