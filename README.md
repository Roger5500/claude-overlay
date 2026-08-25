# Claude Overlay

Companheiro flutuante do Claude: um orb sempre visível que abre um painel de
chat, com o Claude agindo de verdade na máquina (rodar comandos, ler/editar
arquivos) via `@anthropic-ai/claude-agent-sdk`. Construído e validado
primeiro em Linux/X11 (ver a seção "Ubuntu" abaixo); a seção "macOS" cobre o
que foi portado para lá depois.

Fase 1 (MVP). Sem captura de tela — só o que você digitar ou colar.

## Rodar

```bash
npm install
npm run dev        # abre o orb sobre a área de trabalho
npm run build      # typecheck + build de produção
npm start          # roda o build sem empacotar
```

Atalho global: `Ctrl+Shift+Space` abre/fecha o painel de qualquer app.
O ícone na bandeja tem "Abrir/fechar painel", "Mostrar/ocultar orb" e "Sair".

## Ubuntu (sessão X11)

O resto deste README foi validado em Kali/xfwm4 (ver "Decisões não óbvias"
mais abaixo). Esta seção cobre especificamente o que muda para rodar em
Ubuntu, a partir do código-fonte, do mesmo jeito que acima — sem
empacotamento (`.deb`/`AppImage` é item de backlog, ver o final do arquivo).

**Pacotes necessários:**

- `sudo apt install xdotool` — sem ele o app não trava, mas perde a maior
  parte do que faz o mascote parecer vivo: título da janela ativa, mira
  certeira de "ver a tela" e todas as falas contextuais (ver
  [watcher.ts](src/main/watcher.ts)).
