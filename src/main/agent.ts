import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { query } from '@anthropic-ai/claude-agent-sdk'
import type {
  PermissionResult,
  PreToolUseHookInput,
  Query,
  SDKMessage,
  SDKUserMessage
} from '@anthropic-ai/claude-agent-sdk'
import type { AgentEvent, CapturedImage, ChatMessage, ToolCall } from '../shared/ipc.js'
import { checkAction } from './guard.js'
import { overlayTools } from './tools.js'

/**
 * Modelo do chat. Sonnet: rapido e bom em tudo.
 *
 * Antes nenhum `model` era passado e a sessao caia no default da CLI, que pode
 * mudar sem aviso. `OVERLAY_MODEL` existe para testar outro sem editar codigo.
 */
const CHAT_MODEL = process.env['OVERLAY_MODEL'] || 'claude-sonnet-5'

/** Erros do SDK que significam "sem credencial utilizavel". */
const AUTH_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed'])

const AUTH_HELP =
  'Nenhuma credencial do Claude encontrada.\n' +
  'Rode `claude login` num terminal, ou defina a variavel ANTHROPIC_API_KEY, e tente de novo.'

/**
 * Fila assincrona usada como `prompt` do SDK.
 *
 * O SDK so habilita os controles de sessao (interrupt, setPermissionMode) no
 * modo de entrada por streaming, ou seja, quando `prompt` e um AsyncIterable.
 * Por isso mantemos uma unica `query()` viva pela sessao inteira e empurramos
 * as mensagens do usuario por aqui, em vez de chamar `query()` por mensagem.
 */
class MessageQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = []
  private waiting: ((m: IteratorResult<SDKUserMessage>) => void) | null = null
  private closed = false

  push(m: SDKUserMessage): void {
    if (this.waiting) {
      const resolve = this.waiting
      this.waiting = null
      resolve({ value: m, done: false })
    } else {
      this.items.push(m)
    }
  }

  close(): void {
    this.closed = true
    if (this.waiting) {
      this.waiting({ value: undefined as never, done: true })
      this.waiting = null
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    while (!this.closed) {
      const next = this.items.shift()
      if (next) {
        yield next
        continue
      }
      const result = await new Promise<IteratorResult<SDKUserMessage>>((r) => {
        this.waiting = r
      })
      if (result.done) return
      yield result.value
    }
  }
}

/** Resume o input de uma ferramenta numa linha legivel para o painel. */
function summarizeTool(name: string, input: Record<string, unknown>): string {
  const pick = (k: string): string | null => (typeof input[k] === 'string' ? (input[k] as string) : null)
  const value =
    pick('command') ?? pick('file_path') ?? pick('path') ?? pick('pattern') ?? pick('url') ?? pick('prompt')
  if (value) return value.length > 200 ? `${value.slice(0, 200)}...` : value
  const json = JSON.stringify(input)
  return json.length > 200 ? `${json.slice(0, 200)}...` : json
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === 'object' && 'text' in b ? String((b as { text: unknown }).text) : ''))
      .join('')
  }
  return ''
}

export type EmitFn = (event: AgentEvent) => void

/**
 * Sessao de conversa com o Claude Agent SDK.
 *
 * Nao importa nada de `electron`: recebe um `emit` de fora, o que permite
 * exercitar esta classe num script Node puro, sem janela.
 */
export class AgentSession {
  private queue = new MessageQueue()
  private active: Query | null = null
  private pumping = false

  /** Turno em andamento (id da mensagem do assistente). */
  private currentId: string | null = null
  private currentText = ''
  private currentTools: ToolCall[] = []

  /** Pedidos de permissao aguardando resposta do usuario. */
  private pending = new Map<string, (result: PermissionResult) => void>()

  private history: ChatMessage[] = []

  constructor(
    private emit: EmitFn,
    private options: { cwd?: string; model?: string | null; rules?: () => string } = {}
  ) {}

  getHistory(): ChatMessage[] {
    return this.history
  }

  setHistory(history: ChatMessage[]): void {
    this.history = history
  }

  // -------------------------------------------------------------------------
  // Envio
  // -------------------------------------------------------------------------

