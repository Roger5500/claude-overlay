import { join } from 'node:path'
import { BrowserWindow, screen, shell } from 'electron'
import {
  Channels,
  type Corner,
  ORB_SIZE,
  PANEL_GAP,
  PANEL_HEIGHT,
  PANEL_WIDTH,
  SPEECH_GAP,
  SPEECH_HEIGHT,
  SPEECH_HEIGHT_ASK,
  SPEECH_WIDTH,
  THOUGHT_GAP,
  THOUGHT_SIZE
} from '../shared/ipc.js'
import { mascotShapeRects } from '../shared/mascot.js'
import { getOrbPosition, setOrbPosition } from './store.js'

/** Altura total da janela quando o painel esta aberto (painel + gap + orb). */
const EXPANDED_HEIGHT = PANEL_HEIGHT + PANEL_GAP + ORB_SIZE
/** Altura total quando o balao de fala esta aberto. */
/** Altura do balao no momento: comentario solto ou pergunta esperando resposta. */
function speechBoxHeight(): number {
  return speechAsking ? SPEECH_HEIGHT_ASK : SPEECH_HEIGHT
}

/**
 * A janela tem quatro tamanhos. O mascote ocupa um canto diferente em cada um,
 * mas a posicao dele na tela (`anchor`) nunca muda por causa disso.
 */
type Layout = 'orb' | 'panel' | 'speech' | 'thought'

interface Point {
  x: number
  y: number
}

interface Rect extends Point {
  width: number
  height: number
}

let win: BrowserWindow | null = null
let layout: Layout = 'orb'
let speechCorner: Corner = 'bottom-left'
let panelCorner: Corner = 'bottom-right'
/** Balao com pergunta: precisa de mais altura que um comentario solto. */
let speechAsking = false

/**
 * Posicao do mascote na tela — a fonte de verdade.
 *
 * Guardada explicitamente, e nao derivada dos bounds da janela, porque cada
 * layout coloca o mascote num canto diferente e o clamp na area util desloca a
 * janela. Derivar levaria o mascote a andar sozinho a cada troca de layout.
 */
let anchor: Point = { x: 0, y: 0 }

function layoutSize(l: Layout): { width: number; height: number } {
  if (l === 'panel') return { width: PANEL_WIDTH, height: EXPANDED_HEIGHT }
  if (l === 'speech') {
    return { width: SPEECH_WIDTH, height: speechBoxHeight() + SPEECH_GAP + ORB_SIZE }
  }
  if (l === 'thought') {
    return { width: ORB_SIZE, height: THOUGHT_SIZE + THOUGHT_GAP + ORB_SIZE }
  }
  return { width: ORB_SIZE, height: ORB_SIZE }
}

function cornerFor(l: Layout): Corner {
  return l === 'panel' ? panelCorner : speechCorner
}

/**
 * Onde o mascote fica dentro da janela, derivado do canto escolhido.
 *
 * O canto e escolhido por `chooseCorner` conforme o espaco livre, entao a
 * caixa cresce sempre para o lado que cabe — e o mascote nao precisa sair do
 * lugar para a janela caber na tela.
 */
function mascotOffset(l: Layout): Point {
  if (l === 'orb') return { x: 0, y: 0 }
  const { width, height } = layoutSize(l)
  const corner = cornerFor(l)
  return {
    x: corner.endsWith('right') ? width - ORB_SIZE : 0,
    // O balao de pensamento e o unico que NAO deriva o eixo Y do canto: ele
    // fica sempre ACIMA da cabeca, entao o mascote fica sempre embaixo da
    // janela. Isso so e seguro porque, no modo de espera, ele estaciona num
    // canto INFERIOR da tela (ver `nearestCorner` em creature.ts) — ha folga
    // acima, e o clamp de `applyBounds` nao empurra a janela (o que reescreveria
    // a ancora e deslocaria o mascote de vez).
    y: l === 'thought' || corner.startsWith('bottom') ? height - ORB_SIZE : 0
  }
}

