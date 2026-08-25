import { useState } from 'react'
import type { Corner, Utterance } from '../shared/ipc.js'

interface Props {
  utterance: Utterance
  /** Canto onde o mascote esta; o rabicho aponta para ele. */
  corner: Corner
  onDismiss: () => void
  onAnswer: (answer: string) => void
}

/**
 * O balao de fala.
 *
 * Quando a fala traz `question`, ele deixa de ser aviso e vira um turno de
 * conversa: os `choices` viram botoes e ha um campo para resposta livre.
 * Antes disso o balao era um beco sem saida — ele oferecia ajuda e nao havia
 * como dizer sim sem abrir o painel e reexplicar tudo.
 */
export default function SpeechBubble({ utterance, corner, onDismiss, onAnswer }: Props): React.JSX.Element {
  const [draft, setDraft] = useState('')
  const asking = utterance.question !== null
  // O rabicho aponta para o mascote: lado pelo canto, e para cima quando ele
  // esta acima do balao (perto da borda de cima da tela).
  const side = corner.endsWith('right') ? 'right' : 'left'
  const vside = corner.startsWith('top') ? 'top' : 'bottom'

  function submitDraft(): void {
    const value = draft.trim()
    if (!value) return
    onAnswer(value)
  }

  return (
    <div
      className="bubble"
      data-side={side}
      data-vside={vside}
      data-asking={asking}
      // So tem efeito no macOS (ver `setHoverSolid` em main/window.ts): sem
      // isso o balao ficaria atravessavel igual a moldura transparente ao
      // redor dele.
      onPointerEnter={() => void window.overlay.setHoverSolid(true)}
      onPointerLeave={() => void window.overlay.setHoverSolid(false)}
    >
      <div className="bubble-body">
        <span className="bubble-text">{utterance.text}</span>
        {utterance.question && <span className="bubble-question">{utterance.question}</span>}
      </div>

      {asking ? (
        <div className="bubble-reply">
          <div className="bubble-choices">
            {utterance.choices?.map((choice) => (
              <button key={choice} className="chip" onClick={() => onAnswer(choice)}>
                {choice}
              </button>
            ))}
            <button className="chip ghost" onClick={onDismiss} title="Fechar sem responder">
              ✕
            </button>
          </div>
          <input
            className="bubble-input"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submitDraft()
              if (e.key === 'Escape') onDismiss()
            }}
            placeholder="ou escreva..."
            autoFocus
          />
        </div>
      ) : (
        // Comentario solto: continua sumindo sozinho, e clicar fecha antes.
        <button className="bubble-dismiss" onClick={onDismiss} title="Clique para fechar" />
      )}

      <span className="bubble-tail" />
    </div>
  )
}