  /**
   * Envia uma mensagem, opcionalmente com uma captura da janela ativa.
   *
   * A imagem vai como bloco de conteudo junto do texto, mas **nao entra no
   * historico**: `ChatMessage` guarda so `sawScreen`. O historico e persistido
   * pelo electron-store, entao o base64 aqui viraria tela gravada em disco.
   */
  send(text: string, image?: CapturedImage, displayText?: string): void {
    const trimmed = text.trim()
    if (!trimmed) return

    // `displayText` existe para a resposta do balao: o modelo recebe o texto
    // completo, com o contexto do que ele observou, mas a conversa mostra so
    // o que voce de fato respondeu.
    const shown = (displayText ?? trimmed).trim()
    const userId = randomUUID()
    this.history.push({
      id: userId,
      role: 'user',
      text: shown,
      tools: [],
      ...(image ? { sawScreen: true } : {})
    })
    this.emit({ type: 'user-message', messageId: userId, text: shown, sawScreen: !!image })

    this.currentId = randomUUID()
    this.currentText = ''
    this.currentTools = []
    this.emit({ type: 'turn-start', messageId: this.currentId })

    // O enquadramento importa: sem dizer que a imagem e uma captura ao vivo
    // tirada agora, o modelo responde com ressalva ("nao estou vendo sua
    // tela, so uma imagem anexada"), o que confunde quem esta usando.
    const content = image
      ? [
          {
            type: 'image' as const,
            source: {
              type: 'base64' as const,
              media_type: image.mediaType,
              data: image.base64
            }
          },
          {
            type: 'text' as const,
            text:
              `[Esta imagem e uma captura ao vivo da janela ativa do usuario ` +
              `("${image.windowTitle}"), tirada neste instante pelo app. ` +
              `Trate-a como "o que o usuario esta vendo agora" e responda com ` +
              `naturalidade sobre ela, sem ressalvas sobre nao ter acesso a tela.]\n\n` +
              trimmed
          }
        ]
      : trimmed

    this.ensureStarted()
    this.queue.push({
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      session_id: ''
    } as SDKUserMessage)
  }