/**
 * Escolhe o canto do mascote pelo espaco livre a partir da posicao dele.
 *
 * "Cabe a direita" significa que a caixa pode crescer para a direita, logo o
 * mascote fica na esquerda da janela — e vice-versa nos dois eixos.
 */
function chooseCorner(l: Layout): Corner {
  const area = workAreaFor(anchor)
  const { width, height } = layoutSize(l)
  const fitsRight = anchor.x + width <= area.x + area.width
  const fitsBelow = anchor.y + height <= area.y + area.height
  const h = fitsRight ? 'left' : 'right'
  const v = fitsBelow ? 'top' : 'bottom'
  return `${v}-${h}` as Corner
}

function workAreaFor(p: Point): Rect {
  const { workArea } = screen.getDisplayNearestPoint(p)
  return workArea
}

function clampToWorkArea(bounds: Rect): Rect {
  const area = workAreaFor({ x: bounds.x, y: bounds.y })
  return {
    width: bounds.width,
    height: bounds.height,
    x: Math.round(Math.min(Math.max(bounds.x, area.x), area.x + area.width - bounds.width)),
    y: Math.round(Math.min(Math.max(bounds.y, area.y), area.y + area.height - bounds.height))
  }
}

function defaultAnchor(): Point {
  const { workArea } = screen.getPrimaryDisplay()
  return {
    x: workArea.x + workArea.width - ORB_SIZE - 40,
    y: workArea.y + workArea.height - ORB_SIZE - 80
  }
}

// ---------------------------------------------------------------------------
// Recorte (click-through)
// ---------------------------------------------------------------------------

/**
 * Recorta a janela usando `setShape`.
 *
 * Por que shape e nao `setIgnoreMouseEvents`: nesta plataforma (X11/Ozone) os
 * dois caminhos para reativar o hit-testing depois de ignorar o mouse estao
 * indisponiveis — `screen.getCursorScreenPoint()` para de atualizar enquanto a
 * janela ignora eventos, e `{ forward: true }` nao entrega mousemove ao
 * renderer. Qualquer um dos dois viraria um beco sem saida: uma vez ignorando,
 * o app nunca saberia que o cursor voltou.
 *
 * Com shape o recorte e estatico e exato: dentro dele a janela recebe eventos
 * normalmente, fora dele os cliques caem na janela de tras.
 */
function applyShape(): void {
  if (!win || win.isDestroyed()) return
  if (process.env['OVERLAY_NO_CLICKTHROUGH']) {
    // No macOS nao ha recorte para "desligar" (nunca usamos setShape) — o
    // que existe e o modo ignora-mouse abaixo; desligar a var de ambiente
    // significa nunca ignorar, ou seja, a janela sempre solida.
    if (process.platform === 'darwin') win.setIgnoreMouseEvents(false)
    return
  }

  if (process.platform === 'darwin') {
    applyMacClickThrough()
    return
  }

  if (layout === 'panel') {
    const { width, height } = layoutSize('panel')
    win.setShape([{ x: 0, y: 0, width, height }])
    return
  }
  if (layout === 'speech') {
    // Balao inteiro (retangulo) mais o mascote no canto. Com o mascote em
    // cima, o balao fica ABAIXO dele — o recorte tem que acompanhar, senao a
    // caixa sai desenhada fora da regiao visivel.
    const bubbleY = speechCorner.startsWith('top') ? ORB_SIZE + SPEECH_GAP : 0
    win.setShape([
      { x: 0, y: bubbleY, width: SPEECH_WIDTH, height: speechBoxHeight() },
      ...mascotShapeRects(ORB_SIZE, mascotOffset('speech'))
    ])
    return
  }
  if (layout === 'thought') {
    // O balao fica sempre no topo da janela (o mascote e que desce), entao o
    // retangulo dele nao depende do canto. So a largura do balao entra no
    // recorte — sobra invisivel aqui viraria um capturador de cliques ao lado
    // do mascote, que e justamente o que o recorte existe para evitar.
    win.setShape([
      { x: 0, y: 0, width: ORB_SIZE, height: THOUGHT_SIZE },
      ...mascotShapeRects(ORB_SIZE, mascotOffset('thought'))
    ])
    return
  }
  win.setShape(mascotShapeRects(ORB_SIZE))
}

