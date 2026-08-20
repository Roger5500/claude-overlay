import type {
  SpendChoice,
  SpendGate,
  UsageSnapshot,
  UsageWindowKind
} from '../shared/ipc.js'
import { getSpendDecision, setSpendDecision, type SpendDecision } from './store.js'

/**
 * O portao de gasto: o que acontece quando a janela do plano estoura.
 *
 * ## O que da e o que nao da para garantir
 *
 * **Nao existe** jeito de pedir ao servidor "use o plano, mas nao gaste
 * credito". O SDK so *reporta* o estado do overage (`isUsingOverage`,
 * `overageStatus`); nao ha opcao para desliga-lo. O `maxBudgetUsd` do SDK
 * tambem nao serve: ele corta a query inteira por custo, sem distinguir plano
 * de credito.
 *
 * O que este app controla e outra coisa, e e o suficiente: **se a requisicao
 * sai ou nao**. O que nao e enviado nao e cobrado de lugar nenhum. Entao o
 * portao fecha do lado de ca — o app se recusa a falar com o modelo — em vez
 * de tentar mandar no faturamento, que ele nao controla.
 *
 * ## Fecha por padrao, mas so quando tem certeza
 *
 * Estourou e voce ainda nao decidiu: nada e enviado (`deciding`). Essa e a
 * unica escolha segura — o contrario gastaria seu dinheiro para so depois
 * perguntar se podia.
 *
 * Mas "na duvida" nao conta como estouro: sem leitura de consumo, ou com a
 * API de consumo fora do ar, o portao fica `ok` e o app funciona normalmente.
 * Travar o app por falha de medicao seria pior do que o problema que ele
 * resolve.
 *
 * ## A decisao expira junto com a janela
 *
 * Autorizar gasto vale ate aquela janela virar, nunca "para sempre": o ponto
 * e voce decidir a cada vez que o limite estoura, e nao marcar uma opcao uma
 * vez e esquecer que ela existe.
 */

/** Acima disto a janela conta como estourada. */
const EXHAUSTED_AT = 100

/**
 * So em dev: força um estado do portão, para inspecionar sem precisar estourar
 * o plano de verdade — que é caro de provocar e leva horas para desfazer.
 * Mesmo padrão de `OVERLAY_MOOD` e `OVERLAY_QUIRK`.
 */
const FORCED = process.env['OVERLAY_SPEND_GATE'] as SpendGate['state'] | undefined

let gate: SpendGate = { state: 'ok', window: null, resetsAt: null, spending: false }
let listeners: Array<(gate: SpendGate) => void> = []

/** Ultimo aviso do SDK sobre limite — a fonte mais confiavel que existe. */
let rejected = false
let spending = false
let rejectedResetsAt: number | null = null
/** Qual janela o SDK disse ter recusado, quando ele diz. */
let rejectedWindow: UsageWindowKind | null = null

/**
 * Ultimo percentual conhecido da janela de 5 horas.
 *
 * Guardado a parte de `gate.window` de proposito: aquele campo diz "qual
 * janela motivou o bloqueio" e, na falta de informacao, chuta a de 5 horas
 * para a decisao ter um escopo. Isso serve ao portao, mas nao serve para
 * mandar o mascote embora — para isso e preciso evidencia positiva de que
 * FOI a de 5 horas que acabou.
 */
let sessionPercent: number | null = null

/** Traduz o `rateLimitType` do SDK para a janela correspondente. */
function windowOfType(type?: string): UsageWindowKind | null {
  if (type === 'five_hour') return 'session'
  if (type?.startsWith('seven_day')) return 'week'
  return null
}

export function onSpendGateChanged(cb: (gate: SpendGate) => void): void {
  listeners.push(cb)
}

function publish(next: SpendGate): void {
  const changed =
    next.state !== gate.state ||
    next.window !== gate.window ||
    next.resetsAt !== gate.resetsAt ||
    next.spending !== gate.spending
  gate = next
  if (changed) for (const cb of listeners) cb(gate)
}

/** A decisao guardada, se ainda valer para a janela que estourou agora. */
function validDecision(window: UsageWindowKind, resetsAt: number | null): SpendDecision | null {
  const saved = getSpendDecision()
  if (!saved) return null
  if (saved.window !== window) return null
  // Ja virou a janela desde que voce decidiu: a decisao morre com ela.
  if (saved.until && Date.now() >= saved.until) return null
  // Janela nova (o reset mudou): decisao antiga nao vale para esta.
  if (resetsAt && saved.until && Math.abs(resetsAt - saved.until) > 60_000) return null
  return saved
}

function toEpoch(iso: string | null): number | null {
  if (!iso) return null
  const ms = new Date(iso).getTime()
  return Number.isFinite(ms) ? ms : null
}

/**
 * Recalcula o portao a partir da ultima leitura de consumo.
 *
 * `usage` nulo (ou sem limites de plano, caso de chave de API) mantem tudo
 * liberado: nao ha janela de plano para estourar.
 */
