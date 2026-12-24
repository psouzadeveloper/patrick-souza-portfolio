# CredTop Backend — produção Railway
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
## Pagamento opcional (Asaas, Efí, InfinitePay, Mercado Pago, PayPal)
Por dono: ADM e cada revendedor têm settings/cobranças isoladas; gerente/cobrador usam as do dono, mas **não editam nem testam** settings (só ADM/revendedor). Sem provedor padrão ativo, lembrete sai como antes, sem Pix.
- `GET /api/pix/settings` → 5 provedores (`asaas|efi|infinitepay|mercadopago|paypal`): `enabled,isDefault,environment,hasCredentials,publicFields` (handle/pixKey/payerEmail mascarados), `webhookUrl` por dono. Segredo nunca volta.
- `PUT /api/pix/settings/:provider` `{enabled,isDefault,environment:'production'|'sandbox',credentials:{...}}` — credencial vazia mantém a salva; `clearCredentials:true` apaga. Credenciais por provedor: Asaas `apiKey,webhookToken`; Efí `clientId,clientSecret,pixKey,certificateP12Base64,certificatePassword`; InfinitePay `handle,apiKey?`; Mercado Pago `accessToken,webhookSecret,payerEmail?` (e-mail do pagador se o contrato não tiver).
- `POST /api/pix/settings/:provider/test` — testa sem criar cobrança (Asaas `/myAccount`, MP `/users/me`, Efí OAuth). InfinitePay não tem endpoint de teste/consulta: retorna `ok:false,needsRealCharge:true` (só valida o formato do handle).
- `POST /api/pix/charges {contractId,provider?}` gera cobrança do **saldo atual** (com multa) no provedor indicado ou no padrão; pendente igual (contrato+valor+provedor, não expirada) é reutilizada. `GET /api/pix/charges?contractId=` lista; `POST /api/pix/charges/:id/refresh` consulta o provedor e credita se pago (InfinitePay não consulta por `order_nsu` sem `transaction_nsu/slug` — confirmação só pelo webhook).
- Lembrete (`POST /api/whatsapp/queue/generate` e `/api/whatsapp/render` kind `lembrete`): com padrão ativo, gera a cobrança e anexa bloco Pix (copia-e-cola ou link) + campo `pix{provider,qrPayload,qrImage,paymentUrl,amount,status}`; template pode usar `{pixInfo}` para posicionar o bloco. Sem config/falha: mensagem padrão sem Pix + `pixError` resumido; a fila não quebra.
- Webhooks públicos `POST /api/webhooks/pix/:provider/:ownerId` (URL em settings; cadastre no provedor): Asaas valida `asaas-access-token` se `webhookToken` configurado; MP valida `x-signature` HMAC se `webhookSecret` configurado e consulta o pagamento antes de creditar; Efí confirma via `GET /v2/cob/{txid}` (mTLS); InfinitePay (sem assinatura) confirma via `/payment_check` com `paid:true`. Evento duplicado é ignorado e o pagamento entra no contrato **uma vez** (`pagamentos[] origem:'pix-webhook',chargeId`), quitando se o saldo zerar.
- Segurança: credenciais AES-256-GCM no SQLite; chave de `CREDTOP_SECRET`/`PIX_CONFIG_KEY` ou arquivo `data/.pix-key` gerado com `0600` (incluir no backup e nunca trocar depois de salvar credenciais, senão elas ficam ilegíveis). Certificado Efí P12 vai criptografado e é usado como agente mTLS (`pfx`) em todas as chamadas Efí https.
- Limites honestos: InfinitePay devolve **link de checkout, sem QR/copia-e-cola** (a API não retorna QR); cobrança Pix é do saldo total atual (sem parcelamento Pix); bases podem ser sobrescritas só por env `PIX_ASAAS_BASE,PIX_MP_BASE,PIX_EFI_BASE,PIX_INFINITE_BASE` (mocks de teste).
## Pagamento identificado -> mensagem automática WhatsApp
- Ao confirmar pagamento via webhook ou `refresh`, o servidor credita **uma vez por cobrança**, atualiza `pagamentos[]`, saldo e status (`quitado` se zerar) e, na mesma transação, gera item determinístico `paymsg-<chargeId>` na fila (`type:'pagamento_api'`). Webhook repetido/outro evento da mesma cobrança não duplica crédito nem mensagem.
- Mensagem usa os templates editáveis `pagamento`, `pagamento_juros` ou `pagamento_quitado`, com valor pago, saldo restante e status. Só cliente com **opt-in** e telefone entra como `pendente`; sem opt-in fica `bloqueado_sem_optin`, sem link e sem envio.
- WhatsApp oficial Meta é opcional por dono (ADM/revendedor isolados): painel WhatsApp ou `PUT /api/whatsapp/settings` `{enabled,phoneNumberId,accessToken,templateName,templateLanguage,apiVersion}`; `GET` nunca devolve o token, `POST /api/whatsapp/settings/test` valida o número. Credenciais ficam criptografadas em repouso (entidade AES-256-GCM). Alternativa só para o ADM: env `WHATSAPP_PHONE_NUMBER_ID` + `WHATSAPP_ACCESS_TOKEN` (+ template/idioma/versão opcionais).
- Com oficial ativo, a mensagem de pagamento é enviada automaticamente após o crédito; status vira `enviado_oficial` com `providerMessageId`, ou `erro_oficial` com erro resumido para retry em `POST /api/whatsapp/queue/:id/send-official` (já enviado retorna `duplicate:true`, sem reenviar). Sem oficial, fica `pendente` para envio manual 1x1 pelo link `wa.me` no painel.
- Template Meta de pagamento (recomendado fora da janela de 24h) deve ter 4 variáveis no corpo: `{{1}}` nome, `{{2}}` nº do contrato, `{{3}}` valor pago, `{{4}}` saldo restante. Sem template configurado, envia texto livre — a Meta pode recusar fora da janela de atendimento.
- Fila WhatsApp é criptografada em repouso; `PATCH /api/whatsapp/queue/:id` só aceita `pendente|enviado_manual|cancelado`.
## WhatsApp Cloud API oficial completa (opção no painel, sem QR)
- Por dono (ADM e cada revenda com **número/WABA/token próprios**): painel WhatsApp ou `PUT /api/whatsapp/settings` `{enabled,phoneNumberId,wabaId,accessToken,appSecret,verifyToken,templates:{pagamento,lembrete,contrato,hoje,atrasado},templateLanguage,apiVersion}`. `GET` nunca devolve Access Token/App Secret (só `hasAccessToken/hasAppSecret`); Verify Token volta só para ADM/revenda. Tudo criptografado em repouso (AES-256-GCM). Env alternativa só ADM: `WHATSAPP_WABA_ID,WHATSAPP_APP_SECRET,WHATSAPP_VERIFY_TOKEN` (+ as já existentes).
- Webhook por dono: `GET/POST /api/webhooks/whatsapp/<ownerId>` (URL pronta no painel). GET valida `hub.verify_token` e devolve `hub.challenge`; POST exige assinatura `X-Hub-Signature-256` HMAC-SHA256 do corpo cru com o App Secret (sem App Secret ou assinatura errada = 403). No app Meta, assinar o campo `messages`.
- Status da Meta (`sent/delivered/read/failed`) atualiza o item da fila (`deliveryStatus/deliveredAt/readAt/lastError`), idempotente por evento. Mensagens recebidas vão para `GET /api/whatsapp/inbox`; resposta **SAIR/PARAR/CANCELAR** desliga o opt-in de contratos/cliente, bloqueia itens pendentes da fila e vale para contratos futuros daquele telefone.
- Templates por tipo (4 variáveis: nome, contrato, valor, saldo/vencimento): pagamento, lembrete, contrato criado e vence hoje. `GET /api/whatsapp/meta-templates` lista os da WABA; `POST /api/whatsapp/meta-templates/create` cria os 4 Utility sugeridos (`credtop_pagamento_confirmado`, `credtop_lembrete_vencimento`, `credtop_contrato_criado`, `credtop_vencimento_hoje`) e salva os nomes — aprovação é da Meta, nada é garantido.
- Contrato novo com opt-in gera confirmação na fila (`conf-<contractId>`) e, com oficial ativo, envia automaticamente com o template de contrato. Lembretes da fila usam template lembrete/hoje conforme o vencimento.
- Sem credenciais Meta: continua o envio manual 1x1 `wa.me` com opt-in + avisos por e-mail. **Nunca** QR/aparelho conectado (Evolution/Baileys/whatsapp-web.js fora do CredTop).
## Backup
`./scripts/backup.sh` (tar data/ SQLite+uploads). Agendar cron diário na VM.
## Segurança
Senha scrypt, sessão cookie HttpOnly, token só hash SHA-256 no banco, upload jpg/png/webp/pdf até 8MB, arquivo nome aleatório, download só dono ADM/revendedor.
Postgres: trocar camada entities/users se escalar; SQLite basta Oracle free 1 VM.

