import { app, globalShortcut, powerMonitor } from 'electron'
import { syncAutostart } from './autostart.js'
import { rememberContext } from './askContext.js'
import { commentFor, questionFor } from './comments.js'
import { canSpeak, say, setPaused, setSystemAway, startCreature, stopCreature } from './creature.js'
import {
  disposeAgent,
  flushHistory,
  registerAgentIpc,
  registerSpeechIpc,
  registerWindowIpc
} from './ipc.js'
import { setObserving, startObserver, stopObserver } from './observer.js'
import { getAutostart, getObserving, getQuiet, getPaused, initStore } from './store.js'
import { createTray, destroyTray } from './tray.js'
import { createOverlayWindow, getWindow, persistPosition, togglePanel } from './window.js'
import { currentTitle, startWatcher, stopWatcher } from './watcher.js'

const TOGGLE_SHORTCUT = 'Control+Shift+Space'

/** Cadencia das falas: uma a cada ~5 min, com folga aleatoria. */
const SPEAK_MIN_MS = 4 * 60_000
const SPEAK_MAX_MS = 6 * 60_000
/**
 * Espera antes da primeira fala, para nao dar "oi" assim que abre.
 * `OVERLAY_FIRST_SPEAK_MS` encurta isso para testar o balao.
 */
const FIRST_SPEAK_MS = Number(process.env['OVERLAY_FIRST_SPEAK_MS'] ?? 90_000)

/**
 * Quanto tempo de mouse/teclado parados na maquina inteira conta como
 * "ausente". Usa `powerMonitor.getSystemIdleTime()` do proprio Electron — e
 * ociosidade real do sistema, nao um proxy de atividade dentro do overlay.
 * `OVERLAY_AWAY_AFTER_S` encurta isso para testar o "voltou!" em segundos.
 */
const AWAY_AFTER_S = Number(process.env['OVERLAY_AWAY_AFTER_S'] ?? 150)
const AWAY_POLL_MS = 10_000

let speakTimer: NodeJS.Timeout | null = null
let awayTimer: NodeJS.Timeout | null = null

function nextSpeakDelay(): number {
  return SPEAK_MIN_MS + Math.random() * (SPEAK_MAX_MS - SPEAK_MIN_MS)
}

/** Tenta uma fala agora; se ele nao puder falar (painel aberto, ocupado,
 * pausado, mudo), simplesmente desiste — nunca acumula fila. */
function trySpeak(opts?: { away?: boolean }): void {
  if (getQuiet() || !canSpeak()) return
  const title = currentTitle()

  // Sem observador ligado, ele ainda consegue puxar conversa a partir do
  // titulo da janela — de graca. Com observador, as perguntas vem de la,
  // sobre a tela de verdade, e sao melhores.
  const ask = opts?.away ? null : questionFor(title)
  if (ask) {
    say({
      text: commentFor(title),
      question: ask.question,
      choices: ask.choices,
      contextId: rememberContext({
        doing: title ? `voce estava em "${title}"` : 'nao sei o que voce estava fazendo',
        notable: null,
        question: ask.question
      })
    })
    return
  }

  say({ text: commentFor(title, opts), question: null, choices: null, contextId: '' })
}

function scheduleSpeech(delay: number): void {
  if (speakTimer) clearTimeout(speakTimer)
  speakTimer = setTimeout(() => {
    trySpeak()
    scheduleSpeech(nextSpeakDelay())
  }, delay)
}

/** Sonda a ociosidade do sistema; ao notar que voce voltou, comenta na hora. */
function pollAway(): void {
  const idleSeconds = powerMonitor.getSystemIdleTime()
  const justReturned = setSystemAway(idleSeconds >= AWAY_AFTER_S)
  if (justReturned) {
    trySpeak({ away: true })
    // Reagenda o comentario periodico para nao falar de novo logo em seguida.
    scheduleSpeech(nextSpeakDelay())
  }
}

// X11: transparencia depende de compositor.
app.commandLine.appendSwitch('enable-transparent-visuals')
if (!process.env['OVERLAY_GPU']) app.disableHardwareAcceleration()

// Instancia unica: uma segunda execucao apenas revela a janela existente.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => getWindow()?.show())

  void app.whenReady().then(() => {
    initStore()
    registerWindowIpc()
    registerAgentIpc()
    registerSpeechIpc()
    createOverlayWindow()
    createTray()

    // Reescreve o .desktop a cada inicializacao: se o arquivo for apagado na
    // mao, ou se o projeto mudar de pasta, ele se corrige sozinho.
    syncAutostart(getAutostart())

    setPaused(getPaused())
    startCreature()
    // Observacao de fundo: comeca no que estiver salvo (padrao desligado).
    setObserving(getObserving())
    startObserver()
    // Percepcao: so o titulo da janela ativa, nunca a imagem da tela.
    startWatcher(() => {
      // Trocou de contexto: e uma boa deixa para um comentario, mas so se ele
      // ja estiver ha um tempo sem falar (o timer cuida do ritmo).
    })
    scheduleSpeech(FIRST_SPEAK_MS)
    awayTimer = setInterval(pollAway, AWAY_POLL_MS)

    if (!globalShortcut.register(TOGGLE_SHORTCUT, () => togglePanel())) {
      console.warn(`Nao foi possivel registrar o atalho global ${TOGGLE_SHORTCUT} (ja em uso?).`)
    }
  })

  // O overlay vive na tray: fechar a janela nao encerra o app.
  app.on('window-all-closed', () => {
    // sem acao: so o menu da tray (ou o atalho de sair) encerra
  })

  app.on('before-quit', () => {
    if (speakTimer) clearTimeout(speakTimer)
    if (awayTimer) clearInterval(awayTimer)
    stopWatcher()
    stopObserver()
    stopCreature()
    persistPosition()
    flushHistory()
    disposeAgent()
    destroyTray()
    globalShortcut.unregisterAll()
  })
}
