# Play TV Retro

Emulador retro web (piloto) com login local, upload do arquivo do cliente e biblioteca salva no navegador (IndexedDB).

## Sistemas na web
- Super Nintendo (SNES)
- Game Boy / Color e Game Boy Advance
- Sega Mega Drive
- PlayStation 1 (BIOS pode ser necessária, enviada pelo cliente)
- NES
- Arcade / Fliperama (FBNeo, core `arcade`) — ROM .zip com nome original do set; Neo Geo pode exigir `neogeo.zip` como BIOS
- Arcade / Fliperama (MAME 2003, core `mame2003`) — ROM .zip com nome original do set

Motor: EmulatorJS via CDN (`https://cdn.emulatorjs.org/stable/data/`).

## PS2 / PS3
Não rodam de forma prática no navegador/TV Box comum. Exigem emulador nativo e hardware bem mais forte. Não incluídos nesta versão web.

## Direitos
O sistema não fornece jogos. O cliente envia apenas arquivos que tem direito de usar.

## Produção
Este piloto guarda login/jogos localmente no aparelho. Para clientes em vários aparelhos: servidor com contas, armazenamento, HTTPS, limites de upload e moderação.

## Acesso ADM
O primeiro cadastro neste aparelho vira **ADM** (Patrick deve se cadastrar primeiro). Os próximos cadastros são **clientes (usuário comum)**. O ADM vê painel com usuários/jogos locais, pode promover/rebaixar, redefinir senha e excluir usuário/jogos neste navegador.