/**
 * Equivalente macOS do recorte de clique acima — `win.setShape()` so existe
 * no Windows/Linux, entao o macOS usa `setIgnoreMouseEvents` no lugar.
 *
 * Com o painel aberto ele ocupa quase a janela inteira, entao fica sempre
 * solido, sem depender de hover. Nos outros layouts (so o orb, ou orb +
 * balao) a janela ignora clique por padrao — atravessa para a janela de
 * tras — e so volta a responder quando o renderer avisa, via
 * `setHoverSolid`, que o ponteiro esta sobre uma forma visivel (ver
 * `onPointerEnter`/`onPointerLeave` em `Orb.tsx`/`SpeechBubble.tsx`/
 * `ThoughtBubble.tsx`). `{ forward: true }` mantem `mousemove`/
 * `mouseenter`/`mouseleave` chegando ao renderer mesmo ignorando — sem isso
 * o hover nunca dispararia e a janela ficaria travada em "atravessa"
 * para sempre.
 */
function applyMacClickThrough(): void {
  if (!win || win.isDestroyed()) return
  if (layout === 'panel') {
    win.setIgnoreMouseEvents(false)
    return
  }
  win.setIgnoreMouseEvents(true, { forward: true })
}

/**
 * Chamado pelo renderer (via IPC) quando o ponteiro entra ou sai de uma
 * forma visivel — a metade macOS do recorte de clique. Sem efeito nas outras
 * plataformas (elas usam `setShape`, que nao depende de hover) e sem efeito
 * com o painel aberto (ja fica sempre solido em `applyMacClickThrough`).
 */
export function setHoverSolid(solid: boolean): void {
  if (!win || win.isDestroyed()) return
  if (process.platform !== 'darwin') return
  if (process.env['OVERLAY_NO_CLICKTHROUGH']) return
  if (layout === 'panel') return
  win.setIgnoreMouseEvents(!solid, { forward: true })
}

/**
 * Roda `action` com a janela do overlay temporariamente invisivel ao mouse,
 * restaurando o recorte normal ao terminar (mesmo se `action` lancar).
 *
 * Existe por causa de um bug real de envio no WhatsApp: a janela do overlay
 * e `alwaysOnTop` no nivel `screen-saver` e, com o painel aberto,
 * `applyShape()` a recorta como um retangulo solido — que engole qualquer
 * clique sintetico mirado na janela de tras. O `xdotool` reportava sucesso
 * (o comando rodou), a mensagem nunca era digitada, e o app dizia que tinha
 * enviado. Um `setShape([])` (lista vazia = area clicavel nenhuma) faz os
 * cliques atravessarem durante a automacao.
 *
 * Isto **nao** contradiz a decisao documentada acima de preferir `setShape`
 * a `setIgnoreMouseEvents`: aquele problema era nao conseguir detectar o
 * cursor voltando depois de ignorar o mouse (dependia de rastrear o
 * cursor do usuario). Aqui a janela cega dura alguns milissegundos, e quem
 * a fecha e o proprio `finally` — nao ha cursor nenhum para rastrear.
 */
export async function withClickThrough<T>(action: () => Promise<T>): Promise<T> {
  if (!win || win.isDestroyed() || process.env['OVERLAY_NO_CLICKTHROUGH']) return action()
  // So existe para a automacao por xdotool (X11) engolir o proprio clique —
  // caminho que nunca roda no macOS (sem xdotool, `chatSender.ts` recusa
  // antes de chegar aqui). Nada a fazer no `setShape`, que e Windows/Linux.
  if (process.platform === 'darwin') return action()
  win.setShape([])
  try {
    // O recorte vazio precisa chegar ao servidor X antes do clique; sem esta
    // folga o clique pode ser processado com a forma antiga ainda valendo.
    await new Promise((resolve) => setTimeout(resolve, 50))
    return await action()
  } finally {
    applyShape()
  }
}

