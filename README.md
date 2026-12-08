# ASC DESK

Player IPTV para Windows (M3U, M3U8, PLS, XSPF e servidor com login), irmão do ASC Play. Feito com Electron.

## Instalar

Baixe `ASC-DESK-Setup-x.y.z.exe` em **Releases** (lado direito da página do repositório) e execute. O instalador não pede administrador.

Sem certificado de assinatura, o Windows pode mostrar "O Windows protegeu seu PC": clique em **Mais informações → Executar assim mesmo**.

## Atualizações

- Ao abrir (e a cada 4 horas) o app consulta a Release mais recente. Se houver versão nova, mostra **Nova versão disponível** com o botão **Atualizar agora**.
- Também dá para conferir em **Ajustes → Verificar atualização**.
- Ele baixa, valida o arquivo (SHA-512) e reinicia já na versão nova. Listas e favoritos são mantidos.

## Gerar uma nova versão

Qualquer commit na branch `main` roda **Actions → Gerar instalador (Windows)**, que testa, compila e publica a Release `v1.0.N` com `latest.yml` (usado pela atualização). Também dá para rodar à mão em **Run workflow**.

### Assinar o programa (opcional, evita o aviso do SmartScreen)

Em **Settings → Secrets and variables → Actions** crie:

- `WIN_CSC_LINK`: certificado `.pfx` codificado em Base64 (ou link https para ele)
- `WIN_CSC_PASSWORD`: senha do certificado

O workflow assina sozinho quando os dois existem. Nunca envie o `.pfx` ao repositório.

## Listas e formatos aceitos

- **Listas:** M3U/M3U8 (atributos com aspas duplas, simples ou sem aspas; nomes com vírgula; `#EXTGRP`; endereços relativos quando a lista veio de um link), PLS, XSPF e arquivo só com links. Itens `udp://`, `acestream://` etc. são ignorados e o app avisa quantos foram.
- **Cabeçalhos por canal:** `#EXTVLCOPT:http-user-agent=` / `http-referrer=`, `#EXTHTTP:{...}`, `#KODIPROP:...stream_headers=`, atributos `http-user-agent=`/`http-referrer=` no `#EXTINF` e o sufixo `url|User-Agent=...&Referer=...`. Só User-Agent, Referer, Origin e Cookie são aceitos (o cookie nunca segue um redirecionamento para outro servidor).
- **Formato real pelo conteúdo:** a extensão da lista nem sempre é verdadeira. Se um filme `.mp4` na verdade é HLS, MPEG-TS ou FLV, o app olha os primeiros bytes, descobre e abre pelo leitor certo. Toca HLS (`.m3u8`), MPEG-TS, FLV, MP4, MKV, WebM e áudio (rádios).
- **Motivo da falha em vez de "formato não suportado":** o "erro 4" do vídeo também acontece quando o servidor responde 403/404 ou devolve uma página de erro. O app confere o que o servidor entregou e mostra o motivo (recusou o acesso, endereço não existe, limite de conexões, certificado inválido, DNS...). Nos canais ao vivo o motivo aparece no aviso "Canal indisponível".
- **Servidor que recusa o app (401/403):** o app tenta uma vez cada identificação alternativa (VLC, ffmpeg) e lembra a que funcionou, servidor por servidor. A tela **Informações do canal** (tecla `I`) mostra qual está em uso.
- **Não tocam neste app** (aviso claro, sem ficar tentando de novo): AVI/DivX, WMV, MPEG-1/2, DASH (`.mpd`), `rtmp://`/`rtsp://` e vídeo H.265 em PC sem decodificador HEVC.

## Atalhos

| Tecla | Ação |
|---|---|
| `/` ou `Ctrl+F` | Buscar |
| `Espaço` | Pausar / continuar |
| `F` ou duplo clique | Tela cheia |
| `M` | Mudo |
| `↑` `↓` ou roda do mouse | Volume |
| `←` `→` | -10 s / +10 s (filmes e séries) |
| `PageUp` `PageDown` | Próximo / anterior canal |
| `P` | Janela flutuante (imagem sobre imagem) |
| `Esc` | Voltar |

## Recursos

Listas M3U e Xtream (login), EPG, favoritos, continuar assistindo, controle parental, bloqueio por PIN, cofre criptografado (Windows DPAPI), vencimento com aviso, canais `.m3u8` e `.ts`, 4 cores de destaque discretas (champanhe por padrão).

