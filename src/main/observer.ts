import { normalizeContact } from '../shared/textMatch.js'
import { rememberContext } from './askContext.js'
import { say, canSpeak } from './creature.js'
import { askVisionOnce, parseJsonReply } from './haikuGlance.js'
import { canSpend } from './spendGate.js'
import { captureActiveWindow, captureActiveWindowThumb, thumbDifference } from './vision.js'
import { isPanelOpen } from './window.js'

/**
 * O observador: o que faz o mascote entender o que voce esta fazendo.
 *
 * Dois modos, para conciliar "entender tudo" com nao torrar a cota:
 *
 * - **ambiente**: um laco local barato tira miniaturas e as compara. So gasta
 *   uma chamada de LLM quando a tela mudou de verdade E ja passou o tempo
 *   minimo. Mantem uma nocao geral do que voce faz.
 * - **foco**: voce fala "veja esse fluxo" no painel, o Claude chama a
 *   ferramenta `observar_fluxo` (ver `agent.ts`) e ele passa a observar de
 *   perto por alguns minutos, montando um log passo a passo.
 *
 * Nada disso e persistido: observacoes vivem em memoria e somem ao fechar.
 */

const TICK_MS = 10_000
/** Quanto a tela precisa mudar (0..1) para valer uma olhada no modo ambiente. */
const CHANGE_THRESHOLD = 0.06

/**
 * Tempo minimo entre olhadas no modo ambiente.
 *
 * 15s e um valor deliberadamente agressivo, escolhido para que uma mensagem
 * nova de WhatsApp seja notada em segundos e nao em minutos — cada olhada
 * custa uma chamada de LLM, entao isto gasta bem mais cota do que os 120s
 * originais. Nao usamos 10s cravado (igual ao `TICK_MS`) porque, colado no
 * proprio tick, o cooldown deixaria de ser um freio: digitar ou rolar a tela
 * ja passa do `CHANGE_THRESHOLD` quase todo tick, e praticamente toda batida
 * viraria uma olhada paga.
 *
 * Os freios de cota continuam por cima e inalterados: `canSpend()`,
 * `CRITICAL_UTILIZATION` e o dobro de espera acima de `HEAVY_UTILIZATION`.
 * `OVERLAY_AMBIENT_COOLDOWN_MS` permite voltar atras sem editar codigo.
 */
const AMBIENT_COOLDOWN_MS = Number(process.env['OVERLAY_AMBIENT_COOLDOWN_MS'] ?? 15_000)

/**
 * Janela em que a MESMA conversa nao volta a gerar balao espontaneo.
 *
 * Com olhadas a cada ~15s, duas leituras seguidas da mesma tela podem
 * resumir a mesma mensagem com palavras levemente diferentes ("pediu ajuda
 * com o codigo" / "esta pedindo ajuda no codigo"). O fingerprint exato nao
 * pega isso — as strings diferem — e o mascote avisaria de novo sobre algo
 * que ja avisou. Este cooldown, por contato e independente do texto, e a
 * rede de seguranca contra esse tipo de repeticao.
 */
const CHAT_NOTIFY_COOLDOWN_MS = 90_000
/** No modo foco ele olha em ritmo fixo, sem depender de mudanca. */
const FOCUS_INTERVAL_MS = 15_000
const FOCUS_MAX_MS = 10 * 60_000
/** Teto do log de fluxo, para a memoria nao crescer sem limite. */
const FLOW_MAX_ENTRIES = 40

