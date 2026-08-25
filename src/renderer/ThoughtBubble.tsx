import type { Corner } from '../shared/ipc.js'

interface Props {
  /** Canto onde o mascote esta; o rabicho aponta para ele. */
  corner: Corner
}

/**
 * O balao de pensamento do modo de espera: uma moeda girando devagar.
 *
 * Aparece quando a janela de 5 horas do plano acaba e ele vai dormir num canto
 * — e o que diz "estou esperando token voltar" sem precisar de texto.
 *
 * Ao contrario de tudo que e desenhado no mascote, aqui NAO vale a restricao
 * de "nada fora da silhueta": este balao tem retangulo proprio no recorte da
 * janela (ver o ramo `thought` de `applyShape`, em main/window.ts), entao a
 * moeda pode girar e brilhar a vontade.
 *
 * O giro e um `scaleX` que passa por zero, e nao um `rotateY` com perspectiva:
 * sem GPU util (a aceleracao esta desligada neste app), o caminho 3D cairia em
 * rasterizacao por software a cada quadro. Achatar horizontalmente da a mesma
 * leitura de moeda virando pela metade do custo.
 */
export default function ThoughtBubble({ corner }: Props): React.JSX.Element {
  const side = corner.endsWith('right') ? 'right' : 'left'

  return (
    <div
      className="thought"
      data-side={side}
      // So tem efeito no macOS — ver o mesmo comentario em SpeechBubble.tsx.
      onPointerEnter={() => void window.overlay.setHoverSolid(true)}
      onPointerLeave={() => void window.overlay.setHoverSolid(false)}
    >
      <span className="thought-coin" aria-hidden="true">
        <svg viewBox="0 0 24 24" className="thought-coin-face">
          <circle cx="12" cy="12" r="10" className="coin-body" />
          <circle cx="12" cy="12" r="7" className="coin-ring" />
          {/* O "token": um asterisco, a marca do Claude, em vez de cifrao —
              o que acabou nao foi dinheiro, foi cota. */}
          <path
            className="coin-mark"
            d="M 12 7.5 V 16.5 M 8.1 9.75 L 15.9 14.25 M 15.9 9.75 L 8.1 14.25"
          />
        </svg>
      </span>
      {/* Bolinhas do balao de pensamento, subindo do mascote ate a moeda. */}
      <span className="thought-dot thought-dot-a" />
      <span className="thought-dot thought-dot-b" />
    </div>
  )
}
