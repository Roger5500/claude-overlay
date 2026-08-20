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
import type { AgentEvent, CapturedImage, ChatMessage, PermissionRequest, ToolCall } from '../shared/ipc.js'
import { withSignature } from '../shared/signature.js'
import { normalizeContact } from '../shared/textMatch.js'
import { checkAction, needsConfirmation } from './guard.js'
import { canSpend, explainBlock, noteRateLimit } from './spendGate.js'
import { overlayTools } from './tools.js'
import { invalidateUsage } from './usage.js'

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

/** Nome da ferramenta de envio, usada em varios pontos deste arquivo. */
const WHATSAPP_TOOL = 'mcp__overlay__enviar_mensagem_whatsapp'

/**
 * Quanto tempo um card de permissao pode ficar sem resposta antes de ser
 * tratado como negado. Um card ignorado (painel fechado, usuario saiu da
 * maquina) nao pode pendurar o turno do agente para sempre.
 */
const PERMISSION_TIMEOUT_MS = 5 * 60_000

/**
 * Chave de aprovacao por contato, ou `null` se a ferramenta nao for a de
 * WhatsApp (as demais nunca sao lembradas — cada uma pergunta sempre).
 *
 * Usa o parametro `contato` cru que o proprio modelo passou, porque esta
 * decisao acontece ANTES de a ferramenta rodar: o nome confirmado por visao
 * (`chatLocator.ts`) so existe depois. Se o modelo escrever o mesmo contato
 * de dois jeitos diferentes ("Roger" e depois "Roger Botelho"),
 * `normalizeContact` ainda os separa — o pior caso e um card repetido,
 * que e inconveniente, nao inseguro.
 */
function whatsappContactKey(toolName: string, input: Record<string, unknown>): string | null {
  if (toolName !== WHATSAPP_TOOL) return null
  const contato = input['contato']
  if (typeof contato !== 'string') return null
  const key = normalizeContact(contato)
  return key.length > 0 ? key : null
}

/**
 * Monta o card de confirmacao para uma ferramenta que exige permissao
 * explicita (ver `guard.ts#needsConfirmation`). Um caso especifico hoje
 * (`enviar_mensagem_whatsapp`) ganha um resumo dedicado, legivel — o
 * fallback generico serve se um dia outra ferramenta entrar nesta lista.
 */
