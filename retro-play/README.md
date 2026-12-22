# Play TV Retro

Emulador retro web (piloto) com login local, jogos adicionados pelo ADM e biblioteca salva no navegador (IndexedDB).

## Sistemas na web
- Super Nintendo (SNES)
- Game Boy / Color e Game Boy Advance
- Sega Mega Drive
- PlayStation 1 (BIOS pode ser necessária, enviada pelo ADM)
- NES
- Arcade / Fliperama (FBNeo, core `arcade`) — ROM .zip com nome original do set; Neo Geo pode exigir `neogeo.zip` como BIOS
- Arcade / Fliperama (MAME 2003, core `mame2003`) — ROM .zip com nome original do set

Motor: EmulatorJS via CDN (`https://cdn.emulatorjs.org/stable/data/`).

## PS2 / PS3
Não rodam de forma prática no navegador/TV Box comum. Exigem emulador nativo e hardware bem mais forte. Não incluídos nesta versão web.

## Direitos
O sistema não fornece jogos. O ADM adiciona apenas arquivos que tem direito de usar; o cliente só joga.

## Produção
Este piloto guarda login/jogos localmente no aparelho. Para clientes em vários aparelhos: servidor com contas, armazenamento, HTTPS, limites de upload e moderação.

## Acesso ADM
O primeiro cadastro neste aparelho vira **ADM** (Patrick deve se cadastrar primeiro). Os próximos cadastros são **clientes (usuário comum)**. O ADM vê painel com usuários/jogos locais, pode promover/rebaixar, redefinir senha e excluir usuário/jogos neste navegador.

## Login separado + girar tela
- Tela de login separada estilo Gestor Play (card central escuro, logo, campos vazios, botão Entrar vermelho em largura total). Sem login, só a tela de acesso aparece.
- Botão **🔄 Girar tela** no player: gira o jogo 0°/90°/180°/270° e tenta travar a orientação do aparelho; Tela cheia tenta paisagem.

## ADM x cliente
- Só o **ADM adiciona jogos** (upload visível só para ADM) e **cria usuário do cliente com vencimento** no Painel ADM (também pode alterar o vencimento depois).
- **Cliente só joga**: vê os jogos liberados pelo ADM, sem upload e sem excluir. Acesso vencido não entra até o ADM renovar.
- Depois do primeiro cadastro (ADM), não há autocadastro: usuário novo só pelo ADM.

## Ambientes separados
- **Cliente = console:** tela "🎮 Escolha um jogo", categorias por sistema (Todos, SNES, Arcade, Game Boy, Sega, PS1...) com contagem, cards grandes e botão ▶ Jogar em largura total. Sem upload, sem sistemas, sem painel.
- **ADM = painel diferente:** fundo preto/grafite/vermelho estilo Gestor, sem hero/console; vê escolha de sistema, upload, biblioteca com excluir e Painel ADM (usuários/vencimento).

## Controle USB + teclado configuráveis (cliente)
- Seção **🎮 Controle USB e teclado** visível para cliente e ADM (atalho no console do cliente e no player).
- Detecta controle de emulador **USB/Bluetooth** via Gamepad API (PC, celular com OTG, TV Box): mostra nome/botões, teste ao vivo dos botões apertados e teste de vibração quando o controle/navegador expõe.
- **Configurável por botão do jogo** (direcional, A/B/X/Y, L/R/L2/R2, Select, Start, L3/R3) para **Jogador 1 e Jogador 2** (1º controle conectado = P1, 2º = P2): toque em configurar e aperte o botão/direcional/analógico do controle — inclusive controles genéricos não-padrão (botões extras e eixos). Se o botão já estiver em uso, troca de lugar.
- **Teclado configurável** do mesmo jeito (toque e aperte a tecla; setas/Espaço/Shift/Ctrl/Alt/Tab/Enter incluídos), com presets setas+Z/X e WASD+J/K.
- Presets de controle: padrão Xbox/PS, trocar A↔B e X↔Y (Nintendo), direcional no analógico esquerdo, restaurar tudo.
- Salvo **por usuário** neste aparelho (`localStorage`) e aplicado via `EJS_defaultControls` ao abrir o jogo; se já estiver jogando, trocar de jogo/reabrir para aplicar.

