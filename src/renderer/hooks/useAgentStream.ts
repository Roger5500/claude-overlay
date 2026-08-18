import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChatMessage, PermissionRequest } from '../../shared/ipc.js'

export type AgentStatus = 'idle' | 'streaming'

/** Quanto tempo o mascote comemora o fim de um turno. */
const JUST_FINISHED_MS = 2500
/** Quanto tempo ele fica com cara de "acabei de olhar a sua tela". */
const JUST_LOOKED_MS = 1400

export interface AgentStream {
  messages: ChatMessage[]
  status: AgentStatus
  /** Erro do turno atual; `authError` distingue "falta credencial". */
  error: string | null
  authError: boolean
  /** Pedido de permissao aguardando resposta, se houver. */
  permission: PermissionRequest | null
  /** Ha ao menos uma ferramenta em execucao neste momento. */
  toolRunning: boolean
  /** Verdadeiro por alguns segundos apos o fim de um turno. */
  justFinished: boolean
  /** Verdadeiro logo apos ele capturar a sua janela — o sinal visivel de que olhou. */
  justLooked: boolean
  send: (text: string) => void
  cancel: () => void
  reset: () => void
  answerPermission: (allow: boolean) => void
}

/** Aplica um evento do agente sobre a mensagem correspondente. */
function updateMessage(
  list: ChatMessage[],
  id: string,
  fn: (m: ChatMessage) => ChatMessage
): ChatMessage[] {
  return list.map((m) => (m.id === id ? fn(m) : m))
}

export function useAgentStream(): AgentStream {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [status, setStatus] = useState<AgentStatus>('idle')
  const [error, setError] = useState<string | null>(null)
  const [authError, setAuthError] = useState(false)
  const [permission, setPermission] = useState<PermissionRequest | null>(null)
  // Contador em vez de varrer `messages`: um turno pode ter varias ferramentas
  // e o par start/end e a fonte confiavel de "ainda esta rodando".
  const [runningTools, setRunningTools] = useState(0)
  const [justFinished, setJustFinished] = useState(false)
  const finishTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [justLooked, setJustLooked] = useState(false)
  const lookTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    void window.overlay.getHistory().then(setMessages)

    const clearFinishTimer = (): void => {
      if (finishTimer.current) clearTimeout(finishTimer.current)
      finishTimer.current = null
    }
    /** Fim de turno: zera ferramentas e liga a janela curta de "terminei". */
    const settleTurn = (celebrate: boolean): void => {
      setRunningTools(0)
      clearFinishTimer()
      setJustFinished(celebrate)
      if (celebrate) {
        finishTimer.current = setTimeout(() => setJustFinished(false), JUST_FINISHED_MS)
      }
    }

    const unsubscribe = window.overlay.onAgentEvent((e) => {
      switch (e.type) {
        case 'user-message':
          setMessages((prev) => [
            ...prev,
            {
              id: e.messageId,
              role: 'user',
              text: e.text,
              tools: [],
              ...(e.sawScreen ? { sawScreen: true } : {})
            }
          ])
          break

        case 'turn-start':
          setError(null)
          setAuthError(false)
          setStatus('streaming')
          settleTurn(false)
          setMessages((prev) => [
            ...prev,
            { id: e.messageId, role: 'assistant', text: '', tools: [], streaming: true }
          ])
          break

        case 'text-delta':
          setMessages((prev) =>
            updateMessage(prev, e.messageId, (m) => ({ ...m, text: m.text + e.delta }))
          )
          break

        case 'tool-start':
          setRunningTools((n) => n + 1)
          setMessages((prev) =>
            updateMessage(prev, e.messageId, (m) => ({ ...m, tools: [...m.tools, e.tool] }))
          )
          break

        case 'tool-end':
          setRunningTools((n) => Math.max(0, n - 1))
          setMessages((prev) =>
            updateMessage(prev, e.messageId, (m) => ({
              ...m,
              tools: m.tools.map((t) =>
                t.id === e.toolId ? { ...t, status: e.status, ...(e.result ? { result: e.result } : {}) } : t
              )
            }))
          )
          break

        case 'screen-captured':
          // Sinal visivel de que ele fotografou a janela ativa. Marca a
          // mensagem do usuario tambem, para ficar registrado no historico.
          if (e.windowTitle) {
            setMessages((prev) => {
              const last = prev[prev.length - 1]
              if (!last || last.role !== 'user') return prev
              return [...prev.slice(0, -1), { ...last, sawScreen: true }]
            })
          }
          setJustLooked(true)
          if (lookTimer.current) clearTimeout(lookTimer.current)
          lookTimer.current = setTimeout(() => setJustLooked(false), JUST_LOOKED_MS)
          break

        case 'permission-request':
          setPermission(e.request)
          break

        case 'permission-resolved':
          setPermission((p) => (p && p.id === e.id ? null : p))
          break

        case 'turn-end':
          setStatus('idle')
          settleTurn(true)
          setMessages((prev) => updateMessage(prev, e.messageId, (m) => ({ ...m, streaming: false })))
          break

        case 'cancelled':
          setStatus('idle')
          settleTurn(false)
          setMessages((prev) =>
            updateMessage(prev, e.messageId, (m) => ({ ...m, streaming: false, error: 'Cancelado.' }))
          )
          break

        case 'error':
          setStatus('idle')
          settleTurn(false)
          setError(e.message)
          setAuthError(e.kind === 'auth')
          setPermission(null)
          if (e.messageId) {
            setMessages((prev) =>
              updateMessage(prev, e.messageId!, (m) => ({ ...m, streaming: false }))
            )
          }
          break
      }
    })

    return () => {
      unsubscribe()
      clearFinishTimer()
      if (lookTimer.current) clearTimeout(lookTimer.current)
    }
  }, [])

  // Sem acrescimo otimista: o main e a fonte unica das mensagens do usuario e
  // devolve `user-message`. Assim mensagens do painel e respostas do balao
  // entram na conversa pelo mesmo caminho, sem duplicar nem sumir.
  const send = useCallback((text: string) => {
    void window.overlay.sendMessage(text)
  }, [])

  const cancel = useCallback(() => void window.overlay.cancel(), [])

  const reset = useCallback(() => {
    void window.overlay.resetSession().then(() => {
      setMessages([])
      setError(null)
      setAuthError(false)
      setPermission(null)
      setStatus('idle')
      setRunningTools(0)
      setJustFinished(false)
    })
  }, [])

  const answerPermission = useCallback(
    (allow: boolean) => {
      if (!permission) return
      void window.overlay.resolvePermission(permission.id, allow)
      setPermission(null)
    },
    [permission]
  )

  return {
    messages,
    status,
    error,
    authError,
    permission,
    toolRunning: runningTools > 0,
    justFinished,
    justLooked,
    send,
    cancel,
    reset,
    answerPermission
  }
}
