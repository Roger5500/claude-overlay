import type { MascotMood } from '../shared/mascot.js'
import {
  Channels,
  type Activity,
  type CreatureState,
  type Corner,
  type Quirk,
  type Utterance
} from '../shared/ipc.js'
import {
  getMascotPosition,
  getWindow,
  isDragging,
  isPanelOpen,
  isVisible,
  moveMascotTo,
  setSpeechOpen,
  setThoughtOpen,
  walkableArea
} from './window.js'

/**
 * O motor de comportamento: o que faz o mascote parecer um bichinho morando na
 * tela em vez de um botao flutuante.
 *
 * Mora no processo main porque e ele que controla a posicao da janela. O
 * renderer so recebe o estado resultante (andando/parado/falando, humor de
 * personalidade e cacoete do momento) e cuida da parte visual.
 */

/**
 * 20 fps por padrao.
 *
 * Cada quadro custa um reposicionamento de janela no X11, e sem GPU util isso
 * e recomposicao por software. Medido nesta maquina, andando: ~13% de CPU a
 * 20 fps e ~10% a 10 fps (o piso do Electron, parado, ja e ~8%). Baixe com
 * `OVERLAY_TICK_MS=100` para economizar bateria, ao custo de um passo mais
 * picotado.
 */
const TICK_MS = Number(process.env['OVERLAY_TICK_MS'] ?? 50)
const WALK_SPEED_PX_S = 46

/**
 * Quanto tempo ele descansa entre uma caminhada e outra.
 *
 * Parado ele nao fica congelado: o renderer continua com o gingado, o piscar
 * e o olhar vagando. Isso mantem a impressao de bicho vivo custando quase
 * nada, porque nenhuma janela se move — caminhar e a parte cara (cada quadro
 * e um reposicionamento no X11).
 */
const PAUSE_MIN_MS = 2500
const PAUSE_MAX_MS = 7000

/** Distancia minima de um novo destino, para nao dar passinhos sem sentido. */
const MIN_TRIP_PX = 120

/** Quanto tempo o balao fica aberto. */
const SPEECH_MS = 7000

// ---------------------------------------------------------------------------
// Personalidade: humor e cacoetes fora do chat
// ---------------------------------------------------------------------------

/**
 * Humor de personalidade sorteado a cada parada. `null` pesa mais: a maior
 * parte do tempo ele fica com a cara neutra (`idle`), e de vez em quando
 * "repara em algo" (curious), fica satisfeito (content) ou entedia (bored).
 */
const EXPRESSIONS: Array<MascotMood | null> = [null, null, null, 'curious', 'content', 'bored']

const QUIRKS: Quirk[] = ['stretch', 'yawn', 'scratch', 'sniff']
/** Chance de um cacoete de corpo comecar a cada nova parada. */
const QUIRK_CHANCE = 0.35
const QUIRK_MS = 1500

function pickExpression(): MascotMood | null {
  return EXPRESSIONS[Math.floor(Math.random() * EXPRESSIONS.length)] ?? null
}

let timer: NodeJS.Timeout | null = null
let activity: Activity = 'pausing'
let facing: 'left' | 'right' = 'left'
let speech: Utterance | null = null
let speechCorner: Corner = 'bottom-left'
let expression: MascotMood | null = null
let quirk: Quirk | null = null

let target: { x: number; y: number } | null = null
let waitUntil = 0
let speechUntil = 0
let quirkUntil = 0

/**
 * A cota do plano acabou (ver main/spendGate.ts).
 *
 * Nao entra no `shouldStayPut()` de proposito: ele precisa poder ANDAR ate o
 * canto antes de ficar parado. Quem trata isso e o `tick()`, que o manda para
 * o canto e so entao o congela em `recharging`.
 */
let outOfTokens = false

/** Pausado pelo usuario (menu da bandeja). */
let paused = false
/** O agente esta ocupado: ele para para "prestar atencao". */
let agentBusy = false
/** Ausencia real: mouse/teclado parados na maquina inteira (ver main/index.ts). */
let away = false

function randomBetween(min: number, max: number): number {
  return min + Math.random() * (max - min)
}

function notify(): void {
  const win = getWindow()
  if (!win || win.isDestroyed()) return
  const state: CreatureState = { activity, facing, speech, speechCorner, away, outOfTokens, expression, quirk }
  win.webContents.send(Channels.creatureChanged, state)
}

function setActivity(next: Activity): void {
  if (activity === next) return
  activity = next
  notify()
}

/**
 * Roda toda vez que ele para de andar (por chegar ao destino, por acordar, ou
 * ao fechar o balao): decide por quanto tempo fica parado e sorteia a
 * personalidade daquela parada — a cara persiste durante a caminhada
 * seguinte, so troca de novo na proxima parada.
 */
