import { useRef } from 'react'
import type { Activity, Quirk } from '../shared/ipc.js'
import {
  BODY_PATH,
  LEG_HEIGHT,
  LEG_RECTS,
  LEG_TOP,
  VIEW_H,
  VIEW_W,
  type MascotMood
} from '../shared/mascot.js'
import { useMascotEyes } from './hooks/useMascotEyes.js'

interface Props {
  mood: MascotMood
  activity: Activity
  facing: 'left' | 'right'
  /** Cacoete de corpo do momento (sorteado em main/creature.ts), se houver. */
  quirk: Quirk | null
  onClick: () => void
  /** Avisa que voce pegou/soltou ele, para a cara e a animacao reagirem. */
  onHeldChange: (held: boolean) => void
}

/** Deslocamento minimo, em px, para tratar o gesto como arraste e nao clique. */
const DRAG_THRESHOLD = 4

/**
 * O mascote.
 *
 * O arraste e feito manualmente (pointer events + IPC) em vez de
 * `-webkit-app-region: drag`: uma regiao de arraste nativa consome o
 * mousedown e o clique nunca dispara, o que deixaria o mascote impossivel de
 * abrir. Aqui o gesto so vira clique se o ponteiro nao andou.
 */
export default function Orb({
  mood,
  activity,
  facing,
  quirk,
  onClick,
  onHeldChange
}: Props): React.JSX.Element {
  const origin = useRef<{ x: number; y: number } | null>(null)
  const moved = useRef(false)
  // A cara desenhada nao e necessariamente a do humor atual: numa troca que
  // precisa de piscada, o hook segura a anterior ate a palpebra fechar.
  const eyes = useMascotEyes(mood)

  function handlePointerDown(e: React.PointerEvent<HTMLButtonElement>): void {
    if (e.button !== 0) return
    origin.current = { x: e.screenX, y: e.screenY }
    moved.current = false
    e.currentTarget.setPointerCapture(e.pointerId)
    // Reage ja no apertar, sem esperar o ponteiro andar: o estado e local, o
    // que da resposta imediata sem uma ida e volta por IPC.
    onHeldChange(true)
    void window.overlay.dragStart()
  }

  function handlePointerMove(e: React.PointerEvent<HTMLButtonElement>): void {
    if (!origin.current) return
    const dx = e.screenX - origin.current.x
    const dy = e.screenY - origin.current.y
    if (!moved.current && Math.hypot(dx, dy) < DRAG_THRESHOLD) return
    moved.current = true
    void window.overlay.dragMove(dx, dy)
  }

  function handlePointerUp(e: React.PointerEvent<HTMLButtonElement>): void {
    if (!origin.current) return
    e.currentTarget.releasePointerCapture(e.pointerId)
    const wasDrag = moved.current
    origin.current = null
    onHeldChange(false)
    void window.overlay.dragEnd()
    if (!wasDrag) onClick()
  }

  /** Soltar fora do botao (ou perder a captura) tambem larga o mascote. */
  function handlePointerCancel(): void {
    if (!origin.current) return
    origin.current = null
    onHeldChange(false)
    void window.overlay.dragEnd()
  }

  /**
   * So tem efeito no macOS (ver `setHoverSolid` em main/window.ts): avisa o
   * main que o ponteiro esta sobre o mascote, para o clique parar de
   * atravessar a janela. Nas outras plataformas o main ignora a chamada —
   * elas recortam a janela por `setShape`, que nao depende de hover.
   */
  function handlePointerEnter(): void {
    void window.overlay.setHoverSolid(true)
  }

  function handlePointerLeave(): void {
    void window.overlay.setHoverSolid(false)
  }

  return (
    <button
      className="orb"
      data-mood={mood}
      data-activity={activity}
      data-facing={facing}
      data-quirk={quirk ?? undefined}
      data-held={mood === 'held' || undefined}
      data-lid={eyes.lid === 'rest' ? undefined : eyes.lid}
      data-morph={eyes.morphing || undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handlePointerCancel}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      title="Claude Overlay"
      aria-label="Abrir painel do Claude"
    >
      {/* A janela e recortada nesta mesma silhueta (ver shared/mascot.ts),
          entao nada pode ser desenhado fora dela: sem sombra, sem escalar
          acima de 1 e sem deslocar o corpo. As pernas so ENCOLHEM ao andar,
          o que as mantem dentro do recorte. */}
      <svg className="mascot" viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} aria-hidden="true">
        {LEG_RECTS.map((leg, i) => (
          <rect
            key={leg.x}
            className="mascot-leg"
            // Pernas alternadas: um par sobe enquanto o outro apoia.
            data-leg={i % 2 === 0 ? 'a' : 'b'}
            x={leg.x}
            y={LEG_TOP}
            width={leg.width}
            height={LEG_HEIGHT}
          />
        ))}
        <path className="mascot-body" d={BODY_PATH} />
        {/* Quatro grupos aninhados, um `transform` para cada trabalho — sem
            isso eles se sobrescreveriam, e a ultima regra do CSS a casar
            apagaria as outras:
              lid   → a piscada que cobre a troca de expressao
              eyes  → o humor (piscar, derivar, tremer)
              gaze  → a direcao do olhar (caminhada, cacoetes)
              shape → o morph dentro da familia de blocos */}
        <g className="mascot-lid">
          <g className="mascot-eyes" fill="none" strokeLinecap="butt" strokeLinejoin="miter">
            <g className="mascot-gaze">
              <g className="mascot-shape" style={{ transform: eyes.transform }}>
                <path d={eyes.left} strokeWidth={eyes.stroke} />
                <path d={eyes.right} strokeWidth={eyes.stroke} />
              </g>
            </g>
          </g>
        </g>
      </svg>
    </button>
  )
}
