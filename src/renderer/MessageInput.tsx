import { useEffect, useRef, useState } from 'react'
import EyeIcon from './EyeIcon.js'

interface Props {
  disabled: boolean
  streaming: boolean
  onSend: (text: string) => void
  onCancel: () => void
}

export default function MessageInput({ disabled, streaming, onSend, onCancel }: Props): React.JSX.Element {
  const [text, setText] = useState('')
  const [seeScreen, setSeeScreen] = useState(true)
  const ref = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    void window.overlay.getSeeScreen().then(setSeeScreen)
  }, [])

  function toggleSeeScreen(): void {
    const next = !seeScreen
    setSeeScreen(next)
    void window.overlay.setSeeScreen(next)
  }

  function submit(): void {
    const value = text.trim()
    if (!value || disabled) return
    onSend(value)
    setText('')
    if (ref.current) ref.current.style.height = 'auto'
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>): void {
    // Enter envia; Shift+Enter quebra linha.
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      submit()
    }
  }

  function handleInput(e: React.ChangeEvent<HTMLTextAreaElement>): void {
    setText(e.target.value)
    // Cresce com o conteudo ate o max-height definido no CSS.
    const el = e.target
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }

  return (
    <div className="composer">
      {/* Sem este botao, toda mensagem — ate um "obrigado" — mandaria uma
          captura da tela junto, com o custo e a exposicao que isso implica. */}
      <button
        className="eye-toggle"
        data-on={seeScreen}
        onClick={toggleSeeScreen}
        title={
          seeScreen
            ? 'Ele vê sua janela ao enviar. Clique para desligar.'
            : 'Ele não vê sua tela. Clique para ligar.'
        }
        aria-label="Alternar se ele vê a tela"
        aria-pressed={seeScreen}
      >
        <EyeIcon open={seeScreen} />
      </button>
      <textarea
        ref={ref}
        value={text}
        onChange={handleInput}
        onKeyDown={handleKeyDown}
        placeholder="Pergunte ou cole algo..."
        rows={1}
        autoFocus
      />
      {streaming ? (
        <button className="stop" onClick={onCancel} title="Interromper">
          Parar
        </button>
      ) : (
        <button onClick={submit} disabled={disabled || !text.trim()}>
          Enviar
        </button>
      )}
    </div>
  )
}