const SYSTEM_PROMPT = `Voce e um assistente que acompanha a tela de um usuario, como um colega ao lado.
Responda SEMPRE com um unico JSON compacto, sem markdown e sem cercas de codigo:
{"doing":"<o que ele esta fazendo, 1 frase curta>","notable":<"algo digno de nota, como erro na tela ou travamento" ou null>,"question":<"uma pergunta curta e util para ele" ou null>,"choices":<["ate 3 respostas curtas para a pergunta"] ou null>,"chat":<objeto ou null>}

Sobre "chat": preencha SOMENTE quando a janela for claramente um app de
mensagens (WhatsApp, Telegram, Discord, Slack, Messenger, etc.) mostrando uma
conversa aberta com UMA PESSOA. Nesse caso devolva
{"app":"<whatsapp, telegram, discord, etc.>","contact":"<nome de quem esta na conversa, ou null se nao der para ler>","last_message":"<resumo curto da ultima mensagem visivel>","awaiting_reply":<true se a ultima mensagem foi enviada pela OUTRA pessoa e parece esperar resposta, false caso contrario>}.
Fora desse caso (nao e um app de chat, ou nao da para ler a conversa), use null.

GRUPOS SAO IGNORADOS POR COMPLETO. Se a conversa aberta for um grupo (varios
participantes, nome de grupo em vez de nome de pessoa, indicacao como "voce,
Fulano e mais 3 pessoas", varias fotos de perfil sobrepostas, ou mensagens de
remetentes diferentes identificados por nome), "chat" deve ser null. Alem
disso, nesse caso mantenha "doing" generico (ex.: "usando o WhatsApp") e NAO
cite o nome do grupo, os participantes nem o assunto da conversa em nenhum
campo — este app nao acompanha grupos em circunstancia nenhuma.

Sobre "question": so pergunte quando houver motivo real — um erro na tela, algo
que parece travado, ou uma mudanca grande de contexto. Se ele parece estar
fluindo bem, use null e fique quieto. Perguntar a toa e pior do que ficar
calado. NAO preencha "question"/"notable" so por causa de uma mensagem de
chat aguardando resposta — isso ja e tratado a parte, so a partir do campo
"chat" (evite repetir o mesmo aviso dos dois jeitos).
"choices" so faz sentido junto de "question"; use null quando a pergunta for aberta.
Escreva em portugues do Brasil, informal e curto. Fale na primeira pessoa.`

/** O que o observador entendeu de uma conversa de chat aberta na tela. */
export interface ChatContext {
  app: string
  contact: string | null
  lastMessage: string | null
  awaitingReply: boolean
}

export interface Observation {
  at: number
  doing: string
  notable: string | null
  question: string | null
  choices: string[] | null
  chat: ChatContext | null
}

type Mode = 'off' | 'ambient' | 'focus'

let mode: Mode = 'off'
let timer: NodeJS.Timeout | null = null
let busy = false

let lastThumb: Buffer | null = null
let lastGlanceAt = 0
let focusUntil = 0

/** Ultima leitura dele sobre o que voce esta fazendo. */
let understanding: Observation | null = null
/** Passo a passo acumulado durante o modo foco. */
let flowLog: Observation[] = []

/**
 * Mensagem de chat aguardando resposta, ainda nao "contada" para o usuario.
 *
 * Existe para o painel ficar fluido sem repetir aviso: assim que uma olhada
 * encontra um chat com `awaitingReply=true` DIFERENTE do ultimo ja avisado
 * (por app+contato+mensagem), fica disponivel aqui uma unica vez —
 * `takePendingChatContext()` consome e limpa. `lastSurfacedFingerprint` nao
 * e limpo junto: e o que impede a MESMA mensagem de reaparecer a cada nova
 * olhada so porque ninguem respondeu ainda.
 */
let pendingChatContext: ChatContext | null = null
let lastSurfacedFingerprint: string | null = null
/** Quando cada contato gerou aviso pela ultima vez — ver `CHAT_NOTIFY_COOLDOWN_MS`. */
const lastNotifiedAt = new Map<string, number>()

function chatFingerprint(chat: ChatContext): string {
  return `${chat.app}|${chat.contact ?? ''}|${chat.lastMessage ?? ''}`
}

/** Chave por conversa (app + contato), estavel mesmo quando o resumo da mensagem varia. */
function chatKey(chat: ChatContext): string {
  return `${normalizeContact(chat.app)}|${normalizeContact(chat.contact ?? '')}`
}

/**
 * Uma mensagem so vira aviso quando e nova em DOIS sentidos: o texto mudou
 * (fingerprint) E faz tempo suficiente desde o ultimo aviso sobre aquela
 * conversa (cooldown). O fingerprint sozinho nao basta porque o resumo vem
 * de um modelo e varia de palavra entre olhadas; o cooldown sozinho tambem
 * nao, porque perderia uma mensagem realmente nova chegada logo apos outra.
 */
