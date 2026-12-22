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
- **WhatsApp Business Cloud API oficial**: botão **API 📲** no cliente (ou **Notificar vencendo/vencidos** no dashboard/menu WhatsApp API) envia direto pelo painel, sem abrir o WhatsApp — ver seção própria abaixo.
- **Renovar**: botão "+30d" (ou dias personalizados na ficha do cliente) a partir do vencimento ou de hoje, o que for maior.
- **Dados**: SQLite local em `gerenciador.db` (faça backup desse arquivo). Nada sai da máquina.

## Limites honestos
- Sem as credenciais da Cloud API, o envio é pelo link `wa.me` (abre a conversa pronta; quem aperta "enviar" é você) e o botão API roda em **MOCK**. Com token + Phone Number ID + template aprovado, o botão API envia de verdade pela Meta.
- Roda local (127.0.0.1). Para acessar de fora/celular, precisa hospedar com HTTPS (ex.: VPS) — não publicado ainda, aguardando aprovação.
- Não renova nem cobra nada sozinho; é controle + lembrete.

## Mercado Pago Pix + renovação automática
- Botão **Cobrar Pix** no cliente gera cobrança Pix (copia-e-cola + QR Code) e abre mensagem de WhatsApp pronta com o código e o link público `/p/<token>` (página com QR + botão copiar). Variáveis novas nas mensagens: `{pix}` e `{link_pagamento}`; modelo "Cobrança Pix (vencimento)" editável.
- **Webhook** `POST /webhook/mercadopago`: valida assinatura `x-signature` (HMAC) quando `MP_WEBHOOK_SECRET` está definido, consulta o pagamento na API do Mercado Pago, e se `approved` renova o cliente automaticamente (dias configuráveis por cliente, uma única vez por pagamento) e gera aviso "Pagamento confirmado" no dashboard com botão para enviar no WhatsApp.
- **Config segura (sem credenciais no código/banco):** variáveis de ambiente `MP_ACCESS_TOKEN`, `MP_WEBHOOK_SECRET`, `PUBLIC_BASE_URL` (domínio HTTPS público p/ webhook e link do cliente). Veja `.env.example`. Sem token, roda em **MOCK** (cobrança de teste, sem dinheiro real).
- Para produção: hospedar com HTTPS, cadastrar webhook no painel Mercado Pago apontando para `PUBLIC_BASE_URL/webhook/mercadopago`, e preencher e-mail do cliente.
- A cobrança Pix continua abrindo o `wa.me` com copia-e-cola + link; a notificação de vencimento já pode ir direto pela Cloud API (abaixo).