## Correção 2026-12-22 (feedback do Patrick)
- **Cliente sem upload nenhum:** as seções de sistemas/upload/painel ADM são removidas do DOM para cliente e deslogado (não existe input de arquivo nem texto de upload na tela do cliente). Cliente só vê jogos por categoria, vencimento e ▶ Jogar.
- **ADM adiciona → cliente vê:** jogo salvo pelo ADM é marcado como liberado e aparece automaticamente para o cliente na categoria do sistema (mesmo aparelho, piloto local).
- **Capa do jogo:** ADM pode enviar imagem de capa opcional ao adicionar; cliente vê a capa no card. Sem capa, gera capa padrão com ícone do sistema, nome do jogo e Play TV Retro (sem arte de terceiros).
- **Controle/teclado só na emulação:** seção e botão de configuração só aparecem com o jogo aberto (botão 🎮 Controle / teclado no player). No console do cliente e na biblioteca do ADM, fora do jogo, não aparece.

## Correção 2026-12-22 — usuário Teste entrando como ADM
- Existe **um único ADM** por aparelho: o cadastro mais antigo (Patrick, cadastrado primeiro). Login só é ADM se for essa conta original com `role:'admin'` + `isAdmin:true`.
- Usuário criado pelo ADM é sempre **cliente** (`role:'cliente'`, `isAdmin:false`), mesmo chamando "Teste".
- Botão "Tornar ADM" removido (evita promoção acidental).
- Reparo automático de dados antigos: se outro usuário estiver marcado admin/isAdmin, é rebaixado para cliente ao abrir, sem apagar usuário/vencimento/jogos; ADM vê aviso da correção no painel.
- Sessão antiga de usuário inexistente é limpa. Versão: `2026-12-22-teste-cliente-sem-adm` (fechar/reabrir APK/navegador se mostrar versão antiga).

## APK v2 — só cliente (2026-12-22)
- Patrick: "Não precisa o APK e só pra cliente". APK abre `?modo=cliente&v=20261222-apk-v2-cliente` e força role **cliente** para qualquer login local, inclusive "Teste" se foi o primeiro cadastro/ADM legado no armazenamento do APK: sem Painel ADM, sem upload, sem cadastro ADM, sem "Tornar ADM", sem limpar dados exposto.
- Cliente vê console com capas/categorias, vencimento no topo e ▶ Jogar; controle/teclado só durante a emulação.
- Primeiro acesso no APK (sem usuário local) cria conta **cliente** (nunca ADM) para teste do piloto.
- Web sem `modo=cliente` continua ADM: Patrick primeiro, ADM cria cliente com vencimento e adiciona jogos.
- Tela de login web (notebook) tem "Limpar dados deste aparelho" discreto (digitar LIMPAR) que apaga usuários/jogos/capas/sessão locais; escondido no modo cliente/APK e quando logado.
- Piloto local: jogos/usuários do ADM web/notebook ainda **não sincronizam** com o APK sem backend/hospedagem aprovada.
- Versão web: `2026-12-22-apk-v2-cliente`.