/** So em dev: forca um cacoete especifico a cada parada, para inspecionar sem depender de sorte. */
const FORCED_QUIRK = process.env['OVERLAY_QUIRK'] as Quirk | undefined

function enterPausing(now: number): void {
  waitUntil = now + randomBetween(PAUSE_MIN_MS, PAUSE_MAX_MS)
  expression = pickExpression()
  if (FORCED_QUIRK) {
    quirk = FORCED_QUIRK
    quirkUntil = now + Math.max(QUIRK_MS, PAUSE_MAX_MS)
  } else if (Math.random() < QUIRK_CHANCE) {
    quirk = QUIRKS[Math.floor(Math.random() * QUIRKS.length)]!
    quirkUntil = now + QUIRK_MS
  }
  setActivity('pausing')
}

/**
 * O canto INFERIOR mais proximo da area util.
 *
 * O lado (esquerda/direita) e o mais perto, para a viagem ser curta: sem cota,
 * cada quadro de caminhada e CPU gasta a toa, e atravessar a tela inteira para
 * "esperar" seria a pior hora de fazer isso.
 *
 * Mas a altura e sempre a de baixo, e isso nao e estetica: o balao de
 * pensamento cresce ACIMA da cabeca, e num canto de cima ele nao teria folga.
 * O clamp de `applyBounds` empurraria a janela para dentro da area util e
 * reescreveria a ancora — o mascote desceria ~54px e ficaria la, mesmo depois
 * de o balao fechar. Estacionar embaixo garante o espaco e evita o problema
 * na origem. Tambem e onde um bicho dormindo naturalmente encosta.
 */
function nearestCorner(): { x: number; y: number } {
  const area = walkableArea()
  const from = getMascotPosition()
  const left = area.x
  const right = area.x + area.width
  return {
    x: Math.abs(from.x - left) <= Math.abs(from.x - right) ? left : right,
    y: area.y + area.height
  }
}

/**
 * Sorteia um destino em qualquer lugar da area util, longe o bastante do ponto
 * atual para a caminhada valer a pena.
 */
function pickTarget(): void {
  const area = walkableArea()
  const from = getMascotPosition()
  for (let attempt = 0; attempt < 12; attempt++) {
    const candidate = {
      x: randomBetween(area.x, area.x + area.width),
      y: randomBetween(area.y, area.y + area.height)
    }
    if (Math.hypot(candidate.x - from.x, candidate.y - from.y) >= MIN_TRIP_PX) {
      target = candidate
      return
    }
  }
  // Area pequena demais para respeitar a distancia minima: aceita o ultimo.
  target = {
    x: randomBetween(area.x, area.x + area.width),
    y: randomBetween(area.y, area.y + area.height)
  }
}

/**
 * Ele so passeia quando nada mais pede atencao: nada de sair andando com o
 * painel aberto, no meio de um arraste, enquanto o agente trabalha, ou
 * enquanto voce esta ausente.
 */
function shouldStayPut(): boolean {
  return paused || agentBusy || away || isPanelOpen() || isDragging() || !isVisible()
}

/** A atividade de "parado" certa: dormindo se a causa e ausencia, senao neutro. */
function stayPutActivity(): Activity {
  return away ? 'sleeping' : 'parked'
}