function shouldNotifyAbout(chat: ChatContext, now: number): boolean {
  if (chatFingerprint(chat) === lastSurfacedFingerprint) return false
  const last = lastNotifiedAt.get(chatKey(chat)) ?? 0
  return now - last >= CHAT_NOTIFY_COOLDOWN_MS
}

// ---------------------------------------------------------------------------
// Freio de cota
// ---------------------------------------------------------------------------

/**
 * O SDK emite `rate_limit_event` com a utilizacao da assinatura. O observador
 * usa isso para se auto-frear: ele divide a mesma cota que o seu Claude Code
 * de verdade, e travar o seu trabalho seria muito pior do que deixar de
 * comentar alguma coisa.
 */
let utilization = 0
let suspendedUntil = 0

const HEAVY_UTILIZATION = 0.6
const CRITICAL_UTILIZATION = 0.75

function noteRateLimit(info: {
  status?: string
  utilization?: number
  resetsAt?: number
  isUsingOverage?: boolean
  overageInUse?: boolean
}): void {
  // O repasse ao portao de gasto global acontece dentro de `askVisionOnce`
  // (`haikuGlance.ts`), que e por onde toda olhada passa — aqui so guardamos
  // o que e especifico do observador: a pressao de cota que regula o proprio
  // ritmo dele.
  if (typeof info.utilization === 'number') utilization = info.utilization
  if (info.status === 'rejected') {
    // Sem cota: para de observar ate a janela virar.
    suspendedUntil = (info.resetsAt ?? 0) * 1000 || Date.now() + 60 * 60_000
    console.warn('[observer] cota esgotada, suspenso ate', new Date(suspendedUntil).toISOString())
  }
}

/** Intervalo minimo entre olhadas, ja considerando a pressao na cota. */
function ambientCooldown(): number {
  return utilization >= HEAVY_UTILIZATION ? AMBIENT_COOLDOWN_MS * 2 : AMBIENT_COOLDOWN_MS
}

// ---------------------------------------------------------------------------
// A olhada
// ---------------------------------------------------------------------------

/** Formato cru que o Haiku devolve para "chat" — chaves em snake_case, como o resto do JSON pedido no prompt. */
interface RawChat {
  app?: unknown
  contact?: unknown
  last_message?: unknown
  awaiting_reply?: unknown
}

function parseChat(raw: unknown): ChatContext | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as RawChat
  if (typeof r.app !== 'string') return null
  return {
    app: r.app,
    contact: typeof r.contact === 'string' ? r.contact : null,
    lastMessage: typeof r.last_message === 'string' ? r.last_message : null,
    awaitingReply: r.awaiting_reply === true
  }
}

function parseObservation(raw: string | null): Observation | null {
  const parsed = parseJsonReply<Partial<Observation>>(raw)
  if (!parsed || typeof parsed.doing !== 'string') return null
  const choices = Array.isArray(parsed.choices)
    ? parsed.choices.filter((c): c is string => typeof c === 'string').slice(0, 3)
    : []
  return {
    at: Date.now(),
    doing: parsed.doing,
    notable: typeof parsed.notable === 'string' ? parsed.notable : null,
    question: typeof parsed.question === 'string' ? parsed.question : null,
    choices: choices.length > 0 ? choices : null,
    chat: parseChat((parsed as { chat?: unknown }).chat)
  }
}

/** Uma olhada: captura a janela ativa e pergunta ao Haiku o que esta rolando. */
async function glance(): Promise<Observation | null> {
  const image = await captureActiveWindow()
  if (!image) return null

  const reply = await askVisionOnce(
    image,
    SYSTEM_PROMPT,
    `Janela ativa: "${image.windowTitle}". O que o usuario esta fazendo?`,
    { onRateLimit: noteRateLimit }
  )
  return parseObservation(reply)
}

// ---------------------------------------------------------------------------
// O laco
// ---------------------------------------------------------------------------

