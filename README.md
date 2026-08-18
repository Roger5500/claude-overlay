# Claude Overlay

Companheiro flutuante do Claude para Linux/X11: um orb sempre visível que
abre um painel de chat, com o Claude agindo de verdade na máquina (rodar
comandos, ler/editar arquivos) via `@anthropic-ai/claude-agent-sdk`.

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

## Iniciar junto com o sistema

Ligue/desligue pela bandeja, em **"Iniciar com o sistema"**. Ligado, o app
escreve dois arquivos ([autostart.ts](src/main/autostart.ts)):

- `~/.config/autostart/claude-overlay.desktop` — o autostart do padrão XDG,
  lido por XFCE, GNOME e KDE;
- `~/.config/claude-overlay/autostart-launch.sh` — o lançador de fato.

São dois arquivos, e não um, porque a chave `Exec` do padrão XDG trata `;` e
aspas como caracteres reservados: um `sh -c '...'` inline ali é recusado pelo
`desktop-file-validate`. Com o script à parte, o `Exec` vira um caminho
simples e a lógica de shell fica onde citação é normal. O lançador espera 5 s
(sem compositor de pé, a janela transparente sai preta) e limpa
`ELECTRON_RUN_AS_NODE` antes de subir.

`app.setLoginItemSettings()` não serve: no Electron 43 ela é
`@platform darwin,win32` e não faz nada no Linux.

**Atenção:** o autostart roda a versão **construída** (`out/`), não o servidor
de dev. Depois de mexer no código, rode `npm run build`, senão o próximo login
sobe a versão antiga. E como o caminho do projeto fica gravado no lançador,
mover a pasta quebra o autostart — abra o app uma vez de dentro da pasta nova
e ele se reescreve sozinho.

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
`thinking` / `attentive` compartilha esse formato — muda só a altura e a
posição — para a identidade não se perder a cada troca de estado. Truque de
desenho em [mascot.ts](src/shared/mascot.ts): um segmento vertical com traço
grosso e ponta reta (`butt`) já vira um retângulo cheio, então o bloco cabe no
mesmo mecanismo de path das outras expressões, sem caso especial.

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
├─ main/       index (bootstrap) · window (janela/shape/arraste)
│              agent (SDK, streaming) · guard (trava dura) · ipc · tray · store
├─ preload/    contextBridge: API segura para o renderer
├─ renderer/   Orb · ChatPanel · MessageInput · mood (expressões)
│              hooks/useAgentStream · hooks/useInactivity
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
- **Fase 4**: Windows/macOS.
- Captura de tela **automática/contínua**: continua fora. O que existe é
  captura sob pedido, no envio de mensagem (seção "Ver a tela").
