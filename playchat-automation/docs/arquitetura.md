# Arquitetura PlayChat

```
Meta (Instagram/WhatsApp oficial)
  → webhook HTTPS (assinatura HMAC, dedupe por id do evento)
  → policy: opt-in? janela 24h? SAIR/HUMANO? comentário próprio?
  → matcher: palavra-gatilho por canal/post
  → flow-engine: nós mensagem/foto/vídeo/botões/condição/espera/tag/humano
  → queue: rate-limit por conta, retry com backoff, log envio/pulo/falha
  → worker → API oficial (private reply / DM / WhatsApp template ou mídia)
Posts agendados: scheduler → fila → publicação oficial no horário aprovado
```

## Regras duras
- Só API oficial Meta/WhatsApp Cloud. Sem QR não oficial, sem scraping, sem blast, sem extrair números.
- Opt-in explícito; SAIR encerra e bloqueia fila pendente; HUMANO transfere.
- Janela 24h: fora dela WhatsApp só template aprovado; Instagram private reply conforme política Meta.
- DRY_RUN/simulação por padrão; ativar ao vivo só com aprovação do Patrick.
- Tokens só no servidor, criptografados; nunca no chat/navegador/repo.
- Cada ADM/cliente com número/WABA/token próprios.
