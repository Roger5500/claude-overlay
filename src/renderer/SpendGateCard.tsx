import { useEffect, useState } from 'react'
import type { SpendGate } from '../shared/ipc.js'

/**
 * O card que aparece quando a janela do plano estoura.
 *
 * Enquanto ele estiver na tela sem resposta, **nada e enviado** — nem o chat
 * nem as olhadas do observador. E de proposito: a alternativa seria gastar o
 * seu dinheiro primeiro e perguntar depois.
 *
 * As duas opcoes dizem a consequencia, nao so o rotulo. "Usar creditos" gasta
 * dinheiro de verdade; a decisao vale so ate aquela janela virar, e o card
 * volta a aparecer no proximo estouro.
 */

function quandoVira(resetsAt: number | null): string {
  if (!resetsAt) return 'quando a janela virar'
  const ms = resetsAt - Date.now()
  if (ms <= 0) return 'a qualquer momento'
  const minutos = Math.round(ms / 60_000)
  if (minutos < 60) return `em ${minutos}min`
  const horas = Math.floor(minutos / 60)
  if (horas < 24) {
    const resto = minutos % 60
    return resto > 0 ? `em ${horas}h${String(resto).padStart(2, '0')}` : `em ${horas}h`
  }
  const dias = Math.round(horas / 24)
  return `em ${dias} dia${dias > 1 ? 's' : ''}`
}

export default function SpendGateCard(): React.JSX.Element | null {
  const [gate, setGate] = useState<SpendGate | null>(null)

  useEffect(() => {
    let vivo = true
    void window.overlay.getSpendGate().then((g) => {
      if (vivo) setGate(g)
    })
    const off = window.overlay.onSpendGateChanged((g) => {
      if (vivo) setGate(g)
    })
    return () => {
      vivo = false
      off()
    }
  }, [])

  if (!gate || gate.state === 'ok') return null

  const janela = gate.window === 'week' ? 'semanal' : 'de 5 horas'
  const vira = quandoVira(gate.resetsAt)

  // Ja decidiu: vira uma faixa discreta de estado, com a saida do lado.
  if (gate.state === 'allowed' || gate.state === 'blocked') {
    const pago = gate.state === 'allowed'
    return (
      <div className="spend-gate" data-state={gate.state}>
        <div className="spend-gate-title">
          {pago
            ? `Usando créditos (dinheiro real) — plano ${janela} zera ${vira}`
            : `Parado até o plano ${janela} virar, ${vira}`}
        </div>
        <div className="spend-gate-actions">
          <button
            className={pago ? 'deny' : 'allow'}
            onClick={() => void window.overlay.decideSpend(pago ? 'paused' : 'paid')}
          >
            {pago ? 'Parar de gastar' : 'Usar créditos'}
          </button>
        </div>
      </div>
    )
  }

  // Ainda nao decidiu: o card cheio, bloqueando o envio.
  return (
    <div className="spend-gate" data-state="deciding">
      <div className="spend-gate-title">Sua janela {janela} do plano acabou</div>
      <p className="spend-gate-desc">
        Ela zera {vira}. Até você escolher, nada é enviado — nem o chat, nem as
        olhadas do observador.
        {gate.spending && ' Atenção: o servidor já está cobrando dos créditos.'}
      </p>
      <div className="spend-gate-actions">
        <button className="deny" onClick={() => void window.overlay.decideSpend('paused')}>
          Ficar parado
        </button>
        <button className="allow" onClick={() => void window.overlay.decideSpend('paid')}>
          Usar créditos (dinheiro real)
        </button>
      </div>
    </div>
  )
}
