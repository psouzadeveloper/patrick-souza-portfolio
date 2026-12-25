# PlayChat Automation

Automação comercial original da equipe Patrick Souza: comentário→DM, autoresponder WhatsApp/Instagram, posts agendados e fluxos — **somente APIs oficiais Meta**, com opt-in, janela de 24h, SAIR/HUMANO e modo simulação por padrão.

> Código 100% original. Inspirado apenas em arquitetura pública de projetos MIT (ver `docs/analise-repositorios.md`); nenhum código de terceiros copiado.

## O que tem
- `apps/panel/` — painel piloto (9 abas: posts agendados, comentário→DM, fluxos, WhatsApp mídia, inbox/simulador, contatos, modelos, configurações). Piloto local: nada é enviado de verdade.
- `src/` — núcleo original zero-dependências (Node 20+):
  - `matcher.js` — casamento de palavra-gatilho (exata/contém, sem acento/caixa)
  - `flow-engine.js` — executa fluxo JSON (mensagem/foto/vídeo/botões/condição/espera/tag/humano)
  - `webhook.js` — verificação HMAC-SHA256 de webhook Meta + desafio GET
  - `queue.js` — fila com dedupe, retry e rate-limit por conta
  - `policy.js` — opt-in, janela 24h, SAIR/HUMANO, anti-blast
  - `scheduler.js` — posts agendados (modelo + vencidos)
- `examples/` — fluxos de exemplo (comentário QUERO, WhatsApp preço/foto/vídeo)
- `tests/` — `npm test` (node:test, sem instalar nada)
- `docs/` — análise dos 3 repositórios, arquitetura, roadmap, segurança/LGPD

## Rodar
```bash
npm test
# painel: abra apps/panel/index.html ou sirva a pasta
npx serve apps/panel   # opcional
```

## Produção (quando Patrick aprovar)
Servidor próprio + app Meta dele + tokens guardados no servidor (nunca no navegador/chat): webhook HTTPS → fila → worker → API oficial. Fora da janela 24h no WhatsApp: só template aprovado. Sem QR não oficial, sem blast, sem extrair números.

## Licença
MIT — ver `LICENSE`. Marcas ManyChat/Meta/WhatsApp/Instagram pertencem aos donos; sem afiliação.
