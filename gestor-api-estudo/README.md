# Gestor — estudo de conector API genérico

Estudo de como um painel se conecta a um servidor por API, **sem IPTV e sem
credenciais reais**. O mesmo estudo está na aba **🖥️ Servidor** do Gestor Play
(mock dentro do navegador); aqui fica a versão servidor de verdade para rodar local.

## Como funciona (o script, em 4 passos)
1. **Auth por token** — o conector faz `POST /auth/token` com `client_id`/`client_secret`
   (fictícios: `gestor-demo` / `demo-secret`) e recebe um token Bearer com validade de 15 min.
2. **Chamadas autenticadas** — toda rota de clientes exige `Authorization: Bearer <token>`;
   sem token ou expirado = `401 unauthorized`.
3. **CRUD de clientes** — `GET/POST /clients`, `PUT/DELETE /clients/:id`.
4. **Sync offline** — sem conexão, criar/editar/excluir entra numa fila local;
   ao voltar, `POST /sync` envia as mudanças e recebe o estado atual do servidor
   (conflito de edição: vence o `updated_at` mais novo, o servidor avisa `conflict`).

## Rodar
```bash
node mock-server.js   # http://127.0.0.1:8790
node test.js          # auth, 401, CRUD, fila offline e sync
```

## Arquivos
- `mock-server.js` — servidor mock Node zero-dependência (dados em memória).
- `connector.js` — cliente/conector reutilizável (token, CRUD, fila, sync).
- `test.js` — teste automatizado ponta a ponta.

## Para virar produção (depois, com aprovação)
- Trocar o mock por backend real (ex.: o `gerenciador-grupo-play/app.py`) com banco.
- Credencial real **só no servidor** (variável de ambiente), nunca no navegador/Git.
- HTTPS, token curto + refresh, rate-limit e log de auditoria.
- Cada serviço externo entra como um conector próprio, com a API oficial dele.
