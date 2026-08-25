import { app, globalShortcut, powerMonitor } from 'electron'
import { syncAutostart } from './autostart.js'
import { rememberContext } from './askContext.js'
import { commentFor, questionFor } from './comments.js'
import { canSpeak, say, setPaused, setSystemAway, startCreature, stopCreature } from './creature.js'
import {
  disposeAgent,
  flushHistory,
  refreshUsage,
  registerAgentIpc,
  registerSpeechIpc,
  registerWindowIpc
} from './ipc.js'
import { setObserving, startObserver, stopObserver } from './observer.js'
import { isWaylandSession } from './session.js'
import { getAutostart, getObserving, getQuiet, getPaused, initStore } from './store.js'
import { startRouterDaemon, stopRouterDaemon } from './pythonRouter.js'
import { onSpendGateChanged } from './spendGate.js'
import { createTray, destroyTray, refreshTray } from './tray.js'
import { onUsageChanged } from './usage.js'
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

/**
 * De quanto em quanto tempo conferir a cota do plano.
 *
 * Roda SEMPRE, e nao so quando ele ja esta bloqueado — essa foi a versao
 * errada da primeira tentativa, e ela se auto-travava: a leitura de consumo
 * so acontecia ao abrir o painel ou ao fim de um turno, entao, sem nunca ler,
 * o portao ficava em `ok` para sempre e a checagem "so quando bloqueado" nunca
 * disparava. Na pratica o mascote so descobria que a cota acabou quando voce
 * abria o painel — exatamente o contrario de ir esperar sozinho no canto.
 *
 * E de graca em token (control request do SDK, nao chamada ao modelo). O custo
 * real e manter o processo da CLI de pe desde o inicio, o que este app ja faz
 * assim que voce conversa a primeira vez.
 */
const TOKEN_RECHECK_MS = 3 * 60_000

/**
 * Espera antes da primeira leitura, para nao competir com a subida da janela
 * e do mascote — que e o momento mais sensivel a CPU no boot.
 */
const FIRST_TOKEN_CHECK_MS = 30_000

let speakTimer: NodeJS.Timeout | null = null
let awayTimer: NodeJS.Timeout | null = null
let tokenTimer: NodeJS.Timeout | null = null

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
// So no Linux: sem compositor, transparencia com GPU as vezes pisca/falha, e
// desligar a aceleracao contorna isso. No macOS e o oposto — a janela
// transparente e sem moldura PRECISA de composicao por GPU pra desenhar
// qualquer coisa; desligada, a janela existe (o SO ve ela, o Accessibility
// API acha ela) mas fica em branco, sem um pixel visivel. Foi assim que o
// mascote "sumiu" no macOS: nao travou, so nunca desenhou nada.
if (process.platform !== 'darwin' && !process.env['OVERLAY_GPU']) {
  app.disableHardwareAcceleration()
}

// O app depende de X11 de ponta a ponta (xdotool, recorte de janela via
// setShape, captura por titulo, posicionamento absoluto) — nada disso tem
// equivalente sob Wayland puro. Sem este aviso, a sessao errada degrada tudo
// de forma silenciosa: parece bug, e e so a sessao grafica. Nao trava o app —
// ele segue tentando rodar, so avisa a causa (ver tambem tray.ts, que
// repete o aviso no menu para quem sobe via autostart, sem terminal).
if (isWaylandSession()) {
  console.warn(
    '[claude-overlay] Sessao Wayland detectada (XDG_SESSION_TYPE/WAYLAND_DISPLAY) — ' +
      'este app depende de X11 e nao funciona direito aqui: o mascote pode nao se mover, ' +
      "perder percepcao e falhar ao capturar a janela ativa. Isso nao e bug — reinicie a " +
      "sessao escolhendo 'Ubuntu on Xorg' (ou equivalente) na tela de login. Continuando mesmo assim."
  )
}

// Instancia unica: uma segunda execucao apenas revela a janela existente.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => getWindow()?.show())

  void app.whenReady().then(() => {
    // So barra de menus: ele fica com voce o tempo todo, nao precisa de
    // icone no Dock nem aparecer no Cmd+Tab.
    if (process.platform === 'darwin') app.dock?.hide()

    initStore()
    registerWindowIpc()
    registerAgentIpc()
    registerSpeechIpc()
    createOverlayWindow()
    createTray()
    // O menu e um snapshot: sem isto o consumo na bandeja ficaria congelado no
    // que existia quando o menu foi montado.
    onUsageChanged(() => refreshTray())
    onSpendGateChanged(() => refreshTray())

    // Reescreve o .desktop a cada inicializacao: se o arquivo for apagado na
    // mao, ou se o projeto mudar de pasta, ele se corrige sozinho.
    syncAutostart(getAutostart())

    // Sobe o roteador de atalhos (pet_router/) em segundo plano. Nao
    // bloqueia o boot do app nem trava nada se falhar — ver os avisos dentro
    // de startRouterDaemon() para os casos de venv ausente ou daemon ja de
    // pe. Ate ele responder, `matchShortcut` simplesmente devolve `null` e
    // as mensagens seguem para o LLM normalmente.
    void startRouterDaemon()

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
    // Sem isto ele so descobriria a cota acabada ao abrir o painel, e nunca
    // perceberia a janela virando enquanto espera parado no canto.
    setTimeout(() => {
      void refreshUsage({ force: true })
      tokenTimer = setInterval(() => void refreshUsage({ force: true }), TOKEN_RECHECK_MS)
    }, FIRST_TOKEN_CHECK_MS)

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
    if (tokenTimer) clearInterval(tokenTimer)
    stopWatcher()
    stopObserver()
    stopCreature()
    stopRouterDaemon()
    persistPosition()
    flushHistory()
    disposeAgent()
    destroyTray()
    globalShortcut.unregisterAll()
  })
}
