import { useEffect, useRef, useState } from 'react'
import {
  BLOCK_PATH,
  EYES,
  blockTransform,
  type MascotMood
} from '../../shared/mascot.js'

/**
 * Fechar e rapido, abrir e quase o dobro: piscada de bicho, nao de obturador.
 * Simetrico fica com cara de corte de video.
 */
export const LID_CLOSE_MS = 90
export const LID_OPEN_MS = 160

/**
 * Piso entre duas piscadas. Num turno com varias ferramentas o humor pula
 * `working` <-> `thinking` a cada chamada, as vezes com menos de meio segundo
 * entre elas; piscando em todas, o mascote passaria boa parte do turno de olho
 * fechado. Dentro da rajada a troca e seca — o que ja esta se mexendo esconde
 * o corte, e o que se quer evitar e justamente a metralhadora de piscadas.
 */
const MIN_LID_GAP_MS = 400

export type LidPhase = 'rest' | 'closing' | 'opening'

export interface MascotEyes {
  left: string
  right: string
  stroke: number
  /** Leva a barra canonica ate a altura desta cara; ausente fora da familia. */
  transform: string | undefined
  /**
   * A ultima troca foi de bloco para bloco. E o que autoriza o CSS a
   * interpolar: fora disso o `transform` muda junto com o path, e interpolar
   * um ao lado do outro deformaria o desenho no meio do caminho.
   */
  morphing: boolean
  lid: LidPhase
}

function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * Suaviza a troca de expressao do mascote.
 *
 * Antes o `d` dos olhos trocava no mesmo quadro em que o humor mudava — um
 * corte seco bem no meio da unica parte do mascote que carrega emocao. Aqui a
 * troca ganha um caminho para cada tipo de mudanca:
 *
 * - **Familia de blocos** (`idle`/`thinking`/`attentive`/`held`): sao a mesma
 *   barra em alturas diferentes, entao a cara nova entra na hora e quem anima
 *   e o CSS, interpolando `transform` e `stroke-width`. E o caso mais comum no
 *   uso normal — e justamente onde o corte mais aparecia.
 * - **Formas diferentes** (`X`, sorriso, fendas...): nao ha correspondencia
 *   ponto a ponto possivel, entao a troca acontece com a palpebra fechada, que
 *   e como desenho animado muda de expressao sem cortar.
 *
 * Devolve tambem a fase da palpebra, para o CSS animar o fechar e o abrir.
 * Trocas em rajada caem no corte seco (ver `MIN_LID_GAP_MS`).
 */
export function useMascotEyes(mood: MascotMood): MascotEyes {
  const [shown, setShown] = useState(mood)
  const [lid, setLid] = useState<LidPhase>('rest')
  const [morphing, setMorphing] = useState(false)
  const swappedAt = useRef(0)

  useEffect(() => {
    if (mood === shown) {
      // Voltou para a cara que ja esta na tela antes de a palpebra fechar
      // (acontece em estado que pisca, tipo segurar e soltar rapido): reabre,
      // em vez de esperar de olho fechado uma troca que nao vem mais.
      setLid((phase) => (phase === 'closing' ? 'opening' : phase))
      return
    }

    const reduced = prefersReducedMotion()
    const morphable = EYES[mood].block != null && EYES[shown].block != null
    const inBurst = Date.now() - swappedAt.current < MIN_LID_GAP_MS

    // Tres motivos para a cara nova entrar na hora, sem palpebra: no morph
    // quem anima e o CSS (e o desenho e valido em qualquer ponto do percurso);
    // em rajada a piscada e que atrapalharia; e com movimento reduzido nao ha
    // animacao nenhuma a fazer.
    if (reduced || morphable || inBurst) {
      swappedAt.current = Date.now()
      setShown(mood)
      setMorphing(morphable && !reduced)
      return
    }

    setLid('closing')
    const id = setTimeout(() => {
      swappedAt.current = Date.now()
      setShown(mood)
      setMorphing(false)
      setLid('opening')
    }, LID_CLOSE_MS)
    return () => clearTimeout(id)
  }, [mood, shown])

  useEffect(() => {
    if (lid !== 'opening') return
    const id = setTimeout(() => setLid('rest'), LID_OPEN_MS)
    return () => clearTimeout(id)
  }, [lid])

  const eyes = EYES[shown]
  return {
    left: eyes.block ? BLOCK_PATH.left : eyes.left,
    right: eyes.block ? BLOCK_PATH.right : eyes.right,
    stroke: eyes.stroke,
    transform: eyes.block ? blockTransform(eyes.block) : undefined,
    morphing,
    lid
  }
}
