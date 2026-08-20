import { useEffect, useState } from 'react'
import type { UsageSnapshot, UsageWindow } from '../shared/ipc.js'

/**
 * O medidor de consumo do plano, espelhando o "Account & usage".
 *
 * Mostra **percentual restante**, e nao tokens, porque o plano de assinatura
 * nao e medido em tokens — o servidor nao expoe essa contagem nem para o
 * proprio "Account & usage". O que ha e quanto de cada janela (5 horas e 7
 * dias) ja foi consumido e quando ela zera.
 *
 * A barra e preenchida pelo que foi USADO (cresce conforme aperta) enquanto o
 * numero ao lado diz o que RESTA — que e a pergunta real de quem olha.
 */

/** Acima disto a janela vira aviso; acima do segundo, alerta. */
const WARN_AT = 75
const CRITICAL_AT = 90

function levelOf(percent: number): 'ok' | 'warn' | 'critical' {
  if (percent >= CRITICAL_AT) return 'critical'
  if (percent >= WARN_AT) return 'warn'
  return 'ok'
}

/** "3h20" / "6 dias" — quanto falta para zerar. */
function resetIn(resetsAt: string | null): string | null {
  if (!resetsAt) return null
  const ms = new Date(resetsAt).getTime() - Date.now()
  if (!Number.isFinite(ms)) return null
  if (ms <= 0) return 'agora'
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `${minutes}min`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    const rest = minutes % 60
    return rest > 0 ? `${hours}h${String(rest).padStart(2, '0')}` : `${hours}h`
  }
  const days = Math.round(hours / 24)
  return `${days} dia${days > 1 ? 's' : ''}`
}

function Bar({ label, window }: { label: string; window: UsageWindow }): React.JSX.Element {
  const remaining = Math.round(100 - window.percent)
  const reset = resetIn(window.resetsAt)
  return (
    <div className="usage-row" data-level={levelOf(window.percent)}>
      <span className="usage-label">{label}</span>
      <span className="usage-track" role="img" aria-label={`${remaining}% restante`}>
        <span className="usage-fill" style={{ width: `${window.percent}%` }} />
      </span>
      <span className="usage-value">{remaining}%</span>
      {reset && <span className="usage-reset">zera em {reset}</span>}
    </div>
  )
}

export default function UsageMeter(): React.JSX.Element | null {
  const [usage, setUsage] = useState<UsageSnapshot | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let alive = true
    void window.overlay.getUsage().then((u) => {
      if (!alive) return
      setUsage(u)
      setLoading(false)
    })
    // O main empurra cada leitura nova (fim de turno, aviso de rate limit),
    // entao o medidor nao fica perguntando de tempos em tempos.
    const off = window.overlay.onUsageChanged((u) => {
      if (alive) setUsage(u)
    })
    return () => {
      alive = false
      off()
    }
  }, [])

  if (loading) return <div className="usage usage-empty">consumo do plano…</div>

  // Sem dado utilizavel o medidor some por inteiro: uma barra vazia so ocuparia
  // espaco do painel sem dizer nada.
  if (!usage) return null
  if (!usage.available) {
    return <div className="usage usage-empty">consumo do plano não se aplica (chave de API)</div>
  }
  if (!usage.session && !usage.week) return null

  return (
    <div className="usage">
      {usage.session && <Bar label="Sessão" window={usage.session} />}
      {usage.week && <Bar label="Semana" window={usage.week} />}
      {usage.extra && (
        <div className="usage-extra">
          créditos extras usados:{' '}
          {(usage.extra.used / 100).toLocaleString('pt-BR', {
            style: 'currency',
            currency: usage.extra.currency
          })}
        </div>
      )}
    </div>
  )
}