## WhatsApp Business Cloud API oficial (Meta)
- **Menu WhatsApp API**: mostra estado (MOCK/conectada), template, webhook e as últimas notificações com status.
- **Enviar**: botão **API 📲** no cliente, card na tela "Lembrar", ou **Notificar vencendo/vencidos** (dashboard/menu) para todos vencidos ou vencendo em até 7 dias. Conversa iniciada pela empresa usa **template aprovado** (`type: template`), como a Meta exige fora da janela de 24h.
- **Anti-duplicado/custo**: mesmo cliente + mesmo vencimento + mesmo template já aceito/enviado/entregue/lido não reenvia (o lote pula); reenvio só pelo botão "Reenviar mesmo já avisado".
- **Webhook** `GET/POST /webhook/whatsapp`: GET responde o `hub.challenge` se `WHATSAPP_VERIFY_TOKEN` confere; POST valida `X-Hub-Signature-256` com `WHATSAPP_APP_SECRET` e atualiza status **sent/delivered/read/failed** pelo `wamid`. Cliente que responder **PARAR** entra em opt-out (não recebe mais); **VOLTAR** reativa. Também há checkbox de opt-out na ficha do cliente.
- **Config segura (sem credenciais reais no código/banco/backup/navegador):** só variáveis de ambiente no servidor — `WHATSAPP_ACCESS_TOKEN` (token permanente de system user), `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_TEMPLATE_NAME`, `WHATSAPP_TEMPLATE_LANGUAGE`, `WHATSAPP_TEMPLATE_PARAMETERS`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_API_VERSION`. Veja `.env.example`. Sem token/Phone ID, roda em **MOCK** (registra `wamid.mock-…`, nada sai).
- **Template para aprovar na Meta** (categoria Utility, idioma pt_BR, nome padrão `lembrete_vencimento_grupo_play`), corpo sugerido:
  > Olá, {{1}}! Passando para lembrar que seu plano {{2}} vence em {{3}}. Valor: {{4}} ({{5}}). Para renovar, responda esta mensagem. Se não quiser mais receber lembretes, responda PARAR. — Grupo Play
  Parâmetros padrão nesta ordem: `nome,plano,vencimento,valor,dias`. Se o template aprovado tiver outra ordem/sem variáveis, ajuste `WHATSAPP_TEMPLATE_PARAMETERS` (use `none` p/ template sem variáveis, ex.: `hello_world`).
- **Para produção (passos do Patrick na Meta):** criar app com caso de uso WhatsApp + conta WhatsApp Business, registrar número dedicado (não pode estar ativo no app comum), gerar token permanente de system user com `whatsapp_business_messaging`, aprovar o template, hospedar o painel com HTTPS, definir as variáveis acima e cadastrar o webhook `PUBLIC_BASE_URL/webhook/whatsapp` assinando o campo **messages**. A Meta cobra por mensagem de template entregue (categoria/país) e impõe limites de envio por qualidade do número.
- O piloto estático no GitHub Pages **não** guarda token nem chama a API (seria público/inseguro): o envio real é neste backend hospedado.

## Automação WhatsApp (autoresponder oficial 1x1)
- **Menu 🤖 Automação WhatsApp**: liga/desliga o autoresponder, edita boas-vindas, fallback, mensagem fora do horário, dias/horário comercial, cooldown e teto diário por contato.
- **Fluxo por palavras-chave**: regras editáveis com correspondência *contém/exata/começa com*, prioridade, etapa em que vale e próxima etapa. Fluxo padrão: `oi/menu` → `1/planos`, `2/renovar/Pix`, `3/suporte` (pausa o robô para atendimento humano até responder `menu`) e `vencimento`. Variáveis: `{nome} {plano} {valor} {vencimento} {dias}`.
- **Quem recebe**: qualquer pessoa que mandar mensagem para o número oficial conectado — cliente cadastrado ou contato novo — sempre em conversa **individual 1x1** pela Cloud API, respondendo dentro da janela aberta pela própria pessoa. Não lê grupos, não extrai números de grupos/contatos e não usa WhatsApp Web/biblioteca não oficial.
- **Opt-out**: `PARAR` (também stop/sair/cancelar/descadastrar) registra opt-out sem responder e bloqueia novas automações/marketing; `VOLTAR` reativa e confirma. Webhook repetido com o mesmo `wamid` não responde de novo.
- **Anti-spam/custo**: cooldown da mesma ação/regra, teto de respostas por contato/dia, histórico com status sent/delivered/read/failed pelo webhook e simulador no painel. Em **MOCK**, o simulador registra a resposta de teste sem enviar; com API real, ele mostra só prévia.
- **Horário**: fuso por `WHATSAPP_AUTOMATION_TIMEZONE` (padrão `America/Sao_Paulo`); fora dos dias/horário configurados, responde a mensagem de fora do horário (se ligada).
- Configuração/regras/contatos/eventos entram no backup JSON/Telegram, sem tokens. Para valer, o backend precisa estar hospedado com HTTPS e o webhook da Meta assinando **messages**.

## Marketing em massa (imagem/vídeo + texto)
- **Badge de conexão**: o topo do painel mostra **🟢 WHATSAPP CONECTADO** só com login + WhatsApp conectado; sem login, aguardando escaneamento ou desconectado mostra **🔴 WHATSAPP DESCONECTADO**.
- **Menu 🚀 Marketing** (opção visível no menu do painel): criar campanha **🖼️ imagem + texto** ou **🎬 vídeo + texto** (URL pública HTTPS da mídia ou `media_id` da Meta), texto da oferta, template, público e teto do disparo; prévia da mídia/texto e botão **Disparar** com contadores aceitos/enviados/entregues/lidos/falhas (status pelo mesmo webhook).
- **Como a Meta recebe**: template categoria **MARKETING** aprovado, header de imagem/vídeo + corpo. Template sugerido (nome padrão `marketing_grupo_play`, pt_BR): header imagem ou vídeo; corpo `Olá, {{1}}! {{2}} Para não receber mais ofertas, responda PARAR.` Parâmetros padrão `nome,texto` (`WHATSAPP_MARKETING_TEMPLATE_PARAMETERS`). Imagem JPG/PNG até 5 MB; vídeo MP4 até 16 MB (limites da Meta) hospedados em URL pública HTTPS.
- **Opt-in obrigatório**: só entra cliente com **“Aceitou receber marketing”** marcado na ficha (com data do consentimento) e sem opt-out. Sem opt-in nunca recebe, mesmo no público “todos”. Quem responder **PARAR** sai (opt-out + opt-in removido); **VOLTAR** reativa.
- **Limites de segurança** (variáveis de ambiente): teto diário `WHATSAPP_MARKETING_DAILY_LIMIT` (padrão 250, alinhado ao limite inicial da Meta p/ número não verificado), teto por disparo `WHATSAPP_MARKETING_BATCH_LIMIT` (100), frequência mínima por cliente `WHATSAPP_MARKETING_FREQUENCY_DAYS` (7 dias entre campanhas), pausa entre envios `WHATSAPP_MARKETING_DELAY_SECONDS` (1s) e nunca repetir a mesma campanha p/ o mesmo cliente. Públicos: todos com opt-in, vencendo em 7 dias, vencidos ou em dia.
- Marketing é cobrado pela Meta por mensagem entregue e excesso de bloqueio/denúncia derruba a qualidade do número (template pode ser pausado) — por isso opt-in + limites. Sem credenciais, o disparo roda em **MOCK** e só registra.

## Backup
- **Login estilo painel**: card central com a logo oficial **GESTOR PLAY** (também no topo do painel e como favicon), fundo gradiente, campos Usuário/Senha e botão em destaque (visual original, inspirado em painéis de revenda — sem copiar código/marca de terceiros).
- **ℹ️ Informações**: aba no menu com o passo a passo completo do bot Telegram (criar no @BotFather, token, /start, descobrir chat_id, configurar, enviar, restaurar e problemas comuns).
- **✈️ Via bot Telegram**: menu **Backup** → **Enviar backup para o Telegram** manda o JSON (clientes/mensagens/pagamentos/marketing, sem senha/sessões/segredos) como documento ao chat configurado; **Restaurar do Telegram** baixa o último JSON desse chat (ou um `file_id` informado) e restaura, com opção substituir tudo. Configuração segura só por ambiente: `TELEGRAM_BOT_TOKEN` (token do @BotFather) + `TELEGRAM_CHAT_ID` — nunca no código/banco/backup/navegador. Passos: criar bot no @BotFather, enviar /start ao bot (ou adicionar ao grupo), descobrir o `chat_id`, definir as variáveis e reiniciar. Para restaurar o último, o bot não pode ter webhook ativo (o painel lê mensagens recentes via getUpdates, só do chat configurado). Sem token/chat roda em **MOCK**.
- Menu **Backup**: exportar JSON (clientes, mensagens, pagamentos e notificações WhatsApp/status — sem senha/sessões/segredos) e importar colando o JSON (opção substituir tudo).

## Teste
```bash
python3 test_telegram_backup.py  # backup Telegram mock: enviar + restaurar
python3 test_panel_badge.py  # badge CONECTADO/DESCONECTADO + menu Marketing
python3 test_mock.py   # Pix mock + webhook + renovação idempotente + backup
python3 test_login_lock.py  # 8 falhas -> IP bloqueado 30 min
python3 test_password_reset.py  # cadastro e-mail + Conta + esqueci-senha
python3 test_whatsapp.py  # template mock + dedupe/lote + webhook status/opt-out
python3 test_automation.py  # autoresponder 1x1 + regras/horário/cooldown/opt-out/backup
python3 test_marketing.py  # imagem/vídeo+texto + opt-in + tetos/frequência
```

## Conectar WhatsApp por QR
- Menu **WhatsApp API → Conectar WhatsApp por QR**: mostra status (**Desconectado / Aguardando escaneamento / Conectado / QR expirado**), QR/código visual da sessão segura do painel (expira em `WHATSAPP_CONNECTION_TTL_MINUTES`, padrão 10 min), botão **Gerar novo QR**, polling de status e **Desconectar**.
- **Como escaneia de verdade:** o QR escaneável oficial é exibido pela **Meta** no fluxo **Embedded Signup/coexistência** do WhatsApp Business. Com `WHATSAPP_EMBEDDED_SIGNUP_APP_ID` + `WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID` configurados no servidor, o painel mostra **“Abrir conexão oficial Meta e escanear QR”**; o callback volta para `POST /whatsapp/conectar/callback`, é validado no servidor e o status vira **Conectado**.
- **Segurança:** sessão de conexão guardada só como hash, com expiração e invalidação da anterior; login + CSRF em gerar/desconectar/callback; nenhum access token é salvo no banco/backup/navegador. Token permanente + Phone Number ID no ambiente também aparecem como **Conectado (Cloud API)**.
- **Sem biblioteca não oficial:** não usamos WhatsApp Web/Baileys etc. (risco de banimento e sessão do aparelho). Sem app Meta configurado, o QR do painel é placeholder de integração e o status fica **Aguardando configuração Meta** — ele não conecta o WhatsApp comum. `WHATSAPP_CONNECTION_MOCK=1` só para teste local (botão simular escaneamento).
- Teste: `python3 test_whatsapp_connection.py` (gerar QR → aguardando → conectado mock → desconectado).