export function evaluate(usage: UsageSnapshot | null): SpendGate {
  if (FORCED) {
    // Forca tambem o percentual, senao `isSessionExhausted()` continuaria
    // falso e o modo de espera do mascote — o principal efeito visivel disto
    // tudo — nao daria para inspecionar.
    sessionPercent = FORCED === 'ok' ? 0 : 100
    publish({
      state: FORCED,
      window: FORCED === 'ok' ? null : 'session',
      resetsAt: Date.now() + 3 * 3600_000,
      spending: FORCED === 'allowed'
    })
    return gate
  }

  if (!usage || !usage.available) {
    sessionPercent = null
    publish({ state: 'ok', window: null, resetsAt: null, spending })
    return gate
  }

  sessionPercent = usage.session ? usage.session.percent : null

  // A de 5 horas vem primeiro: e a que estoura no meio do trabalho, e a que
  // volta mais rapido. A semanal so aparece se a curta estiver de boa.
  let window: UsageWindowKind | null = null
  let resetsAt: number | null = null

  if (usage.session && usage.session.percent >= EXHAUSTED_AT) {
    window = 'session'
    resetsAt = toEpoch(usage.session.resetsAt)
  } else if (usage.week && usage.week.percent >= EXHAUSTED_AT) {
    window = 'week'
    resetsAt = toEpoch(usage.week.resetsAt)
  }

  // O SDK dizendo `rejected` vale mesmo que o percentual ainda nao mostre:
  // ele fala do pedido real que acabou de ser recusado. Quando ele informa
  // QUAL janela recusou, usa-se essa; sem isso, cai na de 5 horas apenas para
  // a decisao ter um escopo — e por isso essa suposicao nao pode vazar para
  // `isSessionExhausted()`, que exige evidencia de verdade.
  if (!window && rejected) {
    window = rejectedWindow ?? 'session'
    resetsAt = rejectedResetsAt
  }

  if (!window) {
    publish({ state: 'ok', window: null, resetsAt: null, spending })
    return gate
  }

  const decision = validDecision(window, resetsAt)
  const state = decision === null ? 'deciding' : decision.choice === 'paid' ? 'allowed' : 'blocked'
  publish({ state, window, resetsAt, spending })
  return gate
}

/**
 * Registra o que o SDK avisou sobre limite.
 *
 * `status: 'rejected'` e o unico sinal que chega **no momento** em que um
 * pedido e barrado; o percentual da API de consumo pode demorar a refletir.
 */
export function noteRateLimit(info: {
  status?: string
  resetsAt?: number
  rateLimitType?: string
  isUsingOverage?: boolean
  overageInUse?: boolean
}): void {
  rejected = info.status === 'rejected'
  rejectedWindow = rejected ? windowOfType(info.rateLimitType) : null
  if (typeof info.resetsAt === 'number') rejectedResetsAt = info.resetsAt * 1000
  const nowSpending = info.isUsingOverage === true || info.overageInUse === true
  if (nowSpending !== spending) {
    spending = nowSpending
    publish({ ...gate, spending })
  }
}

/** Sua decisao. Vale ate a janela que estourou virar. */
export function decide(choice: SpendChoice): SpendGate {
  if (gate.window === null) return gate
  setSpendDecision({ choice, window: gate.window, until: gate.resetsAt })
  publish({
    ...gate,
    state: choice === 'paid' ? 'allowed' : 'blocked'
  })
  return gate
}

export function getSpendGate(): SpendGate {
  return gate
}

/**
 * Pode falar com o modelo agora?
 *
 * É a pergunta que agent.ts e observer.ts fazem antes de gastar qualquer
 * coisa. Fecha em `deciding` (estourou, você ainda não escolheu) e em
 * `blocked` (você escolheu parar).
 */
export function canSpend(): boolean {
  return gate.state === 'ok' || gate.state === 'allowed'
}

/**
 * A janela de **5 horas** especificamente chegou a 100%.
 *
 * Existe separada de `gate.window` porque as duas perguntas sao diferentes:
 *
 * - o portao pergunta "posso gastar?" — e ali vale errar para o lado seguro,
 *   bloqueando com base em qualquer sinal de estouro, inclusive um `rejected`
 *   sem tipo informado;
 * - o mascote pergunta "devo ir esperar no canto?" — e ali um palpite errado
 *   e visivel e irritante: ele some do meio da tela sem motivo, como aconteceu
 *   quando quem tinha estourado era a janela semanal.
 *
 * Entao aqui so conta evidencia positiva: o percentual medido da janela de 5
 * horas, ou um `rejected` em que o proprio SDK disse `five_hour`.
 */
export function isSessionExhausted(): boolean {
  if (sessionPercent !== null && sessionPercent >= EXHAUSTED_AT) return true
  return rejected && rejectedWindow === 'session'
}

/** Frase pronta para o balão, a bandeja e o erro do painel. */
export function explainBlock(): string {
  const janela = gate.window === 'week' ? 'semanal' : 'de 5 horas'
  if (gate.state === 'blocked') {
    return `Sua janela ${janela} do plano acabou e você escolheu parar. Nada é enviado até ela virar.`
  }
  return (
    `Sua janela ${janela} do plano acabou. Decida se quer continuar usando ` +
    `créditos (dinheiro de verdade) ou ficar parado até ela virar.`
  )
}
