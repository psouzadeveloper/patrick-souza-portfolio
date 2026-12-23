# CredTop Backend (Oracle)
Node 22 stdlib only, SQLite (`node:sqlite`), zero dependências.
## Rodar local
`node server.js` → http://localhost:3000/adm.html — sem `ADMIN_PASSWORD` e sem ADM no banco, o primeiro acesso mostra a tela de criar o ADM `patrick.adm` (senha definida uma vez; depois o setup é bloqueado). Com `ADMIN_PASSWORD` definida, o ADM é semeado na inicialização.
## Oracle + DuckDNS + HTTPS
1. Criar conta Oracle Cloud Free (Patrick: dados/cartão verificação, região Brazil East São Paulo).
2. VM Always Free Ubuntu, liberar portas 80/443 (Security List + firewall).
3. DuckDNS: criar `credtop.duckdns.org` apontando IP público VM.
4. Copiar pasta para VM, `cp .env.example .env`, editar ADMIN_PASSWORD e DOMAIN.
5. `./scripts/deploy-oracle.sh`, depois `docker compose up -d --build`.
6. Testar outro celular: ADM gera link Documentos → WhatsApp → cliente envia → ADM analisa.
## API
Auth login/logout/me, reseller-register token, tokens docs/convite, docs/:token uso único, resellers aprovar/bloquear/renovar/plano, users, clients/contracts/expenses CRUD isolado, reports/summary, whatsapp templates/queue opt-in.
Planos: grátis 4, básico 40 R$44,90, profissional 100 R$89,90, empresarial ilimitado R$159,90.
## Backup
`./scripts/backup.sh` (tar data/ SQLite+uploads). Agendar cron diário na VM.
## Segurança
Senha scrypt, sessão cookie HttpOnly, token só hash SHA-256 no banco, upload jpg/png/webp/pdf até 8MB, arquivo nome aleatório, download só dono ADM/revendedor.
Postgres: trocar camada entities/users se escalar; SQLite basta Oracle free 1 VM.
