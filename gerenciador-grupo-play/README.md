# Gerenciador Grupo Play

Sistema local de gerenciamento de clientes com lembrete de vencimento no WhatsApp.

## Como usar
```bash
python3 ~/workspace/projects/gerenciador-grupo-play/app.py
```
Abra http://127.0.0.1:8770 — no primeiro acesso você cria o usuário/senha de administrador.
Para parar: Ctrl+C no terminal. Porta diferente: `PORT=9000 python3 app.py`.

## O que tem
- **Login seguro**: senha guardada com hash PBKDF2 (nunca em texto), sessão com cookie HttpOnly + proteção CSRF. Sem login, nenhuma página abre.
- **Cadastro e recuperação**: primeiro acesso cadastra usuário + e-mail; menu **Conta** troca o e-mail (confirmando a senha atual); **Esqueci minha senha** envia link de redefinição (token com hash, uso único, expira em 60 min) para o e-mail cadastrado. Envio real exige SMTP configurado (`SMTP_HOST/PORT/USER/PASSWORD/FROM`, ver `.env.example`) e `PUBLIC_BASE_URL` HTTPS.
- **Bloqueio por IP**: após **8 tentativas erradas**, o IP fica bloqueado por **30 minutos** (nem a senha correta entra nesse período; login certo antes disso zera o contador). Configurável por `LOGIN_MAX_FAILURES` e `LOGIN_LOCK_SECONDS`. Atrás de proxy próprio, defina `TRUST_PROXY=1` para usar o `X-Forwarded-For`; sem isso o header é ignorado (não dá para forjar e fugir do bloqueio).
- **Clientes**: nome, WhatsApp (com DDD), plano, valor, vencimento e observações. Busca e filtro (todos / vencendo em 7 dias / vencidos).
- **Dashboard**: total de clientes, vencidos, vencem hoje, vencem em 7 dias, valor mensal somado e lista de quem precisa de atenção.
- **Mensagens personalizáveis**: 3 modelos editáveis (lembrete, vencido, boas-vindas) com variáveis `{nome} {plano} {valor} {vencimento} {dias}`.
- **Enviar lembrete**: botão "Lembrar 💬" → escolhe a mensagem → abre o WhatsApp (`wa.me`) já com o texto pronto; é só apertar enviar no WhatsApp. Número sem código do país ganha o `55` automático.
- **Renovar**: botão "+30d" (ou dias personalizados na ficha do cliente) a partir do vencimento ou de hoje, o que for maior.
- **Dados**: SQLite local em `gerenciador.db` (faça backup desse arquivo). Nada sai da máquina.

## Limites honestos
- O envio é pelo link oficial do WhatsApp (wa.me): abre a conversa com a mensagem pronta, mas quem aperta "enviar" é você. Envio 100% automático exigiria WhatsApp Business API oficial (conta Meta, número dedicado, custo por conversa e aprovação de modelos).
- Roda local (127.0.0.1). Para acessar de fora/celular, precisa hospedar com HTTPS (ex.: VPS) — não publicado ainda, aguardando aprovação.
- Não renova nem cobra nada sozinho; é controle + lembrete.

## Mercado Pago Pix + renovação automática
- Botão **Cobrar Pix** no cliente gera cobrança Pix (copia-e-cola + QR Code) e abre mensagem de WhatsApp pronta com o código e o link público `/p/<token>` (página com QR + botão copiar). Variáveis novas nas mensagens: `{pix}` e `{link_pagamento}`; modelo "Cobrança Pix (vencimento)" editável.
- **Webhook** `POST /webhook/mercadopago`: valida assinatura `x-signature` (HMAC) quando `MP_WEBHOOK_SECRET` está definido, consulta o pagamento na API do Mercado Pago, e se `approved` renova o cliente automaticamente (dias configuráveis por cliente, uma única vez por pagamento) e gera aviso "Pagamento confirmado" no dashboard com botão para enviar no WhatsApp.
- **Config segura (sem credenciais no código/banco):** variáveis de ambiente `MP_ACCESS_TOKEN`, `MP_WEBHOOK_SECRET`, `PUBLIC_BASE_URL` (domínio HTTPS público p/ webhook e link do cliente). Veja `.env.example`. Sem token, roda em **MOCK** (cobrança de teste, sem dinheiro real).
- Para produção: hospedar com HTTPS, cadastrar webhook no painel Mercado Pago apontando para `PUBLIC_BASE_URL/webhook/mercadopago`, e preencher e-mail do cliente.
- Limite: WhatsApp continua via link `wa.me` (1 clique p/ enviar); envio 100% automático exige WhatsApp Business API oficial.

## Backup
- Menu **Backup**: exportar JSON (clientes, mensagens, pagamentos — sem senha/sessões) e importar colando o JSON (opção substituir tudo).

## Teste
```bash
python3 test_mock.py   # Pix mock + webhook + renovação idempotente + backup
python3 test_login_lock.py  # 8 falhas -> IP bloqueado 30 min
python3 test_password_reset.py  # cadastro e-mail + Conta + esqueci-senha
```