// ---------------------------------------------------------------------------
// Posicionamento
// ---------------------------------------------------------------------------

let appliedSize: { width: number; height: number } | null = null

/** Reposiciona a janela a partir da ancora, sem mexer no recorte. */
function applyBounds(): void {
  if (!win || win.isDestroyed()) return
  const size = layoutSize(layout)
  const off = mascotOffset(layout)
  const clamped = clampToWorkArea({ x: anchor.x - off.x, y: anchor.y - off.y, ...size })

  // Caminhando, so a posicao muda. `setPosition` evita o caminho de resize do
  // `setBounds`, que e bem mais caro quando roda dezenas de vezes por segundo.
  if (appliedSize && appliedSize.width === size.width && appliedSize.height === size.height) {
    win.setPosition(clamped.x, clamped.y)
  } else {
    win.setBounds(clamped)
    appliedSize = { ...size }
  }
  // O clamp pode ter deslocado a janela; a ancora acompanha a realidade para
  // as trocas de layout nao acumularem desvio.
  anchor = { x: clamped.x + off.x, y: clamped.y + off.y }
}

function setLayout(next: Layout): void {
  if (!win || win.isDestroyed() || next === layout) return
  layout = next
  applyBounds()
  applyShape()
}

/** Move o mascote na tela. Usado pelo motor de movimento. */
export function moveMascotTo(x: number, y: number): void {
  anchor = { x, y }
  applyBounds()
}

export function getMascotPosition(): Point {
  return { ...anchor }
}

/** Limites em que o mascote pode caminhar (area util menos o proprio corpo). */
export function walkableArea(): Rect {
  const area = workAreaFor(anchor)
  return {
    x: area.x,
    y: area.y,
    width: Math.max(1, area.width - ORB_SIZE),
    height: Math.max(1, area.height - ORB_SIZE)
  }
}

export function persistPosition(): void {
  setOrbPosition({ ...anchor })
}

// ---------------------------------------------------------------------------
// Ciclo de vida
// ---------------------------------------------------------------------------

