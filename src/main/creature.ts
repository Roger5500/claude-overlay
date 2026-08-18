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
  const state: CreatureState = { activity, facing, speech, speechCorner, away, expression, quirk }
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
      target = null
      expression = null
      setActivity(wanted)
    }
    return
  }

  if (activity === 'parked' || activity === 'sleeping') {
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
  return !shouldStayPut() && speech === null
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
  return { activity, facing, speech, speechCorner, away, expression, quirk }
}

export function startCreature(): void {
  if (timer) return
  timer = setInterval(tick, TICK_MS)
}

export function stopCreature(): void {
  if (timer) clearInterval(timer)
  timer = null
}
