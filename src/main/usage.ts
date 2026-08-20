import type { Query } from '@anthropic-ai/claude-agent-sdk'
import type { UsageSnapshot, UsageWindow } from '../shared/ipc.js'

/**
 * O medidor de consumo do plano — o mesmo dado que o "Account & usage" mostra.
 *
 * **Nao ha contagem de tokens aqui, e nao e omissao:** para plano de
 * assinatura o servidor nao expoe tokens restantes, nem para o proprio
 * "Account & usage". O que existe e o percentual consumido de cada janela
 * (5 horas e 7 dias) e quando ela zera. E isso que da para medir.
 *
 * ## Por que tanto cuidado defensivo
 *
 * O metodo do SDK se chama, literalmente,
 * `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET` — o proprio nome
 * avisa que pode sumir ou mudar de forma em qualquer versao. Entao:
 *
 * - a existencia do metodo e checada em runtime, nunca assumida;
 * - a resposta e lida campo a campo, tolerando `null`/ausencia em cada um;
 * - qualquer falha vira `null` (a UI esconde o medidor), nunca uma excecao que
 *   suba e derrube o turno do usuario.
 *
 * O dia em que o SDK renomear isso, o medidor some sozinho e o resto do app
 * continua funcionando.
 */

/** O nome comprido e a assinatura do metodo experimental do `Query`. */
const USAGE_METHOD = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'

/** A leitura vai a rede; nao faz sentido repetir a cada evento. */
const MIN_REFRESH_MS = 60_000

/** Uma leitura travada nao pode segurar o painel abrindo. */
const TIMEOUT_MS = 15_000

interface RawWindow {
  utilization?: number | null
  resets_at?: string | null
}

/** So o que este modulo consome da resposta — o resto do payload e ignorado. */
interface RawUsage {
  subscription_type?: string | null
  rate_limits_available?: boolean
  rate_limits?: {
    five_hour?: RawWindow | null
    seven_day?: RawWindow | null
    extra_usage?: {
      is_enabled?: boolean
      used_credits?: number | null
      currency?: string | null
    } | null
  } | null
}

function toWindow(raw: RawWindow | null | undefined): UsageWindow | null {
  if (!raw || typeof raw.utilization !== 'number') return null
  return {
    // O servidor manda 0-100; travar o intervalo evita uma barra passando da
    // caixa se algum dia vier algo fora da faixa.
    percent: Math.max(0, Math.min(100, raw.utilization)),
    resetsAt: typeof raw.resets_at === 'string' ? raw.resets_at : null
  }
}

function normalize(raw: RawUsage): UsageSnapshot {
  const limits = raw.rate_limits ?? null
  const extra = limits?.extra_usage ?? null
  return {
    plan: typeof raw.subscription_type === 'string' ? raw.subscription_type : null,
    available: raw.rate_limits_available === true,
    session: toWindow(limits?.five_hour),
    week: toWindow(limits?.seven_day),
    extra:
      extra?.is_enabled === true && typeof extra.used_credits === 'number'
        ? { used: extra.used_credits, currency: extra.currency ?? 'USD' }
        : null,
    at: Date.now()
  }
}

let cached: UsageSnapshot | null = null
let inFlight: Promise<UsageSnapshot | null> | null = null
let listeners: Array<(usage: UsageSnapshot) => void> = []

export function getCachedUsage(): UsageSnapshot | null {
  return cached
}

export function onUsageChanged(cb: (usage: UsageSnapshot) => void): void {
  listeners.push(cb)
}

/** Marca a leitura como velha, para a proxima consulta ir buscar de novo. */
export function invalidateUsage(): void {
  if (cached) cached = { ...cached, at: 0 }
}

/**
 * Le o consumo atual.
 *
 * Devolve o cache quando ele e recente, a menos que `force` peca o contrario.
 * Chamadas concorrentes compartilham a mesma ida a rede.
 */
export async function readUsage(
  queryOf: () => Query | null,
  opts?: { force?: boolean }
): Promise<UsageSnapshot | null> {
  const fresh = cached && Date.now() - cached.at < MIN_REFRESH_MS
  if (fresh && !opts?.force) return cached
  if (inFlight) return inFlight

  // O `inFlight` e limpo aqui fora, e nao num `finally` la dentro: os
  // caminhos de saida antecipada (metodo ausente, sem sessao) nao tem `await`
  // nenhum antes do `return`, entao o corpo roda inteiro de forma SINCRONA e
  // o `finally` limparia a variavel ANTES desta atribuicao acontecer — o
  // proximo `if (inFlight)` acharia um promise ja resolvido e devolveria o
  // mesmo valor velho para sempre, congelando o medidor.
  const run = (async () => {
    try {
      const query = queryOf()
      if (!query) return cached

      const method = (query as unknown as Record<string, unknown>)[USAGE_METHOD]
      if (typeof method !== 'function') {
        console.warn(`[usage] ${USAGE_METHOD} nao existe nesta versao do SDK; medidor desligado.`)
        return null
      }

      const raw = (await Promise.race([
        (method as () => Promise<RawUsage>).call(query),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('timeout')), TIMEOUT_MS)
        )
      ])) as RawUsage

      const snapshot = normalize(raw)
      cached = snapshot
      for (const cb of listeners) cb(snapshot)
      return snapshot
    } catch (err) {
      console.warn('[usage] leitura falhou:', err)
      // Mantem o ultimo valor bom: um numero levemente velho informa mais do
      // que um medidor que pisca e some a cada falha de rede.
      return cached
    }
  })()

  inFlight = run
  try {
    return await run
  } finally {
    // So limpa se ainda for a nossa: uma leitura mais nova ja assumiu o posto.
    if (inFlight === run) inFlight = null
  }
}

// ---------------------------------------------------------------------------
// Formatacao (compartilhada entre a bandeja e o log)
// ---------------------------------------------------------------------------

/** "em 3h20" / "em 6 dias" — quanto falta para a janela zerar. */
export function formatResetIn(resetsAt: string | null): string | null {
  if (!resetsAt) return null
  const ms = new Date(resetsAt).getTime() - Date.now()
  if (!Number.isFinite(ms)) return null
  if (ms <= 0) return 'agora'
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `em ${minutes}min`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    const rest = minutes % 60
    return rest > 0 ? `em ${hours}h${String(rest).padStart(2, '0')}` : `em ${hours}h`
  }
  const days = Math.round(hours / 24)
  return `em ${days} dia${days > 1 ? 's' : ''}`
}

/**
 * Linha curta para a bandeja, ex.: "Semana: 2% restante · zera em 21h".
 *
 * Sem leitura ainda, pede para abrir o painel em vez de dizer "indisponivel":
 * medir exige uma sessao do agente de pe, e abrir uma so para montar o menu
 * subiria o processo da CLI em todo login, mesmo para quem nao vai conversar.
 */
export function summarizeForTray(usage: UsageSnapshot | null): string {
  if (!usage) return 'Consumo: abra o painel para medir'
  if (!usage.available) return 'Consumo: não se aplica (chave de API)'

  const parts: string[] = []
  const add = (label: string, w: UsageWindow | null): void => {
    if (!w) return
    const reset = formatResetIn(w.resetsAt)
    parts.push(`${label}: ${Math.round(100 - w.percent)}% restante${reset ? ` (zera ${reset})` : ''}`)
  }
  add('Sessão', usage.session)
  add('Semana', usage.week)
  return parts.length > 0 ? parts.join(' · ') : 'Consumo: indisponível'
}
