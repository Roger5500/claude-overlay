import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, ipcMain } from 'electron'
import { Channels, type AgentEvent } from '../shared/ipc.js'
import { AgentSession } from './agent.js'
import { takeContext } from './askContext.js'
import { setAgentBusy, stopSpeaking } from './creature.js'
import { getHistory, getSeeScreen, setHistory, setSeeScreenPref } from './store.js'
import { captureActiveWindow } from './vision.js'
import { dragEnd, dragMove, dragStart, getWindow, setPanelOpen } from './window.js'

let session: AgentSession | null = null

/**
 * Le o contrato de comportamento que vai para o prompt do agente.
 *
 * `app.getAppPath()` e a raiz do projeto tanto em `npm run dev` quanto no
 * build — e o mesmo mecanismo que o autostart usa para se localizar. Fica
 * aqui, e nao em `agent.ts`, porque aquele arquivo nao importa `electron` de
 * proposito.
 *
 * Arquivo ausente ou ilegivel nao derruba o app: o agente sobe sem as regras
 * extras. A trava dura de `guard.ts` continua valendo de qualquer jeito.
 */
function loadRules(): string {
  try {
    return readFileSync(join(app.getAppPath(), 'REGRAS.md'), 'utf8')
  } catch (err) {
    console.warn('Nao foi possivel ler REGRAS.md:', err)
    return ''
  }
}

/** Handlers de janela/app. */
export function registerWindowIpc(): void {
  ipcMain.handle(Channels.setPanelOpen, (_e, open: boolean) => setPanelOpen(open))
  ipcMain.handle(Channels.dragStart, () => dragStart())
  ipcMain.handle(Channels.dragMove, (_e, dx: number, dy: number) => dragMove(dx, dy))
  ipcMain.handle(Channels.dragEnd, () => dragEnd())
  ipcMain.handle(Channels.dismissSpeech, () => stopSpeaking())
  ipcMain.handle(Channels.quit, () => app.quit())
}

/**
 * Responder o balao inicia um turno com o contexto ja montado.
 *
 * E o que faz o "sim" valer alguma coisa: sem isso voce teria que abrir o
 * painel e reexplicar uma situacao que ele mesmo acabou de observar.
 */
export function registerSpeechIpc(): void {
  ipcMain.handle(Channels.answerSpeech, (_e, contextId: string, answer: string) => {
    const context = takeContext(contextId)
    stopSpeaking()
    if (!session) return

    const parts = context
      ? [
          `[Voce estava me acompanhando na tela e perguntou algo. Contexto:`,
          `- o que voce observou: ${context.doing}`,
          ...(context.notable ? [`- o que chamou sua atencao: ${context.notable}`] : []),
          `- sua pergunta: ${context.question}`,
          `]`,
          '',
          `Minha resposta: ${answer}`
        ]
      : [answer]

    // A conversa mostra so a sua resposta; o contexto vai para o modelo.
    session.send(parts.join('\n'), undefined, answer)
  })
}

/** Handlers do agente, ligando a AgentSession ao renderer via IPC. */
export function registerAgentIpc(): AgentSession {
  const emit = (event: AgentEvent): void => {
    const win = getWindow()
    if (win && !win.isDestroyed()) win.webContents.send(Channels.agentEvent, event)

    // Enquanto o agente trabalha o mascote para de passear e presta atencao.
    if (event.type === 'turn-start') setAgentBusy(true)
    if (event.type === 'turn-end' || event.type === 'error' || event.type === 'cancelled') {
      setAgentBusy(false)
    }

    // Persiste ao fim de cada turno, para que fechar o app no meio da
    // conversa nao perca o que ja foi respondido.
    if (event.type === 'turn-end' && session) setHistory(session.getHistory())
  }

  session = new AgentSession(emit, { rules: loadRules })
  session.setHistory(getHistory())

  ipcMain.handle(Channels.sendMessage, async (_e, text: string) => {
    // A captura so acontece aqui, no envio de uma mensagem sua. Nao existe
    // captura periodica em lugar nenhum do app.
    const image = getSeeScreen() ? await captureActiveWindow() : null
    if (getSeeScreen()) {
      emit({ type: 'screen-captured', windowTitle: image?.windowTitle ?? null })
    }
    session!.send(text, image ?? undefined)
  })
  ipcMain.handle(Channels.getSeeScreen, () => getSeeScreen())
  ipcMain.handle(Channels.setSeeScreen, (_e, value: boolean) => setSeeScreenPref(value))
  ipcMain.handle(Channels.cancel, () => session!.cancel())
  ipcMain.handle(Channels.resolvePermission, (_e, id: string, allow: boolean) => {
    session!.resolvePermission(id, allow)
  })
  ipcMain.handle(Channels.getHistory, () => session!.getHistory())
  ipcMain.handle(Channels.resetSession, async () => {
    await session!.reset()
    setHistory([])
  })

  return session
}

/** Persiste o historico da sessao atual (chamado ao sair). */
export function flushHistory(): void {
  if (session) setHistory(session.getHistory())
}

export function disposeAgent(): void {
  session?.dispose()
  session = null
}
