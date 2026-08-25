import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, ipcMain } from 'electron'
import {
  Channels,
  type AgentEvent,
  type SpendChoice,
  type UsageSnapshot
} from '../shared/ipc.js'
import { AgentSession } from './agent.js'
import { takeContext } from './askContext.js'
import { setAgentBusy, setOutOfTokens, stopSpeaking } from './creature.js'
import {
  canSpend,
  decide,
  evaluate,
  getSpendGate,
  isSessionExhausted,
  onSpendGateChanged
} from './spendGate.js'
import { takePendingChatContext } from './observer.js'
import { matchShortcut } from './pythonRouter.js'
import { getHistory, getSeeScreen, setHistory, setSeeScreenPref } from './store.js'
import { onUsageChanged, readUsage } from './usage.js'
import { captureActiveWindow } from './vision.js'
import { dragEnd, dragMove, dragStart, getWindow, setHoverSolid, setPanelOpen } from './window.js'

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
  ipcMain.handle(Channels.setHoverSolid, (_e, solid: boolean) => setHoverSolid(solid))
  ipcMain.handle(Channels.dismissSpeech, () => stopSpeaking())
  ipcMain.handle(Channels.quit, () => app.quit())
}

/**
 * Responder o balao inicia um turno com o contexto ja montado.
 *
 * E o que faz o "sim" valer alguma coisa: sem isso voce teria que abrir o
 * painel e reexplicar uma situacao que ele mesmo acabou de observar.
 *
 * De proposito, este canal NAO passa pelo roteador Python (`matchShortcut`,
 * usado em `Channels.sendMessage` abaixo). O texto aqui e resposta a uma
 * pergunta que o proprio mascote fez, com contexto ja montado — nao um
 * comando livre. Rodar o roteador nele arriscaria interceptar por
 * coincidencia lexica algo como "abre o vscode pra ver", que nesse contexto
 * tem outro significado.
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

    // Fim de turno e quando o consumo mudou de verdade — e o momento em que
    // um medidor velho na tela seria mais enganoso.
    if (event.type === 'turn-end') void refreshUsage({ force: true })
  }

  session = new AgentSession(emit, { rules: loadRules })
  session.setHistory(getHistory())

  // Empurra cada leitura nova para o painel, para o medidor nao depender de o
  // renderer ficar perguntando.
  onUsageChanged((usage) => {
    const win = getWindow()
    if (win && !win.isDestroyed()) win.webContents.send(Channels.usageChanged, usage)
    // Toda leitura nova reavalia o portao: e aqui que "passou de 100%" vira
    // "para tudo e pergunta".
    evaluate(usage)
  })

  onSpendGateChanged((gate) => {
    const win = getWindow()
    if (win && !win.isDestroyed()) win.webContents.send(Channels.spendGateChanged, gate)
    // Ir esperar no canto e SO para a janela de 5 horas: e a que estoura no
    // meio do trabalho e volta em horas. A semanal tambem bloqueia o envio
    // (o portao acima cuida disso), mas mandar o mascote sumir da tela por um
    // ou dois dias seria sumico, nao espera.
    //
    // As duas condicoes sao necessarias: a de 5 horas acabou E o gasto nao
    // esta autorizado. Autorizando credito, ele volta a trabalhar e portanto
    // volta a passear.
    setOutOfTokens(isSessionExhausted() && !canSpend())
  })

  ipcMain.handle(Channels.sendMessage, async (_e, text: string) => {
    // Antes de qualquer coisa — inclusive antes da captura de tela, que tem
    // custo proprio — pergunta ao roteador Python local (pet_router/) se
    // isto e um atalho conhecido (abrir programa, abrir URL, disparar
    // busca). Se bater, a acao ja foi executada pelo proprio daemon: aqui so
    // resta nao abrir um turno de LLM. Daemon fora do ar, timeout, ou nada
    // batendo (Rota D) => `null`, e o resto desta funcao roda exatamente como
    // antes, como se esta chamada nao existisse.
    const shortcut = await matchShortcut(text)
    if (shortcut) {
      console.log('[pythonRouter] atalho executado, LLM nao foi chamado:', shortcut.route, shortcut.action)
      return
    }

    // A captura so acontece aqui, no envio de uma mensagem sua. Nao existe
    // captura periodica em lugar nenhum do app.
    const image = getSeeScreen() ? await captureActiveWindow() : null
    if (getSeeScreen()) {
      emit({ type: 'screen-captured', windowTitle: image?.windowTitle ?? null })
    }

    // Se o observador flagrou uma mensagem de chat (WhatsApp, Telegram etc.)
    // esperando resposta desde a ultima vez que voce mandou algo no painel,
    // ela entra como contexto extra para o modelo — e o que deixa a conversa
    // fluida sem voce ter que explicar "ah, o Fulano me chamou". So no texto
    // enviado ao modelo, nunca no que aparece na bolha (mesmo mecanismo de
    // `displayText` usado pela resposta do balao, ver `registerSpeechIpc`).
    const chatContext = takePendingChatContext()
    const textForModel = chatContext
      ? `[Contexto: ha uma mensagem no ${chatContext.app}` +
        `${chatContext.contact ? ` de ${chatContext.contact}` : ''} que parece esperar resposta: ` +
        `"${chatContext.lastMessage ?? '(nao consegui ler o conteudo)'}". Leve isso em conta se fizer ` +
        `sentido para o que ele pedir agora — e se ele pedir para responder ou avisar, use a ferramenta ` +
        `enviar_mensagem_whatsapp.]\n\n${text}`
      : text

    session!.send(textForModel, image ?? undefined, text)
  })
  ipcMain.handle(Channels.getSeeScreen, () => getSeeScreen())
  ipcMain.handle(Channels.setSeeScreen, (_e, value: boolean) => setSeeScreenPref(value))
  ipcMain.handle(Channels.cancel, () => session!.cancel())
  ipcMain.handle(Channels.resolvePermission, (_e, id: string, allow: boolean) => {
    session!.resolvePermission(id, allow)
  })
  ipcMain.handle(Channels.getHistory, () => session!.getHistory())
  ipcMain.handle(Channels.getUsage, () => refreshUsage())
  ipcMain.handle(Channels.getSpendGate, () => getSpendGate())
  ipcMain.handle(Channels.decideSpend, (_e, choice: SpendChoice) => {
    decide(choice)
  })
  ipcMain.handle(Channels.resetSession, async () => {
    await session!.reset()
    setHistory([])
  })

  return session
}

/**
 * Le o consumo do plano usando a sessao viva.
 *
 * Exportado porque a bandeja tambem quer o numero, e o `index.ts` faz uma
 * leitura na abertura do painel. Sem sessao ainda, devolve `null` em vez de
 * abrir uma so para medir.
 */
export function refreshUsage(opts?: { force?: boolean }): Promise<UsageSnapshot | null> {
  if (!session) return Promise.resolve(null)
  return readUsage(() => session!.queryForControl(), opts)
}

/** Persiste o historico da sessao atual (chamado ao sair). */
export function flushHistory(): void {
  if (session) setHistory(session.getHistory())
}

export function disposeAgent(): void {
  session?.dispose()
  session = null
}
