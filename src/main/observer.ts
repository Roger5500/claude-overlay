import { query } from '@anthropic-ai/claude-agent-sdk'
import { homedir } from 'node:os'
import { rememberContext } from './askContext.js'
import { say, canSpeak } from './creature.js'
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

/** Modelo das olhadas. Barato e rapido; o chat do painel segue no modelo normal. */
const GLANCE_MODEL = 'claude-haiku-4-5-20251001'

const TICK_MS = 10_000
/** Quanto a tela precisa mudar (0..1) para valer uma olhada no modo ambiente. */
const CHANGE_THRESHOLD = 0.06
/** Tempo minimo entre olhadas no modo ambiente. */
const AMBIENT_COOLDOWN_MS = 120_000
/** No modo foco ele olha em ritmo fixo, sem depender de mudanca. */
const FOCUS_INTERVAL_MS = 15_000
const FOCUS_MAX_MS = 10 * 60_000
/** Teto do log de fluxo, para a memoria nao crescer sem limite. */
const FLOW_MAX_ENTRIES = 40

const SYSTEM_PROMPT = `Voce e um assistente que acompanha a tela de um usuario, como um colega ao lado.
Responda SEMPRE com um unico JSON compacto, sem markdown e sem cercas de codigo:
{"doing":"<o que ele esta fazendo, 1 frase curta>","notable":<"algo digno de nota, como erro na tela ou travamento" ou null>,"question":<"uma pergunta curta e util para ele" ou null>,"choices":<["ate 3 respostas curtas para a pergunta"] ou null>}

Sobre "question": so pergunte quando houver motivo real — um erro na tela, algo
que parece travado, uma decisao que ele parece estar tomando, ou uma mudanca
grande de contexto. Se ele parece estar fluindo bem, use null e fique quieto.
Perguntar a toa e pior do que ficar calado.
"choices" so faz sentido junto de "question"; use null quando a pergunta for aberta.
Escreva em portugues do Brasil, informal e curto. Fale na primeira pessoa.`

export interface Observation {
  at: number
  doing: string
  notable: string | null
  question: string | null
  choices: string[] | null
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
}): void {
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

function parseObservation(raw: string): Observation | null {
  // Haiku costuma devolver o JSON dentro de cercas, mesmo pedindo para nao.
  const cleaned = raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  try {
    const parsed = JSON.parse(cleaned) as Partial<Observation>
    if (typeof parsed.doing !== 'string') return null
    const choices = Array.isArray(parsed.choices)
      ? parsed.choices.filter((c): c is string => typeof c === 'string').slice(0, 3)
      : []
    return {
      at: Date.now(),
      doing: parsed.doing,
      notable: typeof parsed.notable === 'string' ? parsed.notable : null,
      question: typeof parsed.question === 'string' ? parsed.question : null,
      choices: choices.length > 0 ? choices : null
    }
  } catch {
    return null
  }
}

/** Uma olhada: captura a janela ativa e pergunta ao Haiku o que esta rolando. */
async function glance(): Promise<Observation | null> {
  const image = await captureActiveWindow()
  if (!image) return null

  async function* input(): AsyncGenerator<never, void, unknown> {
    yield {
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'base64', media_type: image!.mediaType, data: image!.base64 }
          },
          {
            type: 'text',
            text: `Janela ativa: "${image!.windowTitle}". O que o usuario esta fazendo?`
          }
        ]
      },
      parent_tool_use_id: null,
      session_id: ''
    } as never
  }

  let text = ''
  try {
    for await (const m of query({
      prompt: input(),
      options: {
        model: GLANCE_MODEL,
        systemPrompt: SYSTEM_PROMPT,
        cwd: homedir(),
        maxTurns: 1,
        // Sem raciocinio estendido: medido, isso cortou a latencia de 11s para
        // 7s e os tokens de saida de 468 para 106, com a mesma qualidade para
        // uma frase de resumo.
        thinking: { type: 'disabled' },
        // O observador nunca age na maquina: so olha e resume.
        canUseTool: async () => ({ behavior: 'deny' as const, message: 'observador so observa' })
      }
    })) {
      if (m.type === 'rate_limit_event') noteRateLimit(m.rate_limit_info)
      if (m.type === 'assistant') {
        for (const block of m.message.content ?? []) {
          if (block.type === 'text') text += block.text
        }
      }
      if (m.type === 'result') break
    }
  } catch (err) {
    console.warn('[observer] olhada falhou:', err)
    return null
  }

  return parseObservation(text)
}

// ---------------------------------------------------------------------------
// O laco
// ---------------------------------------------------------------------------

/** Ele nao observa quando nao faz sentido — ou quando isso atrapalharia voce. */
function shouldSkip(): boolean {
  if (mode === 'off') return true
  if (busy) return true
  if (Date.now() < suspendedUntil) return true
  // Painel aberto: a janela ativa e o proprio overlay, nao ha o que observar.
  if (isPanelOpen()) return true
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
        (observation.question ? ` | pergunta: ${observation.question}` : '')
    )
    if (mode === 'focus') {
      flowLog.push(observation)
      if (flowLog.length > FLOW_MAX_ENTRIES) flowLog.shift()
    }

    // Falar e a excecao, nao a regra: so quando ele tem algo util a dizer.
    // Sem isso ele viraria exatamente a praga que o pato era.
    if (mode !== 'ambient' || !canSpeak()) return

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

export function getFlowLog(): Observation[] {
  return flowLog
}
