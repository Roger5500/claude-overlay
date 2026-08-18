/**
 * Contrato IPC compartilhado entre main, preload e renderer.
 * Manter este arquivo como unica fonte de verdade dos nomes de canal.
 */

import type { MascotMood } from './mascot.js'

export const ORB_SIZE = 56
export const PANEL_WIDTH = 420
export const PANEL_HEIGHT = 560
export const PANEL_GAP = 12


// ---------------------------------------------------------------------------
// Canais
// ---------------------------------------------------------------------------

export const Channels = {
  // renderer -> main (invoke)
  sendMessage: 'agent:send',
  cancel: 'agent:cancel',
  resetSession: 'agent:reset',
  getHistory: 'agent:history',
  resolvePermission: 'agent:resolve-permission',
  getSeeScreen: 'agent:get-see-screen',
  setSeeScreen: 'agent:set-see-screen',
  setPanelOpen: 'window:set-panel-open',
  dragStart: 'window:drag-start',
  dragMove: 'window:drag-move',
  dragEnd: 'window:drag-end',
  quit: 'app:quit',

  dismissSpeech: 'creature:dismiss-speech',
  answerSpeech: 'creature:answer-speech',

  // main -> renderer (send)
  agentEvent: 'agent:event',
  panelOpenChanged: 'window:panel-open-changed',
  creatureChanged: 'creature:changed'
} as const

// ---------------------------------------------------------------------------
// A criatura: movimento e fala
// ---------------------------------------------------------------------------

/** Largura do balao de fala, em px. */
export const SPEECH_WIDTH = 232
/** Altura de um comentario simples. */
export const SPEECH_HEIGHT = 74
/** Altura quando ha pergunta: cabem os botoes e o campo de resposta. */
export const SPEECH_HEIGHT_ASK = 150
export const SPEECH_GAP = 6

/**
 * Em que canto da janela o mascote fica — a caixa (painel ou balao) cresce
 * para o lado oposto.
 *
 * Escolhido pelo espaco livre na tela: sem isso a caixa cresceria sempre para
 * cima e para a esquerda, e perto de uma borda o clamp na area util empurraria
 * a janela inteira, arrastando o mascote junto para outro lugar.
 */
export type Corner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'

export interface PanelState {
  open: boolean
  corner: Corner
}

/**
 * Uma fala do mascote.
 *
 * Quando tem `question`, o balao vira um turno de conversa: ele espera a sua
 * resposta em vez de sumir sozinho, e o que voce responder volta para o agente
 * junto do contexto que ele ja tinha (ver `Channels.answerSpeech`).
 */
export interface Utterance {
  text: string
  /** Preenchido quando ele espera resposta. */
  question: string | null
  /** Ate tres respostas curtas sugeridas, viram botoes. */
  choices: string[] | null
  /** Liga a resposta ao contexto que gerou a pergunta. */
  contextId: string
}

export type Activity =
  /** Parado porque o painel esta aberto, o agente esta ocupado ou o usuario pausou. */
  | 'parked'
  | 'walking'
  | 'pausing'
  | 'sleeping'
  | 'speaking'

/**
 * Cacoetes de corpo: flourish curto (~1,5s) sorteado com chance baixa ao
 * entrar em pausa, so por personalidade — nao significa nada para o agente.
 */
export type Quirk = 'stretch' | 'yawn' | 'scratch' | 'sniff'

export interface CreatureState {
  activity: Activity
  /** Para onde ele olha; espelha o desenho na horizontal. */
  facing: 'left' | 'right'
  /** Fala em curso, quando `activity === 'speaking'`. */
  speech: Utterance | null
  /** Em que canto da janela o mascote esta enquanto fala. */
  speechCorner: Corner
  /** Ausencia real do usuario (mouse/teclado parados na maquina toda). */
  away: boolean
  /** Expressao de personalidade sorteada durante uma pausa, sem nada do agente rolando. */
  expression: MascotMood | null
  quirk: Quirk | null
}

// ---------------------------------------------------------------------------
// Modelo de conversa
// ---------------------------------------------------------------------------

export type ToolCallStatus = 'running' | 'done' | 'error'

export interface ToolCall {
  id: string
  name: string
  /** Resumo curto do input, ex: `ls -la` ou o caminho do arquivo. */
  summary: string
  status: ToolCallStatus
  /** Preenchido quando o tool_result chega. */
  result?: string
}

/**
 * Pedido de aprovacao antes de o agente executar uma ferramenta.
 * O painel mostra isso com botoes Permitir/Negar; nada roda sem resposta.
 */