## Correção definitiva 2026-12-22 — Teste nunca é ADM (via link)
- Username normalizado **`teste` é sempre cliente**, em nenhuma hipótese: primeiro/único cadastro, `role:'admin'`/`isAdmin:true` legado, sessão antiga, web ou APK (`?modo=cliente`). Ao carregar/logar, o reparo força e persiste `role:'cliente'`, `isAdmin:false`, `adminSetup:false`.
- ADM só nasce no **setup ADM explícito** (`adminSetup:true`), com usuário diferente de Teste. Se só existir Teste cliente e nenhum ADM válido, a tela mostra **Setup ADM** e permite criar o ADM do Patrick **sem apagar Teste nem jogos**; Teste continua cliente.
- ADM legítimo já existente (ex.: Patrick, não-Teste) é migrado uma única vez para `adminSetup:true` e continua ADM. Usuário criado pelo ADM é sempre cliente; não existe "Tornar ADM".
- Sessão é revalidada a cada load/render a partir do registro reparado. Painel ADM/upload só para ADM válido; Teste vê console com capas/categorias/vencimento, sem input de arquivo.
- Causa do bug anterior: a trava antiga mantinha o ADM mais antigo; se Teste era o primeiro/único cadastro no link, ele era o "keeper" e o setup só abria com zero usuários.
- Versão/cache: `2026-12-22-teste-nunca-adm-v2` / `20261222-teste-nunca-adm-v2`. No notebook, fechar/reabrir o link; se vier versão antiga, **Ctrl+F5**. Depois entrar como Teste (cliente) ou sair e criar o ADM Patrick se o setup estiver pendente.

## Capa por link (2026-12-22)
- Patrick: "a capa do jogo ao inves de subir a imagem coloca para colocar o link da imagem que agente coloca e ja sobe a imagem".
- ADM **não sobe arquivo de capa**: cola o **link da imagem** (`http://`/`https://`) ao adicionar o jogo e a **prévia aparece automaticamente**; ao salvar, o cliente vê a capa no card e escolhe o jogo por ela.
- Se o site da imagem permitir (CORS), o sistema baixa e guarda a capa neste aparelho (`dataURL`, até 4 MB) para abrir mesmo offline; se bloquear, salva só o link e exibe direto dele. Link inválido é recusado; link quebrado cai na capa padrão (nome + sistema).
- Jogos já salvos com capa antiga (arquivo/`dataURL`) continuam exibindo. No Painel ADM, cada jogo tem campo **Link da capa** + **Salvar capa** para trocar/remover a capa depois.
- Cliente continua sem upload e sem campo de link: só vê a capa escolhida pelo ADM.
- Versão/cache: `2026-12-22-capa-por-link` / `20261222-capa-por-link`. No notebook, fechar/reabrir o link; se vier versão antiga, **Ctrl+F5**.

## Link de emulação (2026-12-22)
- Patrick: "coloque opoçao de link de emulação aonde ue possa colocar ja o jogo emulado".
- ADM escolhe o tipo ao adicionar: **📁 Arquivo do jogo** ou **🔗 Link de emulação**. No link, informa nome, categoria/sistema (selecionado acima), link da capa opcional, URL de emulação `http://`/`https://` e confirma direito de uso. Botão **Testar link** mostra prévia incorporada e opção de abrir o teste em nova aba.
- Cliente vê o mesmo card com capa/categoria e clica **▶ Jogar**: o jogo abre incorporado em iframe (tela cheia/girar/controle-teclado durante a emulação). Se o site bloquear incorporação (X-Frame-Options/CSP), aparece **Abrir jogo em nova aba**.
- Iframe com `sandbox`, `allow` (fullscreen/gamepad/autoplay) e `referrerpolicy`. URL só `http/https`; `javascript:`, `data:` e `file:` são bloqueados.
- A Play TV Retro não fornece jogos nem links: só entra link que o ADM Patrick inserir e confirmar direito de uso.
- Painel ADM edita o link (**Salvar link**) ou remove (**Remover link**, sai da biblioteca do cliente). Jogos por arquivo existentes continuam iguais.
- Cliente continua sem upload e sem campo de link; **Teste nunca é ADM**.
- Versão/cache: `2026-12-22-link-de-emulacao` / `20261222-link-de-emulacao`. No notebook, fechar/reabrir o link; se vier versão antiga, **Ctrl+F5**.