function tick(): void {
  const now = Date.now()

  if (speech !== null && now >= speechUntil) stopSpeaking()
  if (quirk !== null && now >= quirkUntil) {
    quirk = null
    notify()
  }

  if (shouldStayPut()) {
    const wanted = stayPutActivity()
    if (activity !== wanted) {
      // Saiu do modo de espera por outro motivo (painel aberto, arraste,
      // ausencia): fecha o balao para a janela nao ficar grande fora do
      // estado que a justifica — arrastar uma janela alta perto do topo da
      // tela faria o clamp reescrever a ancora e deslocar o mascote.
      if (activity === 'recharging') setThoughtOpen(false)
      target = null
      expression = null
      setActivity(wanted)
    }
    return
  }

  // Sem cota: ele vai para o canto e fica la ate a janela do plano virar.
  // Vem antes de tudo que faz ele passear, e depois do `shouldStayPut()` —
  // arrastar, painel aberto e ausencia continuam mandando mais que isto.
  if (outOfTokens) {
    if (activity === 'recharging') return // ja chegou; espera parado
    if (activity !== 'walking' || !target) {
      target = nearestCorner()
      expression = null
      quirk = null
      setActivity('walking')
      return
    }
    // Esta a caminho: cai no bloco de caminhada abaixo, que ao chegar troca
    // para `recharging` em vez de voltar a passear.
  }

  if (activity === 'parked' || activity === 'sleeping' || activity === 'recharging') {
    // Voltou a ter liberdade: descansa um pouco antes de sair andando.
    enterPausing(now)
    return
  }

  // Falando: fica parado ate o balao fechar.
  if (speech !== null) {
    setActivity('speaking')
    return
  }

  if (activity === 'pausing') {
    if (now < waitUntil) return
    pickTarget()
    quirk = null
    setActivity('walking')
    return
  }

  if (activity === 'walking') {
    if (!target) {
      pickTarget()
      return
    }
    const from = getMascotPosition()
    const dx = target.x - from.x
    const dy = target.y - from.y
    const distance = Math.hypot(dx, dy)
    const step = (WALK_SPEED_PX_S * TICK_MS) / 1000

    if (distance <= step) {
      moveMascotTo(target.x, target.y)
      target = null
      // Chegou no canto sem cota: para de vez, em modo de espera, ate a
      // janela do plano virar. O balao com a moeda so abre agora, na chegada —
      // abrir antes faria a janela crescer no meio da caminhada.
      if (outOfTokens) {
        speechCorner = setThoughtOpen(true)
        setActivity('recharging')
        return
      }
      enterPausing(now)
      return
    }

    const nextFacing = dx < 0 ? 'left' : 'right'
    if (nextFacing !== facing) {
      facing = nextFacing
      notify()
    }
    moveMascotTo(from.x + (dx / distance) * step, from.y + (dy / distance) * step)
  }
}

// ---------------------------------------------------------------------------
// Fala
// ---------------------------------------------------------------------------

export function say(utterance: Utterance): void {
  if (shouldStayPut() || speech !== null) return
  speech = utterance
  speechCorner = setSpeechOpen(true, utterance.question !== null)
  // Balao com pergunta nao expira: sumir antes da resposta seria pior do que
  // nao ter perguntado. Ele fica ate voce responder ou dispensar.
  speechUntil = utterance.question ? Number.POSITIVE_INFINITY : Date.now() + SPEECH_MS
  target = null
  quirk = null
  setActivity('speaking')
  notify()
}

/** A pergunta em aberto, se houver — usada para montar o contexto da resposta. */
export function pendingUtterance(): Utterance | null {
  return speech
}

export function stopSpeaking(): void {
  if (speech === null) return
  speech = null
  setSpeechOpen(false)
  // Volta a andar depois de uma pausinha.
  enterPausing(Date.now())
}

export function canSpeak(): boolean {
  // Sem cota ele fica calado: esta em modo de espera, e um comentario alegre
  // vindo do canto da tela contradiria o que o resto da UI esta dizendo.
  return !shouldStayPut() && !outOfTokens && speech === null
}

/**
 * A cota do plano acabou (ou voltou).
 *
 * Ligando: ele larga o que estava fazendo e caminha ate o canto mais proximo,
 * onde fica em espera. Desligando: volta a passear na hora.
 */
export function setOutOfTokens(value: boolean): void {
  if (value === outOfTokens) return
  outOfTokens = value
  if (value) {
    stopSpeaking()
    target = nearestCorner()
    expression = null
    quirk = null
    setActivity('walking')
  } else {
    // A cota voltou: fecha o balao e a janela encolhe de volta para o orb.
    setThoughtOpen(false)
    target = null
    enterPausing(Date.now())
  }
  notify()
}

export function isOutOfTokens(): boolean {
  return outOfTokens
}

// ---------------------------------------------------------------------------
// Controles externos
// ---------------------------------------------------------------------------

/** O agente comecou/terminou de trabalhar: ele para para prestar atencao. */
export function setAgentBusy(busy: boolean): void {
  agentBusy = busy
  if (busy) stopSpeaking()
}

export function setPaused(value: boolean): void {
  paused = value
  if (paused) stopSpeaking()
}

export function isPaused(): boolean {
  return paused
}

/**
 * Reporta ausencia real (mouse/teclado parados na maquina toda — ver
 * `powerMonitor.getSystemIdleTime()` em `main/index.ts`).
 *
 * Devolve `true` exatamente na transicao de ausente para presente: e o sinal
 * para `main/index.ts` disparar um comentario de "boas-vindas".
 */
export function setSystemAway(value: boolean): boolean {
  const justReturned = away && !value
  if (value && !away) stopSpeaking()
  away = value
  return justReturned
}

export function getState(): CreatureState {
  return { activity, facing, speech, speechCorner, away, outOfTokens, expression, quirk }
}

export function startCreature(): void {
  if (timer) return
  timer = setInterval(tick, TICK_MS)
}

export function stopCreature(): void {
  if (timer) clearInterval(timer)
  timer = null
}
