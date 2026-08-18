interface Props {
  open: boolean
}

/**
 * O olho do mascote, em miniatura.
 *
 * Desenhado, e nao emoji, para seguir o mesmo traco do resto: bloco de canto
 * reto, com a largura vindo da espessura do traco e a altura do comprimento
 * do segmento — o mesmo truque usado em `shared/mascot.ts`.
 *
 * Aberto e o bloco cheio da cara canonica; fechado e o tracinho baixo, que e
 * literalmente o olho dele dormindo.
 */
export default function EyeIcon({ open }: Props): React.JSX.Element {
  return (
    <svg
      className="eye-icon"
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeLinecap="butt"
    >
      {open ? (
        <path d="M 12 5 V 19" strokeWidth={10} />
      ) : (
        <path d="M 4 14 H 20" strokeWidth={5} />
      )}
    </svg>
  )
}