/** Ele nao observa quando nao faz sentido — ou quando isso atrapalharia voce. */
function shouldSkip(): boolean {
  if (mode === 'off') return true
  if (busy) return true
  // O observador e o unico que gasta sozinho, sem voce pedir — entao ele e o
  // primeiro que tem de parar quando o plano acaba. Sem isto, escolher "ficar
  // parado" silenciaria o chat e deixaria as olhadas torrando credito por
  // conta propria.
  if (!canSpend()) return true
  if (Date.now() < suspendedUntil) return true
  // Painel aberto bloqueia SO o modo ambiente. A ideia original era nao
  // comentar sobre a propria conversa do painel — mas isso tambem bloqueava
  // o modo foco (`observar_fluxo`), que e pedido explicitamente PELO painel
  // para olhar OUTRA janela (ex.: uma conversa de chat) enquanto voce
  // continua conversando aqui. Bloquear o foco so por o painel estar aberto
  // tornava exatamente esse pedido impossivel de atender — bug real, nao
  // comportamento pretendido (a captura em si ja ignora a janela do proprio
  // overlay, ver `watcher.ts`/`vision.ts`; nao ha razao tecnica para o modo
  // foco esperar o painel fechar).
  if (mode === 'ambient' && isPanelOpen()) return true
  return false
}

async function tick(): Promise<void> {
  if (shouldSkip()) return

  const now = Date.now()
  if (mode === 'focus' && now > focusUntil) stopFocus()

  const thumb = await captureActiveWindowThumb()
  const change = thumbDifference(lastThumb, thumb)
  if (thumb) lastThumb = thumb

  const dueForGlance =
    mode === 'focus'
      ? now - lastGlanceAt >= FOCUS_INTERVAL_MS
      : change >= CHANGE_THRESHOLD &&
        now - lastGlanceAt >= ambientCooldown() &&
        utilization < CRITICAL_UTILIZATION

  if (!dueForGlance) {
    if (process.env['OVERLAY_DEBUG_OBSERVER']) {
      console.log(
        `[observer] pulou | modo=${mode} mudanca=${change.toFixed(3)} ` +
          `desde_ultima=${Math.round((now - lastGlanceAt) / 1000)}s util=${utilization}`
      )
    }
    return
  }

  busy = true
  try {
    lastGlanceAt = Date.now()
    const observation = await glance()
    if (!observation) return

    understanding = observation
    console.log(
      `[observer] ${mode} | ${observation.doing}` +
        (observation.notable ? ` | notou: ${observation.notable}` : '') +
        (observation.question ? ` | pergunta: ${observation.question}` : '') +
        (observation.chat?.awaitingReply ? ` | chat aguardando resposta: ${observation.chat.contact ?? '?'}` : '')
    )

    // Uma mensagem nova aguardando resposta fica disponivel para o proximo
    // envio no painel (ver `takePendingChatContext`, consumido em ipc.ts) —
    // so quando e de fato diferente da ultima ja avisada, para nao repetir o
    // mesmo aviso a cada olhada enquanto ninguem responde. `newChatMessage`
    // guarda a mesma checagem para a fala espontanea logo abaixo.
    let newChatMessage: ChatContext | null = null
    if (observation.chat?.awaitingReply && shouldNotifyAbout(observation.chat, Date.now())) {
      pendingChatContext = observation.chat
      lastSurfacedFingerprint = chatFingerprint(observation.chat)
      lastNotifiedAt.set(chatKey(observation.chat), Date.now())
      newChatMessage = observation.chat
    }

    if (mode === 'focus') {
      flowLog.push(observation)
      if (flowLog.length > FLOW_MAX_ENTRIES) flowLog.shift()
    }

    // Falar e a excecao, nao a regra: so quando ele tem algo util a dizer.
    // Sem isso ele viraria exatamente a praga que o pato era.
    if (mode !== 'ambient' || !canSpeak()) return

    // Mensagem de chat nova tem prioridade sobre "notable"/"question"
    // genericos do glance: e mais especifica e acionavel (quem mandou, quer
    // responder ou nao), e falar isso NAO pode depender do modelo de visao
    // lembrar de preencher "question" por conta propria — ao contrario de
    // erro-na-tela/mudanca-de-contexto, que continuam a criterio dele, aqui
    // o codigo decide e o `return` evita falar duas vezes na mesma olhada.
    if (newChatMessage) {
      const contact = newChatMessage.contact ?? 'alguém'
      say({
        text: `${contact} te mandou mensagem no ${newChatMessage.app}!`,
        question: 'quer que eu te ajude a responder?',
        choices: ['quero', 'agora não'],
        contextId: rememberContext({
          doing: observation.doing,
          notable: `${contact} mandou: "${newChatMessage.lastMessage ?? '(não consegui ler o conteúdo)'}"`,
          question: 'quer que eu te ajude a responder?'
        })
      })
      return
    }

    if (observation.question) {
      say({
        text: observation.notable ?? observation.doing,
        question: observation.question,
        choices: observation.choices,
        contextId: rememberContext({
          doing: observation.doing,
          notable: observation.notable,
          question: observation.question
        })
      })
    } else if (observation.notable) {
      say({ text: observation.notable, question: null, choices: null, contextId: '' })
    }
  } finally {
    busy = false
  }
}