## Produção e limites Railway
- Site/painel: GitHub Pages. API: Railway, volume persistente em `/app/data` (SQLite + uploads + chave de criptografia).
- Trial/Free têm crédito e volume limitados e o serviço pode dormir; monitore uso, volume e logs. Para operação comercial contínua, migrar para plano pago ou VM antes de esgotar crédito/volume.
- Backup: copiar periodicamente todo `/app/data` para fora do Railway e testar restauração. Sem backup externo, perda do volume significa perda de banco/documentos.
- WhatsApp automático oficial exige credenciais Meta; sem elas, envio é manual 1x1 com opt-in.
- Taxas: servidor bloqueia CET acima de 12%/ano e multa de mora acima de 2%.

## Avisos por e-mail (SMTP) + lembrete manual WhatsApp
- Sem conexão WhatsApp por QR. Lembrete ao cliente é manual: botão no contrato/fila abre `wa.me` com a mensagem renderizada (opt-in).
- Eventos por e-mail para ADM/revenda + gerente/cobrador do painel (e-mails cadastrados): cliente a vencer (hoje/amanhã), cliente vencido, contrato novo, lembrete de vencimento e cliente cadastrado.
- Config por dono no painel (Configurações → SMTP) ou `PUT /api/email/settings` `{enabled,host,port,secure,username,password,fromEmail,fromName,notifyEmail}`; senha nunca volta na API e fica criptografada em repouso. Alternativa só ADM: env `SMTP_HOST,SMTP_PORT,SMTP_SECURE,SMTP_USER,SMTP_PASS,SMTP_FROM,ADMIN_EMAIL`.
- Fila `GET /api/email/queue` criptografada e idempotente (mesmo evento/dia/destinatário não duplica); `POST /api/email/queue/generate` verifica vencimentos (também roda de hora em hora no servidor); `POST /api/email/queue/:id/send` reenvia pendente/erro sem duplicar enviado; `POST /api/email/settings/test` envia teste.
- Sem SMTP configurado, avisos ficam `pendente_sem_smtp`; sem e-mail cadastrado, `sem_email` — nada é inventado/enviado.