## Ordem das categorias

Ao carregar a lista, o app põe as categorias na ordem que os apps de IPTV costumam usar (e a mesma ordem vale em **Todas as categorias** e no seletor):

- **Canais:** Jogos do dia → Canal do cliente → Lutas do dia → Eventos/PPV → Abertos → Regionais → Notícias → Esportes → Filmes e séries → Variedades → Documentários → Infantil → Música → Cultura → Religiosos → Internacionais → Rádios → demais → **24 horas** → **Adultos** (por último).
- **Filmes e séries:** Atualizações do dia → Lançamentos → Em alta → Streamings (Netflix, Disney+, HBO Max, Prime...) → Nacionais → Novelas → gêneros (Ação, Comédia, Terror...) → Animes/Doramas → Infantil → Clássicos → Documentários → Religiosos → **Adultos** (por último).

Dentro de cada categoria a ordem da lista é mantida. Para mudar, edite os números das tabelas `RK_TV` e `RK_VOD` em `src/app.js` (menor = aparece antes).

## Canais 24 horas, adultos e reconexão automática

- **Canais 24 h e adultos** (nome ou categoria com "24h", "24 horas", "24/7", "loop", "maratona", ou conteúdo adulto) rodam em loop no servidor. Eles abrem pelo **`.ts` primeiro** (sinal direto, começa em poucos segundos; o `.m3u8` espera o servidor gerar trechos) e o app lembra, canal por canal, qual formato abriu. Têm estoque de vídeo maior para engasgar menos e toleram melhor a troca de um arquivo para o próximo. Canais comuns não mudam.
- **Canal servido como arquivo contínuo** (endereço terminando em `.mp4`, `.mkv`, `.webm`...): toca direto no leitor do navegador. Quando o arquivo acaba, o app reabre e o servidor segue para o próximo. Itens `.mp4` em categorias "24h" aparecem em Canais.
- **Estabilizador de sinal (menos travadas)**: nos canais 24 h e nos `.ts`, o app mede quantos segundos de vídeo tem guardados. Se o estoque baixa, toca um pouco mais devagar (0,92x a 0,97x, sem mudar a voz) para reconstruí-lo sem congelar a imagem; cada parada aumenta o estoque-alvo (4 a 12 s). Se um canal com `.ts` e `.m3u8` parar 4 vezes em 90 s, o app troca de formato sozinho e lembra, canal por canal. Dá para desligar em **Ajustes → Estabilizar sinal**.
- **Canal indisponível**: se o canal não responde, perde o sinal ou a transmissão termina (fim da fila), aparece um aviso no meio da tela, acima dos controles, e o app **tenta de novo sozinho, sem parar**, com espera crescente (2 → 20 s). Voltando o sinal, o aviso some. Sem internet, ele reconecta assim que a conexão volta.
- Filmes e séries continuam como antes (param e explicam o erro).
- **Informações do canal** (tecla `I`) mostra o perfil usado, as reconexões e tem o botão **Testar endereço do canal**, que diz o que o servidor entrega (HLS, MPEG-TS, MP4, MKV ou página de erro). Atenção: em servidores de 1 conexão por login o teste pode derrubar o canal que está tocando.
- A posição do aviso é ajustável pela variável CSS `--pm-bottom` em `src/style.css`.

## Segurança

- Dados sensíveis criptografados em AES-GCM; a chave fica protegida pelo Windows (DPAPI via `safeStorage`).
- A interface não acessa a rede sozinha: tudo passa por um proxy interno que só aceita `http/https` por GET e bloqueia o próprio computador e a rede local (checado na conexão, contra DNS rebinding).
- `contextIsolation`, `sandbox`, sem Node na interface, CSP restritiva, navegação externa bloqueada, uma única instância.
- HTTP puro é permitido porque muitos servidores IPTV só funcionam assim. Prefira HTTPS.

## Desenvolvimento

```
npm install
npm start        # abre o app
npm test         # testes do proxy
npm run test:compat  # formatos com o Electron real e servidor IPTV falso (precisa de playwright-core, ffmpeg e, no Linux, xvfb-run)
npm run test:ui  # teste de interface (precisa do Playwright)
npm run test:player  # player com vídeo HLS real e servidor falso (precisa do Playwright e do ffmpeg; ~2 min)
npm run dist     # gera o instalador localmente em dist/
```