// ---------------------------------------------------------------------------
// Controles
// ---------------------------------------------------------------------------

export function startObserver(): void {
  if (timer) return
  timer = setInterval(() => void tick(), TICK_MS)
}

export function stopObserver(): void {
  if (timer) clearInterval(timer)
  timer = null
}

export function setObserving(on: boolean): void {
  mode = on ? 'ambient' : 'off'
  if (!on) {
    lastThumb = null
    focusUntil = 0
    pendingChatContext = null
    lastSurfacedFingerprint = null
    lastNotifiedAt.clear()
  }
}

export function isObserving(): boolean {
  return mode !== 'off'
}

/** Liga o modo foco. Chamado pela ferramenta `observar_fluxo` do agente. */
export function startFocus(minutes: number): { minutes: number } {
  const capped = Math.max(1, Math.min(minutes, FOCUS_MAX_MS / 60_000))
  mode = 'focus'
  focusUntil = Date.now() + capped * 60_000
  flowLog = []
  // Comeca a olhar ja na proxima batida, sem esperar o cooldown do ambiente.
  lastGlanceAt = 0
  lastThumb = null
  return { minutes: capped }
}

export function stopFocus(): void {
  if (mode !== 'focus') return
  mode = 'ambient'
  focusUntil = 0
}

export function isFocusing(): boolean {
  return mode === 'focus'
}

export function getUnderstanding(): Observation | null {
  return understanding
}

/**
 * Le a tela AGORA — uma olhada avulsa, fora do laco de `tick()`, que nao
 * depende do modo estar ligado nem do painel estar fechado.
 *
 * Existe porque esperar o observador "calhar" de notar uma mensagem nova
 * sozinho e' o caminho passivo (bom para ser avisado), mas nao serve para
 * "leia essa conversa e responda AGORA, quando eu pedir" — isso e' pedido
 * ativamente, do painel, exatamente no momento em que `shouldSkip()`
 * historicamente bloqueava tudo. Em vez de forcar esse pedido a passar pelo
 * `tick()` (e esperar ate `TICK_MS` pela proxima batida), esta funcao tira
 * a foto e faz a olhada na hora, de forma sincrona ao pedido.
 *
 * Ainda respeita o freio de cota (`canSpend()`): e' uma chamada de LLM de
 * verdade (Haiku), so que sob pedido em vez de automatica — nao pode furar
 * o portao de gasto so por nao vir do laco de fundo.
 *
 * Nao mexe em `pendingChatContext`/`lastSurfacedFingerprint`: aqueles
 * existem para a DETECCAO automatica de mensagem nova (o balao espontaneo);
 * misturar os dois faria uma leitura manual "consumir" o aviso de uma
 * mensagem que o balao ainda nao tinha contado sozinho.
 */
export async function readChatNow(): Promise<{ observation: Observation | null; reason?: string }> {
  if (!canSpend()) {
    return { observation: null, reason: 'Sem cota disponível agora para olhar a tela (portão de gasto fechado).' }
  }
  const observation = await glance()
  if (!observation) {
    return { observation: null, reason: 'Não consegui capturar a janela ativa agora — nenhuma janela real em foco?' }
  }
  understanding = observation
  return { observation }
}

/**
 * Consome o contexto de chat pendente, se houver — uso unico, como
 * `takeContext` de `askContext.ts`. Chamado ao enviar uma mensagem no painel
 * (`ipc.ts`), para o Claude ja saber de uma mensagem esperando resposta sem
 * o usuario precisar explicar.
 */
export function takePendingChatContext(): ChatContext | null {
  const ctx = pendingChatContext
  pendingChatContext = null
  return ctx
}

export function getFlowLog(): Observation[] {
  return flowLog
}
