# Análise dos 3 repositórios (25/12/2026)

Estudo de arquitetura/licença apenas — nenhum código copiado para o PlayChat.

## 1. diwennee/openreply — MIT
- Alternativa open-source ao ManyChat focada em Instagram comentário→DM.
- Stack: Next.js/React, Prisma+PostgreSQL, BullMQ/Redis (fila+worker separado), Auth.js magic-link, Tailwind.
- Ideias aproveitadas (conceito): webhook → match de campanha → fila → worker envia; resposta pública opcional; gatilho DM/story; links rastreados com CTR; follow-gate; rate-limit por conta (fila o excedente); workspaces/papéis; inbox na janela 24h; log de cada envio/pulo/falha; filtrar comentário próprio.
- Custo/risco: exige Postgres+Redis+worker sempre ligado; provedor pago opcional (Zernio) ou app Meta próprio com review.

## 2. paulmil11/manychat-lite-cloudflare — MIT
- Starter enxuto: 1 Cloudflare Worker + D1, zero dependências runtime.
- Ideias aproveitadas: `DRY_RUN=true` por padrão (simula antes de enviar); dedupe de evento antes de processar; match estrito (keyword quase sozinha); assinatura do webhook validada; token criptografado + renovação automática; dashboard com enviados/erros/retry; starters/story/links ig.me; testes com mock da Meta.
- Custo/risco: single-account (SaaS exige multi-tenant/OAuth/billing); limites do plano Cloudflare.

## 3. ChatbotXIO/ChatbotX — Community MIT; Enterprise licença comercial
- Plataforma omnichannel completa (monorepo pnpm/Turborepo): builder Next.js, worker, realtime; Postgres+pgvector, Redis/BullMQ, storage S3-compatível, Docker.
- Ideias aproveitadas (roadmap): canais como integrações separadas; flow builder com versões draft/publish e import/export; inbox com handover humano; CRM tags/campos; sequências/broadcast só com template/opt-in; agendamento de posts; analytics/logs de erro; papéis/permissões.
- Custo/risco: pesado para nosso estágio; features enterprise NÃO são MIT — não usar/copiar; IA BYOK exige chave/custo do dono.

## Decisão PlayChat
Começar leve (painel piloto + núcleo zero-dep testável), fila/dedupe/dry-run desde já, canais oficiais isolados em adaptadores, e crescer para servidor+worker (Oracle/Cloudflare) só com aprovação e tokens do Patrick.