export interface PermissionRequest {
  id: string
  toolName: string
  /** Frase pronta, ex: "Claude quer usar Bash". */
  title: string
  /** Resumo do que sera executado, ex: o comando em si. */
  summary: string
  description?: string
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  /** Ferramentas invocadas dentro deste turno do assistente. */
  tools: ToolCall[]
  /** Turno ainda em andamento. */
  streaming?: boolean
  error?: string
  /**
   * A mensagem levou uma captura da janela ativa.
   *
   * Guarda so este booleano, nunca a imagem: `ChatMessage` e persistido pelo
   * electron-store, entao qualquer base64 aqui viraria tela gravada em disco.
   */
  sawScreen?: boolean
}

/**
 * Captura da janela ativa, so em transito.
 *
 * Vai da captura direto para a chamada do agente e e descartada. Nunca entra
 * no historico nem toca o disco.
 */
export interface CapturedImage {
  base64: string
  mediaType: 'image/jpeg'
  /** Titulo da janela capturada, para a UI poder dizer o que ele viu. */
  windowTitle: string
}

// ---------------------------------------------------------------------------
// Eventos de streaming (main -> renderer)
// ---------------------------------------------------------------------------

export type AgentEvent =
  /**
   * Uma mensagem sua entrou na conversa.
   *
   * Vem do main, e nao do otimismo do renderer, porque nem toda mensagem
   * nasce no painel: responder o balao tambem inicia um turno, e sem este
   * evento a sua resposta nunca apareceria na conversa.
   */
  | { type: 'user-message'; messageId: string; text: string; sawScreen: boolean }
  /** Novo turno do assistente comecou. */
  | { type: 'turn-start'; messageId: string }
  /**
   * Uma captura da janela ativa foi anexada a mensagem que esta indo.
   * `windowTitle` e `null` quando nao houve captura (nenhuma janela casou).
   */
  | { type: 'screen-captured'; windowTitle: string | null }
  /** Delta incremental de texto. */
  | { type: 'text-delta'; messageId: string; delta: string }
  /** Agente iniciou uma ferramenta (mostrar antes do resultado). */
  | { type: 'tool-start'; messageId: string; tool: ToolCall }
  /** Ferramenta terminou. */
  | { type: 'tool-end'; messageId: string; toolId: string; status: ToolCallStatus; result?: string }
  /** Turno terminou normalmente. */
  | { type: 'turn-end'; messageId: string }
  /** Agente pede autorizacao para usar uma ferramenta. */
  | { type: 'permission-request'; request: PermissionRequest }
  /** Pedido de permissao deixou de estar pendente (respondido/cancelado). */
  | { type: 'permission-resolved'; id: string }
  /** Falha do turno. `kind` distingue erro de credencial dos demais. */
  | { type: 'error'; messageId: string | null; kind: 'auth' | 'generic'; message: string }
  /** Turno cancelado pelo usuario. */
  | { type: 'cancelled'; messageId: string }

// ---------------------------------------------------------------------------
// API exposta pelo preload
// ---------------------------------------------------------------------------

export interface OverlayApi {
  sendMessage(text: string): Promise<void>
  cancel(): Promise<void>
  resetSession(): Promise<void>
  getHistory(): Promise<ChatMessage[]>
  /** Responde a um pedido de permissao pendente. */
  resolvePermission(id: string, allow: boolean): Promise<void>
  /** Se as mensagens devem levar uma captura da janela ativa. */
  getSeeScreen(): Promise<boolean>
  setSeeScreen(value: boolean): Promise<void>
  setPanelOpen(open: boolean): Promise<void>
  /** Marca o inicio de um arraste; o main memoriza a origem da janela. */
  dragStart(): Promise<void>
  /** Desloca a janela pelo delta acumulado desde o `dragStart`. */
  dragMove(dx: number, dy: number): Promise<void>
  /** Encerra o arraste e devolve o controle ao motor de movimento. */
  dragEnd(): Promise<void>
  quit(): Promise<void>
  /** Fecha o balao de fala antes da hora. */
  dismissSpeech(): Promise<void>
  /** Responde a pergunta do balao; o agente recebe junto o contexto que a gerou. */
  answerSpeech(contextId: string, answer: string): Promise<void>
  onAgentEvent(cb: (event: AgentEvent) => void): () => void
  onPanelOpenChanged(cb: (state: PanelState) => void): () => void
  onCreatureChanged(cb: (state: CreatureState) => void): () => void
}