export function createOverlayWindow(): BrowserWindow {
  anchor = getOrbPosition() ?? defaultAnchor()

  win = new BrowserWindow({
    ...clampToWorkArea({ ...anchor, width: ORB_SIZE, height: ORB_SIZE }),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: true,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // mostrado so quando o conteudo estiver pronto, evita flash preto
    show: false,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  // 'screen-saver' e o nivel mais alto: fica acima de docks e paineis.
  win.setAlwaysOnTop(true, 'screen-saver')

  win.on('closed', () => {
    win = null
  })

  // Links externos abrem no navegador, nunca dentro do overlay.
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  win.once('ready-to-show', () => {
    win?.show()
    // Precisa vir depois do mapeamento da janela: chamado antes do show() o
    // xfwm4 ignora o pedido e a janela nao fica sticky.
    win?.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    applyShape()
  })

  // Janela sem moldura e sem devtools: erros do renderer sao invisiveis tanto
  // em dev quanto no build de producao (autostart roda so o build). Espelha
  // o console do renderer no log do processo main nos dois casos.
  win.webContents.on('console-message', (e) => {
    console.log(`[renderer:${e.level}] ${e.message} (${e.sourceId}:${e.lineNumber})`)
  })
  win.webContents.on('did-fail-load', (_e, errorCode, errorDescription) => {
    console.log(`[renderer] falha ao carregar: ${errorCode} ${errorDescription}`)
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    // OVERLAY_MOOD forca uma expressao do mascote (ver renderer/devMood.ts):
    // so em dev, para inspecionar estados dificeis de provocar.
    const mood = process.env['OVERLAY_MOOD']
    void win.loadURL(mood ? `${devUrl}?mood=${encodeURIComponent(mood)}` : devUrl)
  } else {
    void win.loadFile(join(import.meta.dirname, '../renderer/index.html'))
  }

  return win
}

export function getWindow(): BrowserWindow | null {
  return win
}

// ---------------------------------------------------------------------------
// Painel de chat
// ---------------------------------------------------------------------------

export function isPanelOpen(): boolean {
  return layout === 'panel'
}

export function setPanelOpen(open: boolean): void {
  if (!win || win.isDestroyed() || open === isPanelOpen()) return
  // O canto precisa ser decidido ANTES de trocar o layout: e ele que define
  // para onde o painel cresce, e portanto se o mascote precisa ou nao sair
  // do lugar para a janela caber na tela.
  if (open) panelCorner = chooseCorner('panel')
  setLayout(open ? 'panel' : 'orb')
  if (open) win.focus()
  else persistPosition()
  win.webContents.send(Channels.panelOpenChanged, { open, corner: panelCorner })
}

export function togglePanel(): void {
  setPanelOpen(!isPanelOpen())
}

// ---------------------------------------------------------------------------
// Balao de fala
// ---------------------------------------------------------------------------

/**
 * Abre ou fecha o balao. O lado e escolhido pelo espaco disponivel: perto da
 * borda direita o balao cresce para a esquerda, e vice-versa.
 */
export function setSpeechOpen(open: boolean, asking = false): Corner {
  if (!win || win.isDestroyed() || isPanelOpen()) return speechCorner
  if (open) {
    // Pergunta precisa de mais altura: cabem os botoes e o campo de resposta.
    // Definir antes de escolher o canto, porque a altura muda o que cabe.
    speechAsking = asking
    speechCorner = chooseCorner('speech')
    setLayout('speech')
  } else {
    setLayout('orb')
  }
  return speechCorner
}

export function isSpeaking(): boolean {
  return layout === 'speech'
}

// ---------------------------------------------------------------------------
// Balao de pensamento (modo de espera da cota)
// ---------------------------------------------------------------------------

/**
 * Abre ou fecha o balao de pensamento — a moeda girando enquanto ele espera a
 * cota voltar.
 *
 * Reusa a mesma maquina do balao de fala (`setLayout` -> `applyBounds` +
 * `applyShape`); o que muda e so o tamanho da caixa e o fato de ela ficar
 * sempre acima da cabeca.
 *
 * O canto ainda e escolhido por `chooseCorner`, mas so o eixo horizontal
 * importa aqui (para o balao crescer para o lado que cabe); o vertical e
 * ignorado por `mascotOffset`, que fixa o mascote embaixo.
 */
export function setThoughtOpen(open: boolean): Corner {
  if (!win || win.isDestroyed() || isPanelOpen()) return speechCorner
  if (open) {
    speechCorner = chooseCorner('thought')
    setLayout('thought')
  } else if (layout === 'thought') {
    // So fecha se o balao aberto for o de pensamento: fechar as cegas
    // atropelaria um balao de fala que tenha aberto no meio.
    setLayout('orb')
  }
  return speechCorner
}

export function isThinkingBubbleOpen(): boolean {
  return layout === 'thought'
}

// ---------------------------------------------------------------------------
// Arraste
// ---------------------------------------------------------------------------

let dragOrigin: Point | null = null

/**
 * O mascote nao usa `-webkit-app-region: drag`: uma regiao de arraste nativa
 * engole o mousedown e o clique nunca chega ao elemento, o que impediria abrir
 * o painel. O renderer controla o arraste e envia os deltas para ca.
 */
export function dragStart(): void {
  if (!win || win.isDestroyed()) return
  dragOrigin = { ...anchor }
}

export function dragMove(dx: number, dy: number): void {
  if (!dragOrigin) return
  moveMascotTo(dragOrigin.x + dx, dragOrigin.y + dy)
}

export function dragEnd(): void {
  dragOrigin = null
  persistPosition()
}

export function isDragging(): boolean {
  return dragOrigin !== null
}

/** Usado pelo tray: esconde/mostra a janela inteira. */
export function toggleVisibility(): void {
  if (!win || win.isDestroyed()) return
  if (win.isVisible()) {
    win.hide()
  } else {
    win.show()
    applyShape()
  }
}

export function isVisible(): boolean {
  return win !== null && !win.isDestroyed() && win.isVisible()
}
