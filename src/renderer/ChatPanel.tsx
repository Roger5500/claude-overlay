import { useEffect, useRef } from 'react'
import type { ChatMessage, PermissionRequest, ToolCall } from '../shared/ipc.js'
import EyeIcon from './EyeIcon.js'
import MessageInput from './MessageInput.js'
import SpendGateCard from './SpendGateCard.js'
import UsageMeter from './UsageMeter.js'

interface Props {
  messages: ChatMessage[]
  streaming: boolean
  error: string | null
  authError: boolean
  permission: PermissionRequest | null
  onSend: (text: string) => void
  onCancel: () => void
  onReset: () => void
  onClose: () => void
  onAnswerPermission: (allow: boolean) => void
}

const STATUS_ICON: Record<ToolCall['status'], string> = {
  running: '🔧',
  done: '✓',
  error: '✗'
}

function ToolChip({ tool }: { tool: ToolCall }): React.JSX.Element {
  return (
    <div className={`tool ${tool.status}`}>
      <div className="tool-head">
        <span>{STATUS_ICON[tool.status]}</span>
        <span className="tool-name">{tool.name}</span>
        <span className="tool-summary">{tool.summary}</span>
      </div>
      {tool.result && <pre className="tool-result">{tool.result}</pre>}
    </div>
  )
}

export default function ChatPanel(props: Props): React.JSX.Element {
  const { messages, streaming, error, authError, permission } = props
  const endRef = useRef<HTMLDivElement>(null)

  // Mantem a conversa rolada para o fim conforme o texto chega.
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' })
  }, [messages, permission])

  return (
    <div className="panel">
      <div className="panel-header">
        <span className="panel-title">Claude</span>
        <button className="icon-btn" onClick={props.onReset} title="Limpar conversa">
          Limpar
        </button>
        <button className="icon-btn" onClick={props.onClose} title="Fechar painel">
          ✕
        </button>
      </div>

      <UsageMeter />
      <SpendGateCard />

      <div className="messages">
        {messages.length === 0 && !error && (
          <p className="empty">
            Pergunte algo, ou peça uma ação real na máquina — por exemplo:
            <br />
            <em>&quot;rode ls nesta pasta&quot;</em>
          </p>
        )}

        {messages.map((m) => (
          <div key={m.id} className={`msg ${m.role}`}>
            <span className="msg-role">
              {m.role === 'user' ? 'Você' : 'Claude'}
              {m.sawScreen && (
                <span className="saw-screen" title="Esta mensagem levou uma captura da sua janela">
                  <EyeIcon open />
                  viu a tela
                </span>
              )}
            </span>
            {m.tools.map((t) => (
              <ToolChip key={t.id} tool={t} />
            ))}
            {m.text && <div className="msg-text">{m.text}</div>}
            {m.streaming && !m.text && <span className="cursor">▍</span>}
            {m.error && <div className="msg-error">{m.error}</div>}
          </div>
        ))}

        {permission && (
          <div className="permission">
            <div className="permission-title">{permission.title}</div>
            <pre className="permission-summary">{permission.summary}</pre>
            {permission.description && <div className="permission-desc">{permission.description}</div>}
            <div className="permission-actions">
              <button className="deny" onClick={() => props.onAnswerPermission(false)}>
                Negar
              </button>
              <button className="allow" onClick={() => props.onAnswerPermission(true)}>
                Permitir
              </button>
            </div>
          </div>
        )}

        {error && (
          <div className="msg-error">
            {error}
            {authError && (
              <div className="auth-hint">
                O app usa a credencial que já estiver no ambiente — não guarda nem pede chave.
              </div>
            )}
          </div>
        )}

        <div ref={endRef} />
      </div>

      <MessageInput
        disabled={streaming || permission !== null}
        streaming={streaming}
        onSend={props.onSend}
        onCancel={props.onCancel}
      />
    </div>
  )
}