function buildPermissionRequest(toolName: string, input: Record<string, unknown>, id: string): PermissionRequest {
  if (toolName === WHATSAPP_TOOL) {
    const contato = typeof input['contato'] === 'string' ? input['contato'] : '(contato nao identificado)'
    const mensagem = typeof input['mensagem'] === 'string' ? input['mensagem'] : ''
    return {
      id,
      toolName,
      title: `Mandar mensagem no WhatsApp para ${contato}?`,
      // Com a assinatura ja incluida: o card tem que mostrar o texto EXATO
      // que sera digitado, nunca so uma parte dele (ver `withSignature` em
      // chatSender.ts, usado tambem no envio de verdade).
      summary: withSignature(mensagem),
      description: 'O Claude vai digitar e enviar isso na conversa do WhatsApp Web que estiver aberta na tela.'
    }
  }
  return {
    id,
    toolName,
    title: `Claude quer usar ${toolName}`,
    summary: summarizeTool(toolName, input)
  }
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

  /**
   * Contatos de WhatsApp ja autorizados nesta sessao (chave normalizada por
   * `normalizeContact`). Depois da primeira aprovacao, mensagens seguintes
   * para o mesmo contato nao mostram o card de novo — o atrito de aprovar
   * cada mensagem individual era o que tornava a conversa lenta.
   *
   * Some com `reset()` ("Nova conversa") e com o fim do processo. Negar
   * nunca escreve aqui: negacao e "ainda nao", nao bloqueio permanente.
   */
  private approvedContacts = new Set<string>()

  /** Fila serial dos cards de permissao — ver `confirmTool`. */
  private permissionQueue: Promise<unknown> = Promise.resolve()

  private history: ChatMessage[] = []

  constructor(
    private emit: EmitFn,
    private options: { cwd?: string; model?: string | null; rules?: () => string } = {}
  ) {}

  getHistory(): ChatMessage[] {
    return this.history
  }

  /**
   * A `Query` viva, para quem precisa dos control requests do SDK (hoje so o
   * medidor de consumo, em `usage.ts`).
   *
   * Abre a sessao se ainda nao houver uma: o control request de consumo nao
   * manda mensagem nenhuma ao modelo — nao gasta token — mas precisa de um
   * canal aberto com a CLI para responder.
   */
  queryForControl(): Query | null {
    this.ensureStarted()
    return this.active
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

    // O portao de gasto fecha ANTES de qualquer coisa entrar no historico ou
    // na fila: uma vez enviada, a requisicao ja foi cobrada de algum lugar, e
    // o ponto todo do portao e essa cobranca nao acontecer sem a sua decisao.
    if (!canSpend()) {
      this.emit({ type: 'error', messageId: null, kind: 'spend', message: explainBlock() })
      return
    }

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
        // O gate e um hook `PreToolUse`, e nao `canUseTool`, para a esmagadora
        // maioria das ferramentas, por duas razoes:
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
        //
        // O `canUseTool` abaixo NAO contradiz isso: ele so e alcancado quando
        // o proprio hook devolve `'ask'` em vez de `'allow'`/`'deny'`, o que
        // hoje so acontece para `guard.ts#needsConfirmation`. E o caminho de
        // permissao interativa que ficou dormente (ver o comentario em
        // `resolvePermission` abaixo), reativado so para esse punhado de
        // ferramentas — o resto da sessao continua 100% sem card.
        hooks: {
          PreToolUse: [
            {
              hooks: [
                async (input) => {
                  const { tool_name, tool_input } = input as PreToolUseHookInput

                  // Uma ferramenta em `guard.ts#needsConfirmation` (hoje so
                  // enviar_mensagem_whatsapp) nunca e decidida aqui: o hook
                  // devolve 'ask' e a SDK cai no `canUseTool` abaixo, que
                  // reativa o card de Permitir/Negar deixado dormente no
                  // painel. Tudo o mais continua allow/deny automatico, sem
                  // interromper o usuario.
                  if (needsConfirmation(tool_name)) {
                    return {
                      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' }
                    }
                  }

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
        },
        // So e chamado para o punhado de ferramentas em CONFIRM_TOOLS (ver o
        // hook acima) — as demais nunca chegam aqui, decididas direto pelo
        // hook.
        canUseTool: (toolName, input) => this.confirmTool(toolName, input)
      }
    })

    if (!this.pumping) void this.pump()
  }

  // -------------------------------------------------------------------------
  // Permissao
  // -------------------------------------------------------------------------

  /**
   * Decide se uma ferramenta confirmavel pode rodar — mostrando o card ao
   * usuario, ou pulando quando ja houve aprovacao para aquele contato nesta
   * sessao.
   *
   * **O que a memoria de aprovacao pula, e o que ela NAO pula:** ela pula
   * apenas a pergunta ao humano. As verificacoes por visao dentro de
   * `chatLocator.ts` (e um grupo? e o contato certo? abriu mesmo?) rodam em
   * TODA chamada, aprovada ou nao — a memoria nunca autoriza mandar mensagem
   * as cegas, so evita repetir a mesma pergunta.
   */
  private confirmTool(toolName: string, input: Record<string, unknown>): Promise<PermissionResult> {
    const contactKey = whatsappContactKey(toolName, input)
    if (contactKey && this.approvedContacts.has(contactKey)) {
      return Promise.resolve({ behavior: 'allow' })
    }

    // Cards sao serializados: o painel guarda um unico `PermissionRequest`
    // por vez (`useAgentStream.ts`), entao dois pedidos simultaneos — algo
    // que virou plausivel quando o modelo passou a poder mandar mensagem
    // para dois contatos no mesmo turno — fariam o segundo sobrescrever o
    // primeiro na tela, deixando a primeira Promise pendurada para sempre.
    const answer = this.permissionQueue.then(() => this.askUser(toolName, input, contactKey))
    this.permissionQueue = answer.then(
      () => undefined,
      () => undefined
    )
    return answer
  }

  /** Mostra o card e espera a resposta (ou o timeout). */
  private askUser(
    toolName: string,
    input: Record<string, unknown>,
    contactKey: string | null
  ): Promise<PermissionResult> {
    return new Promise<PermissionResult>((resolve) => {
      const id = randomUUID()

      // Um card ignorado nao pode pendurar o turno para sempre: sem isto, o
      // agente ficaria esperando uma resposta que talvez nunca venha (painel
      // fechado, usuario saiu), e a fila de cards atras dele tambem travaria.
      const timer = setTimeout(() => {
        const settle = this.pending.get(id)
        if (!settle) return
        settle({ behavior: 'deny', message: 'Sem resposta a tempo — considerei negado.' })
      }, PERMISSION_TIMEOUT_MS)

      this.pending.set(id, (result) => {
        clearTimeout(timer)
        this.pending.delete(id)
        // So aprovacao entra na memoria. Negar nao vira bloqueio permanente:
        // e "ainda nao autorizado", e pode ser perguntado de novo depois.
        if (result.behavior === 'allow' && contactKey) this.approvedContacts.add(contactKey)
        this.emit({ type: 'permission-resolved', id })
        resolve(result)
      })

      this.emit({ type: 'permission-request', request: buildPermissionRequest(toolName, input, id) })
    })
  }

  /**
   * O caminho de permissao interativa, reativado para o punhado de
   * ferramentas em `guard.ts#needsConfirmation` (hoje so
   * `enviar_mensagem_whatsapp`).
   *
   * Para todo o resto o hook `PreToolUse` decide sozinho, sem passar por
   * aqui — este metodo so e chamado quando o `canUseTool` da query() (ver
   * `ensureStarted`) populou `pending` esperando por um clique no card do
   * ChatPanel. Ficou desenhado assim de proposito desde a primeira versao,
   * como uma "faixa intermediaria" dormente ate a primeira ferramenta que
   * precisasse dela: o hook devolve `'ask'` em vez de `'allow'`/`'deny'`,
   * `canUseTool` preenche `pending`, e o resto (este metodo, o card, o canal
   * de IPC) ja estava pronto sem precisar escrever nada novo.
   */
  resolvePermission(id: string, allow: boolean): void {
    const settle = this.pending.get(id)
    if (!settle) return
    // O `permission-resolved` e emitido dentro do proprio `settle` (ver
    // `askUser`), e nao aqui: assim o card tambem some da tela quando quem
    // resolve e o timeout, nao so quando e o clique do usuario.
    settle(allow ? { behavior: 'allow' } : { behavior: 'deny', message: 'Negado pelo usuario.' })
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
    // Fora do `if (!id)` abaixo de proposito: o SDK avisa que o consumo mudou
    // tambem fora de um turno, e essa e a deixa mais confiavel para o medidor
    // se atualizar. O numero em si nao vem daqui — vem de `usage.ts`, para
    // nao misturar duas escalas (este evento usa fracao 0..1, a API de
    // consumo usa 0-100); aqui so marcamos o cache como velho.
    if (m.type === 'rate_limit_event') {
      // `rejected` chega no instante em que um pedido e barrado — bem antes de
      // o percentual da API de consumo refletir isso. E o gatilho mais rapido
      // que existe para fechar o portao.
      noteRateLimit(m.rate_limit_info)
      invalidateUsage()
      return
    }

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
    // `settle` (definido em `askUser`) ja limpa o timeout, remove de
    // `pending` e emite `permission-resolved` — por isso aqui nao se emite de
    // novo nem se limpa o mapa na mao. Itera sobre uma copia porque `settle`
    // muta `this.pending`.
    for (const settle of [...this.pending.values()]) {
      settle({ behavior: 'deny', message: 'Cancelado pelo usuario.' })
    }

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
    // "Nova conversa" tambem zera as autorizacoes de contato: elas valem por
    // sessao de conversa, nao para sempre.
    this.approvedContacts.clear()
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