- Node.js/npm — Ubuntu Desktop não traz por padrão. O `apt install nodejs
  npm` da distro funciona, mas costuma vir desatualizado; para uma LTS
  recente, prefira o [NodeSource](https://github.com/nodesource/distributions).

**Escolha "Ubuntu on Xorg" no login.** Na tela do GDM, clique na engrenagem ⚙
ao lado do usuário/senha e troque o padrão (Wayland) por **"Ubuntu on
Xorg"**. O app depende de X11 de ponta a ponta — `xdotool`, o recorte de
janela (`setShape`), a captura por título, o posicionamento livre do
mascote — e nada disso tem equivalente funcional sob Wayland puro. Sobe sob
Wayland mesmo assim (não trava), mas com um aviso no console e um item cinza
no menu da bandeja avisando a causa.

**Ícone na bandeja:** Ubuntu já vem com a extensão AppIndicator habilitada
por padrão, diferente de um GNOME vanilla — o ícone deve aparecer sem
configuração extra. Se sumir, confira em Extensões do GNOME se "Ubuntu
AppIndicators" segue ativa.

**Riscos ainda não validados no Mutter** (o compositor do GNOME/Ubuntu; tudo
abaixo só foi testado no xfwm4 do Kali):

| O quê | Sintoma se quebrar | Mitigação |
|---|---|---|
| `setVisibleOnAllWorkspaces` chamado depois de `show()` ([window.ts](src/main/window.ts)) — workaround documentado para o xfwm4 | Mascote some ao trocar de área de trabalho virtual | Nenhuma pronta; a validar |
| `setAlwaysOnTop(true, 'screen-saver')` — Mutter é historicamente mais restritivo que xfwm4 | Mascote fica atrás de outras janelas ou do painel superior | Nenhuma pronta; a validar |
| `setShape()` para o recorte de click-through | Clique não atravessa como esperado, ou hitbox errada | `OVERLAY_NO_CLICKTHROUGH=1 npm start` desliga o recorte — a janela volta a ser retangular, cliques na área transparente ao redor deixam de atravessar, mas a hitbox do mascote volta a ser confiável |

## macOS

Portado a partir da versão Linux/X11 (validado em macOS 26, Apple Silicon).
Todo o resto deste README (rodar, expressões, permissões do agente, gasto)
vale igual — esta seção cobre só o que muda por plataforma.

**Instalar:**

- Node.js — este projeto não usa a versão do sistema. Via
  [nvm](https://github.com/nvm-sh/nvm): `nvm install --lts && nvm use --lts`.
- `npm install` roda igual ao Linux; o `postinstall` baixa o Electron certo
  para `darwin-arm64`/`darwin-x64` sozinho.
- Google Chrome (ou Chromium), só se for usar a automação de WhatsApp — ver
  abaixo.

**Duas permissões do macOS, concedidas manualmente em Ajustes do Sistema →
Privacidade e Segurança → Gravação de Tela** (não dá para conceder por
terminal):

- Ao **Electron** do app — sem ela, `desktopCapturer` ("ver a tela", seção
  abaixo) captura em branco.
- Ao binário `node_modules/get-windows/main` — sem ela, a percepção da janela
  ativa ([watcherMac.ts](src/main/watcherMac.ts)) falha em toda tentativa e
  fica desligada (mesmo efeito de rodar Linux sem `xdotool`: o app continua,
  só perde a percepção). O binário roda de novo a cada 20s; concedendo a
  permissão, a próxima tentativa já funciona, sem precisar reiniciar o app.

**O que foi portado (peça por peça, cada uma com a mesma interface que já
existia no Linux, então nada que consome essas peças precisou mudar):**

- **Percepção da janela ativa** — [watcherLinux.ts](src/main/watcherLinux.ts)
  (`xdotool`) virou dois módulos: ele mesmo, intocado, e
  [watcherMac.ts](src/main/watcherMac.ts), novo, usando o pacote
  [`get-windows`](https://www.npmjs.com/package/get-windows) (sucessor do
  `active-win`). [watcher.ts](src/main/watcher.ts) é hoje só um despachante
  por `process.platform`. O `id` que o `get-windows` devolve no macOS é o
  mesmo `CGWindowID` que o `desktopCapturer` do Electron usa nas suas fontes
  (`window:<id>:0`) — por isso [vision.ts](src/main/vision.ts), que já
  preferia casar por ID, não precisou de nenhuma mudança.
- **Recorte de clique (click-through)** — `win.setShape()` é só
  Windows/Linux. No macOS, [window.ts](src/main/window.ts) usa
  `win.setIgnoreMouseEvents(true, { forward: true })` como padrão (clique
  atravessa) e o renderer avisa por IPC (`setHoverSolid`, ver
  [Orb.tsx](src/renderer/Orb.tsx)/[SpeechBubble.tsx](src/renderer/SpeechBubble.tsx)/
  [ThoughtBubble.tsx](src/renderer/ThoughtBubble.tsx)) quando o ponteiro está
  sobre uma forma visível, para ela voltar a responder a clique. Com o painel
  aberto fica sempre sólido (ele ocupa quase a janela toda, não vale a pena
  depender de hover). `OVERLAY_NO_CLICKTHROUGH=1` desliga isso igual ao
  Linux — a janela fica sempre sólida.
- **Iniciar com o sistema** — usa um LaunchAgent do `launchd` (ver a seção
  seguinte), não `app.setLoginItemSettings()`: essa API do Electron só
  funciona de verdade em build empacotado/assinado, e este projeto roda
  direto de `node_modules/`.
- **Ícone só na barra de menus** — `app.dock?.hide()` esconde o ícone do
  Dock e do Cmd+Tab; o mascote continua acessível pela bandeja.

**Limitação conhecida, não portada:** a automação de WhatsApp por coordenada
(fallback quando o CDP não está disponível, em
[chatSender.ts](src/main/chatSender.ts)/[chatLocator.ts](src/main/chatLocator.ts))
continua exigindo `xdotool` e não roda no macOS — sem ele, essas ferramentas
recusam com uma mensagem explicando o motivo, sem travar o resto do app. Isso
raramente importa: o caminho **preferido** de WhatsApp
([cdp.ts](src/main/cdp.ts)/[whatsappDom.ts](src/main/whatsappDom.ts)) fala só
`fetch`/`WebSocket` com o Chrome via Chrome DevTools Protocol e é
inteiramente multiplataforma — é o que realmente roda quase sempre, tanto no
Linux quanto no macOS.

### WhatsApp no macOS: perfil dedicado do Chrome

Versões recentes do Chrome/Chromium **recusam** `--remote-debugging-port` no
perfil padrão do sistema ("DevTools remote debugging requires a non-default
data directory") — descoberto rodando
[scripts/whatsapp-cdp.sh](scripts/whatsapp-cdp.sh) pela primeira vez neste
Mac. Não é bug de plataforma, é postura de segurança do próprio Chrome: um
Chrome com CDP aberto dá controle total sobre qualquer sessão logada nele, e
por isso a Google passou a exigir um perfil separado — não existe flag para
usar o perfil padrão mesmo assim.

O script lida com isso sozinho, com um perfil **dedicado** do app (nunca o
seu Chrome do dia a dia):
`~/Library/Application Support/claude-overlay/chrome-cdp-profile`. Na
**primeira vez** isso significa escanear o QR code do WhatsApp de novo — esse
perfil começa vazio. Da segunda vez em diante a sessão fica salva ali, como
qualquer perfil normal do Chrome, sem pedir QR code de novo.

**Importante:** por ser um perfil separado, ele é uma janela de "Google
Chrome" **independente** da sua — as duas aparecem iguais no Dock, mas o CDP
só enxerga a dedicada. Se você mantiver o WhatsApp Web aberto no seu Chrome
do dia a dia, o assistente nunca vai reaproveitar aquela aba: ele vai abrir a
janela dedicada por conta própria, e você acaba com duas janelas de Chrome.
Para evitar isso, use sempre o item **"Abrir WhatsApp (automação)"** da
bandeja — ele reaproveita a janela dedicada se ela já existir, ou abre do
zero se não existir, sempre a mesma — em vez do ícone do Chrome no Dock (que
abre o seu perfil padrão). A cada mensagem enviada, essa janela também pula
para frente sozinha, como confirmação visual de qual Chrome foi usado.

## Iniciar junto com o sistema

Ligado por padrão (`autostart: true`), e dá para ligar/desligar pela bandeja,
em **"Iniciar com o sistema"** ([autostart.ts](src/main/autostart.ts)).

No **macOS**, ligado, o app escreve um LaunchAgent em
`~/Library/LaunchAgents/com.claudeoverlay.autostart.plist`, apontando direto
para o binário do Electron que já existe em `node_modules/` — nada de
empacotar ou assinar. `RunAtLoad` sobe o app no login; `KeepAlive` (com
`SuccessfulExit: false`) relança sozinho se o processo cair por erro, mas não
quando a saída é limpa (sair pela bandeja não reabre o app). A cada
inicialização o `.plist` é reescrito e recarregado (`launchctl bootout` +
`bootstrap`), então mudanças de caminho (projeto mudou de pasta,
`node_modules` foi reinstalado) se corrigem sozinhas. Desligar remove o
`.plist` e descarrega do `launchd`.

> Por que não `app.setLoginItemSettings()`? Essa API do Electron resolveria
> isso sem arquivo nenhum, mas só funciona de verdade em build
> empacotado/assinado — em `npm run dev`/`npm start` ela falha calada, sem
> aviso nenhum no console. Como este projeto não empacota nem assina (seria
> certificado de desenvolvedor Apple + notarização), o LaunchAgent resolve do
> mesmo jeito que o Linux resolve: sem depender do app estar "pronto" da
> forma que o macOS espera.

No Linux, ligado, o app escreve dois arquivos:

- `~/.config/autostart/claude-overlay.desktop` — o autostart do padrão XDG,
  lido por XFCE, GNOME e KDE;
- `~/.config/claude-overlay/autostart-launch.sh` — o lançador de fato.

São dois arquivos, e não um, porque a chave `Exec` do padrão XDG trata `;` e
aspas como caracteres reservados: um `sh -c '...'` inline ali é recusado pelo
`desktop-file-validate`. Com o script à parte, o `Exec` vira um caminho
simples e a lógica de shell fica onde citação é normal. O lançador espera 5 s
(sem compositor de pé, a janela transparente sai preta) e limpa
`ELECTRON_RUN_AS_NODE` antes de subir.

**Atenção (Linux e macOS):** o autostart roda a versão **construída** (`out/`),
não o servidor de dev. Depois de mexer no código, rode `npm run build`, senão
o próximo login sobe a versão antiga. E como o caminho do projeto fica
gravado no lançador (Linux) ou no `.plist` (macOS), mover a pasta quebra o
autostart — abra o app uma vez de dentro da pasta nova e ele se reescreve
sozinho.

## Quanto ainda dá para usar

O topo do painel mostra o mesmo que o "Account & usage": quanto sobra da
janela de **5 horas** e da de **7 dias**, e quando cada uma zera. A barra
enche com o que já foi **usado** — cresce conforme aperta — e o número diz o
que **resta**, que é a pergunta de quem olha. Passando de 75% ela fica âmbar,
de 90% vermelha.

**Não há contagem de tokens, e não é omissão nossa:** para plano de
assinatura o servidor não expõe tokens restantes — nem o "Account & usage"
mostra isso. O que existe é percentual por janela, e é o que dá para espelhar.

O menu da bandeja repete a mesma linha em texto, para consultar sem abrir o
painel. Só aparece depois da primeira leitura: medir exige uma sessão do
agente de pé, e abrir uma só para montar o menu subiria o processo da CLI em
todo login, mesmo para quem não vai conversar.

A leitura acontece ao abrir o painel e ao fim de cada turno, com no mínimo
1 min entre idas à rede. Ela **não gasta token**: é um *control request* do
SDK, não uma chamada ao modelo.

**Detalhe frágil, de propósito exposto:** o método do SDK se chama
`usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET` — o nome avisa
que pode sumir a qualquer versão. Por isso [usage.ts](src/main/usage.ts)
checa se ele existe em runtime, lê campo a campo tolerando nulos, e trata
qualquer falha como "sem medidor" preservando a última leitura boa. No dia em
que o SDK renomear isso, o medidor some sozinho e o resto do app continua.

## Quando o plano acaba: você decide, não ele

Estourando a janela de 5 horas ou a semanal, o app **para de enviar tudo** —
chat e olhadas do observador — e mostra duas opções: continuar gastando
**créditos (dinheiro de verdade)** ou **ficar parado** até a janela virar. A
escolha aparece no painel e também no menu da bandeja, porque o painel pode
estar fechado justamente na hora em que isso acontece.

O motor é [spendGate.ts](src/main/spendGate.ts).

**O que dá e o que não dá para garantir.** Não existe jeito de pedir ao
servidor "use o plano, mas não gaste crédito": o SDK apenas *reporta* o
overage (`isUsingOverage`, `overageStatus`), não o controla, e `maxBudgetUsd`
corta a query inteira por custo sem distinguir plano de crédito. O que este
app controla é **se a requisição sai** — e o que não sai não é cobrado de
lugar nenhum. Por isso o portão fecha do lado de cá, em vez de tentar mandar
num faturamento que não é dele.

Três decisões que sustentam isso:

- **Fecha por padrão, mas só com certeza.** Estourou e você ainda não
  escolheu: nada é enviado. O contrário gastaria seu dinheiro para só depois
  perguntar se podia. Mas "na dúvida" não conta como estouro — sem leitura de
  consumo, ou com a API fora do ar, o app funciona normal; travar por falha de
  medição seria pior que o problema.
- **A decisão expira com a janela.** Autorizar vale só até *aquela* janela
  virar — nunca "para sempre". Trocou a janela, mudou o horário de reset ou
  passou do prazo, e ele pergunta de novo. O ponto é decidir a cada estouro,
  não marcar uma opção e esquecer que existe.
- **O observador para primeiro.** Ele é o único que gasta sozinho, sem você
  pedir. Sem essa trava, escolher "ficar parado" silenciaria o chat e deixaria
  as olhadas torrando crédito por conta própria.

O bloqueio é no `AgentSession.send()`, antes de a mensagem entrar no histórico
ou na fila — não é um aviso na tela que dá para contornar.

Para inspecionar sem estourar o plano de verdade:
`OVERLAY_SPEND_GATE=deciding npm run dev` (também aceita `allowed` e
`blocked`).

### Sem cota, ele vai esperar num canto

Quando a **janela de 5 horas** chega a 100% e você não autorizou gasto, o
mascote **caminha até o canto mais próximo e fica lá em modo de espera** —
olhos como uma barra de carregamento varrendo, corpo respirando devagar e mais
apagado. Quando a janela vira, ele volta a passear sozinho, sem você precisar
fazer nada.

**Só a de 5 horas manda ele para o canto.** A semanal também bloqueia o envio
(o portão acima cuida disso), mas ela leva dias para virar, e um mascote
encolhido num canto por dois dias é sumiço, não espera. As duas perguntas são
diferentes e por isso têm sinais diferentes no código: `canSpend()` responde
"posso gastar?" e erra para o lado seguro, bloqueando com qualquer indício de
estouro; `isSessionExhausted()` responde "devo ir esperar?" e exige evidência
positiva de que foi a de 5 horas — o percentual medido, ou um `rejected` em
que o próprio SDK informou `five_hour`. Sem essa separação, um `rejected` sem
tipo informado faria ele sumir da tela sem motivo.

O canto é o mais próximo, e não um fixo: sem cota, cada quadro de caminhada é
CPU gasta à toa, e atravessar a tela inteira só para ficar parado seria a pior
hora de fazer isso.

Três detalhes que essa funcionalidade forçou:

- **A cara de espera vem antes de `error` na cascata de humor.** O próprio
  bloqueio de gasto emite um erro no painel, e sem essa precedência o mascote
  ficaria com o `X X` vermelho de "quebrou" — quando a verdade é "acabou a
  cota e ele está esperando", que se resolve sozinho.
- **`outOfTokens` não entra no `shouldStayPut()`.** Ele precisa poder *andar*
  até o canto antes de congelar; quem trata isso é o `tick()`, que só o
  imobiliza depois da chegada. Arrastar, painel aberto e ausência continuam
  mandando mais que o modo de espera.
- **A releitura de consumo roda sempre, não só quando ele já está bloqueado.**
  A primeira versão se auto-travava: a leitura só acontecia ao abrir o painel
  ou ao fim de um turno, então sem nunca ler o portão ficava em `ok` para
  sempre e a checagem "só quando bloqueado" nunca disparava — o mascote só
  descobria a cota acabada quando você abria o painel, o oposto de ir esperar
  sozinho.

## Credenciais

Nenhuma lógica de autenticação própria: o SDK resolve sozinho, usando a
sessão do `claude login` **ou** `ANTHROPIC_API_KEY`. Se não achar nenhuma,
o painel mostra a orientação para configurar. Nada sensível é gravado —
`electron-store` guarda apenas posição da janela e histórico da conversa.

## O bichinho

Ele mora na tela: caminha sozinho pela área útil, sobe, para para olhar em
volta e volta a andar. O motor de comportamento é [creature.ts](src/main/creature.ts),
no processo main — é ele que controla a posição da janela.

Ele para de passear quando algo pede atenção: painel aberto, agente
trabalhando, ou enquanto você o arrasta. Parado ele não congela — o piscar, o
gingado e o olhar vagando continuam no renderer, que é a parte barata.

**Percepção enquanto ele passeia:** apenas o **título da janela ativa**, lido
com `xdotool` ([watcher.ts](src/main/watcher.ts)). Nenhum pixel é capturado e
nada sai da máquina — as falas espontâneas são montadas localmente em
[comments.ts](src/main/comments.ts) a partir do contexto detectado (vídeo,
estudo, código, terminal, chat…). Sem `xdotool` instalado, a percepção desliga
e ele fala coisas genéricas.

Ver a tela de verdade é outra coisa, só sob pedido — veja a seção abaixo.

**Ritmo:** uma fala a cada ~4-6 min, nunca nos primeiros 90 s. O menu da
bandeja tem "Deixar quieto no lugar" (para o movimento) e "Sem comentários"
(mantém o movimento, corta a fala) — ambos persistidos.

### O balão é uma conversa, não um aviso

Quando ele tem motivo, o balão vem com **pergunta**, botões de resposta rápida
e um campo de texto livre ([SpeechBubble.tsx](src/renderer/SpeechBubble.tsx)).
Responder **não abre o painel** — inicia um turno ali mesmo.

O que faz o "sim" valer alguma coisa é o contexto: cada pergunta guarda o que
ele estava vendo em [askContext.ts](src/main/askContext.ts), e a sua resposta
chega ao agente junto disso. Sem essa parte você teria que abrir o painel e
reexplicar uma situação que ele mesmo acabou de observar — que era exatamente
o beco sem saída de antes, quando o balão só tinha `onDismiss`.

Duas regras de comportamento:

- **Balão com pergunta não expira.** Comentário solto continua sumindo em 7 s;
  pergunta fica até você responder ou dispensar (✕). Sumir antes da resposta
  seria pior do que não ter perguntado.
- **Só pergunta com motivo** — erro na tela, algo travado, mudança grande de
  contexto. A decisão é do modelo (campo `question` do glance, que instrui a
  usar `null` na dúvida), não de um timer mais agressivo.

Funciona em **dois níveis**: com o observador desligado, as perguntas saem de
`questionFor(title)` em [comments.ts](src/main/comments.ts) — locais, grátis,
baseadas só no título da janela. Com o observador ligado, elas passam a vir
dele, sobre a tela de verdade.

Detalhe de arquitetura que isso forçou: o main virou a **fonte única** das
mensagens do usuário, emitindo `user-message`. Antes o renderer acrescentava
a própria mensagem de forma otimista, então respostas nascidas no balão
simplesmente não apareciam na conversa.

**Ausência e retorno:** `main/index.ts` sonda `powerMonitor.getSystemIdleTime()`
a cada 10 s. Passando de `AWAY_AFTER_S` (150 s) sem mouse nem teclado *na
máquina inteira*, ele para de passear e dorme de verdade
(`Activity: 'sleeping'`); quando você volta, comenta na hora ("voltou! tava
explorando sozinho aqui") e o comentário periódico é reagendado para ele não
falar duas vezes seguidas. Isso substituiu um `useInactivity` no renderer que
só enxergava atividade dentro do próprio overlay — quem trabalhasse a manhã
toda em outra janela aparecia "dormindo" depois de 2 min.

**Personalidade fora do chat:** a cada parada, `creature.ts` sorteia um humor
(`curious` / `content` / `bored`, ou nenhum — o peso favorece a cara neutra) e,
com ~35% de chance, um cacoete de corpo de 1,5 s (`stretch`, `yawn`,
`scratch`, `sniff`). É o que evita ele ficar com a mesma cara o tempo todo
quando o agente não está fazendo nada.

**Custo:** medido nesta máquina, andando, ~13% de CPU; o piso do Electron com
ele parado já é ~8%. Sem GPU utilizável, mover uma janela transparente
always-on-top é recomposição por software. `OVERLAY_TICK_MS=100` derruba para
~10% com um passo mais picotado. Religar a aceleração de GPU aqui **piorou**
(17%), por isso ela segue desligada.

## Expressões do mascote

O orb é o único canal de status quando o painel está fechado, então ele muda de
cara conforme o que está acontecendo. A ordem abaixo é a de precedência: a
primeira que casar vence ([mood.ts](src/renderer/mood.ts)).

| Cara | Quando | Olhos |
|---|---|---|
| `held` | você está segurando ele com o mouse | blocos altos de susto, pernas chutando |
| `noAuth` | falta credencial | `▬` e `<`, corpo cinza |
| `error` | erro no turno | `X X`, corpo vermelho |
| `looking` | acabou de capturar sua janela | blocos bem maiores + flash |
| `waiting` | pedindo Permitir/Negar | retângulos vazados, com pulso |
| `working` | rodando comando / editando arquivo | fendas |
| `thinking` | gerando resposta | blocos erguidos |
| `done` | turno acabou (~2,5s, painel fechado) | `^ ^` |
| `attentive` | painel aberto, parado | blocos mais altos |
| `recharging` | janela de 5 h em 100%; esperando num canto | barras varrendo como carregamento, corpo apagado |
| `sleeping` | ausente da máquina (~150 s sem mouse/teclado) | tracinhos baixos, apagado |
| `curious` | sorteada numa parada | olhos arregalados, pisca mais rápido |
| `content` | sorteada numa parada | sorriso raso, respiração longa |
| `bored` | sorteada numa parada | pálpebras caídas de lado |
| `idle` | resto | **blocos pretos** (a cara canônica) |

As três do meio são "expressões de personalidade": não vêm do agente, e sim
do motor de comportamento, sorteadas a cada parada.

`held` fica no topo da cascata: manipulação direta é o retorno mais importante
enquanto acontece, e é transitória — soltou, o estado real reaparece na hora.
O sinal é local do renderer (`onHeldChange` no `Orb`), não vem por IPC, para a
reação ser imediata no apertar do botão. As duas pernas usam períodos
diferentes (0,26 s e 0,34 s) de propósito: sincronizadas pareceriam marcha,
dessincronizadas parecem chute de bicho pendurado.

A cara normal é a do adesivo: dois blocos pretos. A família `idle` /
`thinking` / `attentive` / `held` compartilha esse formato — muda só a altura e
a posição — para a identidade não se perder a cada troca de estado. Truque de
desenho em [mascot.ts](src/shared/mascot.ts): um segmento vertical com traço
grosso e ponta reta (`butt`) já vira um retângulo cheio, então o bloco cabe no
mesmo mecanismo de path das outras expressões, sem caso especial.

### Como uma cara vira outra

Trocar o `d` dos olhos no mesmo quadro em que o humor muda é um corte seco bem
no meio da única parte do mascote que carrega emoção. São dois caminhos, e
quem escolhe é [useMascotEyes.ts](src/renderer/hooks/useMascotEyes.ts):

- **Dentro da família de blocos, interpola.** Como as quatro caras são a mesma
  barra em alturas diferentes, o renderer desenha sempre a barra canônica e
  chega nas outras por `transform` — que o CSS anima (260 ms, com um exagero
  de alguns pixels no fim, para assentar em vez de parar seco). Por isso as
  alturas moram em números (`blockEyes`) e não num `d` escrito à mão: path e
  morph escritos separados podiam discordar, e a discordância só apareceria no
  meio da transição.
- **Fora dela, pisca.** Um `X` e um sorriso não têm como se corresponder ponto
  a ponto, então a troca acontece com a pálpebra fechada — fecha em 90 ms,
  troca o path, abre em 160 ms. É como desenho animado muda de expressão.

Duas consequências que valem lembrar ao mexer:

- **Quatro grupos aninhados nos olhos** (`lid` → `eyes` → `gaze` → `shape`),
  um `transform` para cada trabalho: piscada de troca, humor, direção do
  olhar e morph. Empilhar dois deles no mesmo elemento faria a última regra do
  CSS a casar apagar a outra — foi por isso que `gaze` já existia separado.
- **Rajada de trocas vira corte seco.** Num turno com várias ferramentas o
  humor pula `working` ↔ `thinking` a cada chamada, às vezes com menos de meio
  segundo entre elas; piscando em todas, ele passaria boa parte do turno de
  olho fechado (`MIN_LID_GAP_MS`).

`waiting` cobre uma lacuna real: com o painel fechado, um pedido de permissão
travaria o turno sem nenhum aviso na tela.

Para inspecionar comportamento difícil de provocar, force por variável de
ambiente (só em dev):

| Variável | Para quê |
|---|---|
| `OVERLAY_MOOD=error` | fixa uma expressão (qualquer chave de `EYES`) |
| `OVERLAY_QUIRK=stretch` | fixa o cacoete sorteado a cada parada |
| `OVERLAY_AWAY_AFTER_S=5` | encurta o limiar de ausência, para testar o "voltou!" em segundos |
| `OVERLAY_FIRST_SPEAK_MS=6000` | adianta a primeira fala |
| `OVERLAY_TICK_MS=100` | baixa a taxa de quadros da caminhada |
| `OVERLAY_MODEL=claude-opus-5` | troca o modelo do chat (padrão: `claude-sonnet-5`) |
| `OVERLAY_SPEND_GATE=deciding` | força o portão de gasto (`deciding`/`allowed`/`blocked`) |

Cacoetes rodam **uma vez só** (1,5 s), então para vê-los numa captura é
preciso pegar a janela certa — uma rajada de quadros a cada 250 ms funciona.

## Ver a tela

Quando você manda uma mensagem no painel, ele anexa uma **captura da janela
ativa** para responder sabendo o que você está vendo
([vision.ts](src/main/vision.ts)).

As regras, todas verificadas:

- **Só a janela ativa**, nunca o monitor inteiro. Se nenhuma janela casar
  (foi fechada, mudou de título), a mensagem vai **sem imagem** — nunca cai
  para "captura a tela toda".
- **Zero captura automática.** Só acontece no envio de uma mensagem sua. O
  comentário espontâneo de ~5 min continua local, sem imagem e sem custo.
- **Nada em disco.** O JPEG existe em memória até virar a chamada da API.
  `ChatMessage` guarda só `sawScreen: boolean` — se o base64 entrasse ali, o
  `electron-store` gravaria suas telas em
  `~/.config/claude-overlay/claude-overlay.json`.
- **Dá para ver quando ele olhou:** o mascote dá um "flash" (mood `looking`) e
  a mensagem ganha o selo "👁 viu a tela", que fica no histórico.
- **Botão-olho no compositor** liga/desliga por mensagem (lembrado entre
  sessões). Sem ele, até um "obrigado" mandaria ~1.500 tokens de imagem, e não
  haveria como fazer uma pergunta de acompanhamento sem reenviar a tela.

Dois detalhes não óbvios:

**Qual janela capturar.** Quando você digita no painel, a janela em foco é o
*próprio overlay* — capturar "a ativa" fotografaria o chat. O alvo vem de
`watcher.currentTitle()`, que já ignora `'Claude Overlay'` e por isso guarda a
última janela real que você usou. Como o poll é de 20 s, `watcher.refreshNow()`
relê o título logo antes de capturar, senão trocar de janela e perguntar na
sequência miraria a janela anterior.

**O enquadramento do texto importa.** Sem dizer explicitamente que a imagem é
uma captura ao vivo tirada naquele instante, o modelo responde com ressalva
("não estou vendo sua tela, só uma imagem anexada") — tecnicamente correto e
confuso na prática. O prefixo montado em [agent.ts](src/main/agent.ts) resolve
isso.

## Observar o que você faz

Dois modos, em [observer.ts](src/main/observer.ts). Ligue em **"Observar o que
eu faço"** na bandeja — **começa desligado**, porque observar consome a mesma
cota do seu Claude Code.

**Ambiente ("de boa").** A cada 10 s ele tira uma miniatura de 48×48 da janela
ativa e compara com a anterior — local e de graça. Só gasta uma chamada de LLM
quando a tela mudou de verdade (>6%) e já passaram 2 min da última. Mantém uma
noção do que você está fazendo e **só fala quando tem algo útil** (viu um erro,
percebeu travamento); troca de aba não vira comentário.

**Foco ("veja esse fluxo").** Você fala no painel e o próprio Claude chama a
ferramenta `observar_fluxo` ([tools.ts](src/main/tools.ts)) — não há botão, a
linguagem natural é a interface. Ele passa a olhar a cada 15 s por N minutos,
montando um passo a passo que depois lê com `ler_observacoes` para explicar ou
agir.

### Os números, medidos

| | Valor |
|---|---|
| Modelo das olhadas | Haiku 4.5 (o chat do painel roda em Sonnet) |
| Custo por olhada | ~US$ 0,002 em regime (cache quente) |
| Latência | ~7 s |
| Ambiente | ~10-25 olhadas/hora de uso ativo |

**Desligar o *thinking* foi o que tornou isso viável:** de 11,2 s → 7,0 s e de
468 → 106 tokens de saída (369 eram raciocínio), com a mesma qualidade para uma
frase de resumo.

### Freio de cota

O SDK emite `rate_limit_event` com `utilization` e `resetsAt`, e o observador
se auto-freia: acima de 60% ele dobra o intervalo, acima de 75% só aceita modo
foco (sob seu pedido), e em `rejected` suspende até a janela virar. Isso existe
porque travar seu trabalho de verdade seria muito pior do que deixar de
comentar alguma coisa.

Para depurar as decisões: `OVERLAY_DEBUG_OBSERVER=1 npm run dev` mostra por que
cada batida gastou ou pulou a olhada.

### Duas armadilhas que apareceram testando

O modelo tentou rodar **`Bash sleep 125`** para "aguardar a janela de
observação" — turno travado e gasto à toa. A mensagem de retorno de
`observar_fluxo` agora diz explicitamente para não esperar e encerrar o turno.

E o `systemPrompt` do chat usa `{ type: 'preset', preset: 'claude_code',
append }`. Uma string crua **substituiria** todo o prompt do Claude Code,
levando junto o comportamento de edição de arquivos e permissões.

## Permissões: ele age sozinho, dentro de regras escritas

Não há card de Permitir/Negar. Um mascote que interrompe a cada comando não é
companhia, é formulário. No lugar da pergunta há duas camadas:

- **[REGRAS.md](REGRAS.md)** — o contrato de comportamento, injetado no
  `systemPrompt` a cada conversa. Diz o que ele faz sem perguntar, o que nunca
  faz, e o que faz com cuidado. É onde se ajusta o comportamento: editar o
  arquivo e clicar em "Nova conversa" já vale, sem reiniciar o app
  (`ensureStarted` relê a cada `query` nova).
- **[guard.ts](src/main/guard.ts)** — a trava dura, em código. Recusa um
  punhado de ações destrutivas independentemente do modelo cooperar: `sudo`,
  `rm -rf` na raiz ou na home, `mkfs`/`dd` em dispositivo, desligar a máquina,
  `curl | sh`, `git push --force`, escrita em `~/.ssh` e afins, leitura de
  chave privada.

A divisão é proposital: prompt é persuasão, não garantia. Tudo que não pode
depender de o modelo obedecer está no `guard.ts`; o resto — avisar antes de
apagar em massa, não vazar arquivo privado, preferir mudanças reversíveis —
vive só no `.md`, porque é julgamento e não dá para expressar em regex.

**As duas metades andam juntas:** a seção "O que você nunca faz" do `REGRAS.md`
espelha a lista do `guard.ts` de propósito, para ele saber da trava de antemão
em vez de gastar turno batendo nela. Mexeu numa, mexa na outra.

### Por que um hook `PreToolUse`, e não `bypassPermissions`

O gate é um hook `PreToolUse` registrado nas `options` do SDK: veredito `allow`
roda a ferramenta sem card nenhum, `deny` a faz falhar com uma razão legível,
que volta ao modelo e vira explicação natural na resposta.

`permissionMode: 'bypassPermissions'` seria o caminho óbvio para tirar as
perguntas, mas desliga o controle inteiro e não sobraria onde aplicar a trava.
E o hook não é só conveniência — é o **único** ponto confiável: hooks e regras
de permissão da máquina (`~/.claude/settings.json`) resolvem **antes** do
`canUseTool`, então uma trava montada sobre `canUseTool` teria um furo real —
ferramenta auto-aprovada por regra local nunca chegaria nela. Sobre o hook,
chega.

O caminho de permissão interativa ficou **dormente, não removido** (o mapa
`pending`, `resolvePermission`, o card no `ChatPanel`, o canal de IPC). É o
caminho de volta se um dia se quiser uma faixa intermediária: o hook devolve
`'ask'` em vez de `'allow'` e a UI volta a funcionar sem escrever nada novo.

### Modelo

O chat roda em **Sonnet** (`claude-sonnet-5`), fixado em `CHAT_MODEL` no
[agent.ts](src/main/agent.ts) — rápido e bom em tudo. Antes nenhum `model` era
passado e a sessão caía no default da CLI, que pode mudar sem aviso.
`OVERLAY_MODEL=<id>` troca o modelo sem editar código.

## Decisões não óbvias (validadas neste ambiente: Kali, X11, xfwm4)

- **A caixa se adapta ao canto onde o mascote está.** O painel e o balão
  crescem para o lado que couber na tela, e o mascote ocupa o canto oposto da
  janela (`chooseCorner` em [window.ts](src/main/window.ts)). Antes eles
  cresciam sempre para cima e para a esquerda: perto de uma borda o clamp na
  área útil empurrava a janela inteira e, como a âncora acompanha o clamp
  (para as trocas de layout não acumularem desvio), **o mascote saía do
  lugar** ao abrir o chat. O canto é decidido *antes* de trocar o layout, e o
  CSS espelha a mesma escolha via `data-corner` — se os dois discordarem, o
  desenho sai fora do recorte.

- **Click-through usa `win.setShape()`, não `setIgnoreMouseEvents()`.**
  Os dois caminhos para reativar o hit-testing depois de ignorar o mouse não
  funcionam aqui: `screen.getCursorScreenPoint()` para de atualizar enquanto a
  janela ignora eventos, e `{ forward: true }` não entrega `mousemove` ao
  renderer. Qualquer um dos dois viraria beco sem saída — uma vez ignorando,
  o app nunca saberia que o cursor voltou. `setShape` recorta a janela no
  círculo do orb: dentro recebe eventos normalmente (inclusive `:hover` do
  CSS), fora os cliques caem na janela de trás. Sem polling e sem estado.
  Defina `OVERLAY_NO_CLICKTHROUGH=1` para desligar o recorte se algum outro
  window manager se comportar mal.

- **A silhueta do mascote vive em `src/shared/mascot.ts`.** É a fonte única
  usada por três lugares: o SVG do renderer, o recorte `setShape` da janela e
  o ícone da bandeja. Como o mascote é só de retângulos, o recorte é exato.
  Consequência: nada pode ser pintado fora da silhueta — sombra, `scale > 1` e
  qualquer deslocamento do corpo seriam cortados (as abas encostam nas bordas
  da janela). Por isso o corpo só **encolhe**, com `transform-origin: bottom
  center` — é assim que o "quicar" é feito, por squash. Movimento livre só nos
  olhos, que ficam bem dentro do corpo.

- **Cuidado com nomes de `@keyframes` no CSS.** As animações do mascote e as do
  painel dividem um arquivo só, e uma definição posterior com o mesmo nome
  vence a anterior sem aviso: os olhos chegaram a rodar o `blink` do cursor de
  digitação (um fade de opacidade), parecendo sonolentos. Os do mascote usam
  prefixo próprio (`eye-blink`).

- **O orb não usa `-webkit-app-region: drag`.** Uma região de arraste nativa
  engole o `mousedown` e o `onClick` nunca dispara, deixando o orb impossível
  de abrir. O arraste é feito manualmente (pointer events → IPC →
  `setPosition`), tratando como clique o gesto em que o ponteiro não andou.

- **`setVisibleOnAllWorkspaces` precisa vir depois do `show()`.** Chamado
  antes do mapeamento da janela, o xfwm4 ignora e a janela não fica sticky.

- **`main` em ESM, `preload` em CJS.** O preload em ESM exigiria
  `sandbox: false`; emitimos CJS para manter o sandbox ligado.

- **Sem `tray.on('click')`.** O evento de clique da bandeja não é consistente
  entre desktops Linux; o menu de contexto é o caminho confiável.

- **Nunca use `allowedTools` com nomes simples** em `agent.ts`: entradas
  simples auto-aprovam a ferramenta inteira e curto-circuitam o `canUseTool`,
  deixando o gate de permissão sem efeito.

- Rodando dentro do terminal do VS Code/Cursor, `ELECTRON_RUN_AS_NODE=1` vaza
  do ambiente e faz o binário do Electron rodar como Node puro (sem GUI). Os
  scripts `dev`/`start` limpam essa variável.

## Estrutura

```
src/
├─ main/       index (bootstrap) · window (janela/shape/arraste) · usage (medidor)
│              agent (SDK, streaming) · guard (trava dura) · ipc · tray · store
├─ preload/    contextBridge: API segura para o renderer
├─ renderer/   Orb · ChatPanel · MessageInput · mood (expressões)
│              hooks/useAgentStream · hooks/useMascotEyes (troca de cara)
└─ shared/     ipc (contrato dos canais) · mascot (silhueta e olhos)
```

## Backlog (fora do escopo desta fase)

- **Fase 2**: múltiplas conversas/sessões; drag-and-drop de arquivos; seleção
  de modelo pela UI; edição do `REGRAS.md` pela bandeja; renderização de
  markdown nas respostas (hoje o texto sai cru, com `**` visível).
- **Fase 3**: empacotamento AppImage/.deb (o auto-start já está feito; depois
  de empacotar, o lançador deve apontar para o binário instalado em vez do
  `node_modules` do projeto).
  Ao empacotar, conferir se o motor nativo do SDK precisa de `asarUnpack`.
- **Fase 4**: macOS já rodando (ver a seção "macOS"); falta empacotar
  (`.app`/`.dmg`, autostart assinado) e Windows continua sem nenhuma
  implementação — o fallback por coordenada de WhatsApp (xdotool) também
  segue Linux-only, sem prioridade enquanto o caminho CDP cobrir a maioria
  dos casos.
- Captura de tela **automática/contínua**: continua fora. O que existe é
  captura sob pedido, no envio de mensagem (seção "Ver a tela").