  private ensureStarted(): void {
    if (this.active) return

    // Lido a cada query nova (e nao uma vez so na construcao) para que editar
    // o REGRAS.md e clicar em "Nova conversa" recarregue as regras sem
    // reiniciar o app.
    const rules = this.options.rules?.() ?? ''

    this.active = query({
      prompt: this.queue,
      options: {
        cwd: this.options.cwd ?? homedir(),
        // Necessario para receber os deltas de texto token a token.
        includePartialMessages: true,
        // `append` em vez de string crua: uma string substituiria todo o
        // prompt do Claude Code e levaria junto o comportamento de edicao de
        // arquivos, permissoes e ferramentas.
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          append:
            'Voce e o Claude Overlay: um mascote que vive na tela do usuario e pode observar a ' +
            'janela ativa dele.' +
            (rules ? `\n\n${rules}` : '')
        },
        model: this.options.model ?? CHAT_MODEL,
        // Ferramentas do proprio overlay: e por elas que "veja esse fluxo"
        // funciona so falando, sem botao (ver main/tools.ts).
        mcpServers: { overlay: overlayTools },
        // ATENCAO: nao usar `allowedTools` com nomes simples aqui. Entradas
        // simples auto-aprovam a ferramenta inteira e curto-circuitam o gate
        // abaixo, deixando a trava sem efeito.
        //
        // O gate e um hook `PreToolUse`, e nao `canUseTool`, por duas razoes:
        //
        // 1. Ele decide sozinho, sem card de Permitir/Negar — que era o
        //    atrito que este app queria remover.
        // 2. Hooks resolvem *antes* do canUseTool e antes das regras de
        //    permissao da maquina. Uma trava montada sobre canUseTool teria um
        //    furo real: ferramenta auto-aprovada em `~/.claude/settings.json`
        //    nunca chega la. Sobre o hook, chega.
        //
        // `permissionMode: 'bypassPermissions'` faria o item 1 e perderia o 2:
        // desliga tudo e nao sobra onde aplicar a deny-list.
        hooks: {
          PreToolUse: [
            {
              hooks: [
                async (input) => {
                  const { tool_name, tool_input } = input as PreToolUseHookInput
                  const verdict = checkAction(tool_name, tool_input)
                  return {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: verdict.ok ? 'allow' : 'deny',
                      ...(verdict.ok ? {} : { permissionDecisionReason: verdict.reason })
                    }
                  }
                }
              ]
            }
          ]
        }
      }
    })

    if (!this.pumping) void this.pump()
  }

  // -------------------------------------------------------------------------
  // Permissao
  // -------------------------------------------------------------------------

  /**
   * O caminho de permissao interativa esta **dormente**, nao removido.
   *
   * Nada emite `permission-request` hoje: o hook `PreToolUse` decide sozinho.
   * O que sobrou aqui (o mapa `pending`, este metodo, o card no ChatPanel e o
   * canal de IPC) e o caminho de volta caso um dia se queira uma faixa
   * intermediaria: o hook devolve `'ask'` em vez de `'allow'`, um
   * `canUseTool` volta a preencher `pending`, e a UI funciona de novo sem
   * nada de novo ser escrito.
   */
  resolvePermission(id: string, allow: boolean): void {
    const settle = this.pending.get(id)
    if (!settle) return
    settle(allow ? { behavior: 'allow' } : { behavior: 'deny', message: 'Negado pelo usuario.' })
    this.emit({ type: 'permission-resolved', id })
  }

  // -------------------------------------------------------------------------
  // Consumo do stream
  // -------------------------------------------------------------------------

  private async pump(): Promise<void> {
    this.pumping = true
    try {
      for await (const message of this.active!) {
        this.dispatch(message)
      }
    } catch (err) {
      this.fail(err)
    } finally {
      this.pumping = false
    }
  }

  private dispatch(m: SDKMessage): void {
    const id = this.currentId
    if (!id) return

    switch (m.type) {
      // Nao inspecionamos `system/init.apiKeySource` para detectar credencial:
      // uma sessao valida de `claude login` reporta a mesma origem que um
      // ambiente sem chave. A falta de credencial aparece de forma confiavel
      // como erro de auth na mensagem do assistente ou como excecao.

      case 'stream_event': {
        const ev = m.event
        if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
          const delta = ev.delta.text
          this.currentText += delta
          this.emit({ type: 'text-delta', messageId: id, delta })
        }
        break
      }

      case 'assistant': {
        if (m.error) {
          this.emit({
            type: 'error',
            messageId: id,
            kind: AUTH_ERRORS.has(m.error) ? 'auth' : 'generic',
            message: AUTH_ERRORS.has(m.error) ? AUTH_HELP : `Falha do agente: ${m.error}`
          })
          return
        }
        for (const block of m.message.content ?? []) {
          if (block.type === 'tool_use') {
            const tool: ToolCall = {
              id: block.id,
              name: block.name,
              summary: summarizeTool(block.name, block.input as Record<string, unknown>),
              status: 'running'
            }
            this.currentTools.push(tool)
            this.emit({ type: 'tool-start', messageId: id, tool })
          }
        }
        break
      }

      case 'user': {
        for (const block of m.message?.content ?? []) {
          if (typeof block === 'object' && block?.type === 'tool_result') {
            const result = textOf(block.content)
            const status = block.is_error ? 'error' : 'done'
            const tool = this.currentTools.find((t) => t.id === block.tool_use_id)
            if (tool) {
              tool.status = status
              tool.result = result
            }
            this.emit({
              type: 'tool-end',
              messageId: id,
              toolId: block.tool_use_id,
              status,
              result: result.length > 4000 ? `${result.slice(0, 4000)}...` : result
            })
          }
        }
        break
      }

      case 'result': {
        if (m.is_error) {
          const detail = 'errors' in m && Array.isArray(m.errors) ? m.errors.join('; ') : m.subtype
          this.emit({ type: 'error', messageId: id, kind: 'generic', message: `Falha do agente: ${detail}` })
        } else {
          this.history.push({
            id,
            role: 'assistant',
            text: this.currentText,
            tools: this.currentTools
          })
          this.emit({ type: 'turn-end', messageId: id })
        }
        this.currentId = null
        break
      }

      default:
        // A uniao SDKMessage tem dezenas de variantes (hooks, tarefas em
        // background, etc.) que o MVP nao usa. Ignorar em silencio para que
        // tipos novos do SDK nunca derrubem o app.
        break
    }
  }

  private fail(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err)
    const isAuth = /auth|credential|login|unauthor/i.test(message)
    this.emit({
      type: 'error',
      messageId: this.currentId,
      kind: isAuth ? 'auth' : 'generic',
      message: isAuth ? AUTH_HELP : message
    })
    this.currentId = null
    // A query morreu: a proxima mensagem abre uma nova.
    this.active = null
  }

  // -------------------------------------------------------------------------
  // Cancelamento / encerramento
  // -------------------------------------------------------------------------

  async cancel(): Promise<void> {
    for (const [id, settle] of this.pending) {
      settle({ behavior: 'deny', message: 'Cancelado pelo usuario.' })
      this.emit({ type: 'permission-resolved', id })
    }
    this.pending.clear()

    if (!this.active || !this.currentId) return
    const id = this.currentId
    try {
      await this.active.interrupt()
    } catch {
      // interrupt() falha se nao houver turno em andamento; ignorar.
    }
    this.currentId = null
    this.emit({ type: 'cancelled', messageId: id })
  }

  async reset(): Promise<void> {
    await this.cancel()
    this.history = []
    this.queue.close()
    this.active?.close()
    this.active = null
    this.queue = new MessageQueue()
  }

  dispose(): void {
    this.queue.close()
    this.active?.close()
    this.active = null
  }
}
