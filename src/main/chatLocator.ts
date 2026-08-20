import { namesLikelyMatch } from '../shared/textMatch.js'
import { askVisionOnce, parseJsonReply } from './haikuGlance.js'
import { canSpend } from './spendGate.js'
import { captureActiveWindow } from './vision.js'
import { currentWindowId } from './watcher.js'
import { withClickThrough } from './window.js'
import { activateAndClickAtRatio, pressKey, typeLine, wait } from './xdo.js'

/**
 * Encontrar e abrir a conversa de um contato no WhatsApp Web, com
 * verificacao por visao em cada passo.
 *
 * Este arquivo existe por causa de uma escolha de risco: permitir que o
 * assistente navegue sozinho ate um contato (em vez de exigir a conversa ja
 * aberta na mao) e mais rapido, mas abre a porta para o pior erro possivel
 * deste app — mandar uma mensagem para a pessoa errada. A resposta a isso e
 * **nunca clicar nem digitar as cegas**: cada acao e precedida ou seguida de
 * uma olhada real na tela, e qualquer divergencia entre o que se esperava e
 * o que se ve ABORTA o fluxo em vez de seguir "na duvida".
 *
 * Divisao de responsabilidade: aqui so se NAVEGA (achar, abrir, confirmar).
 * Digitar e enviar continua em `chatSender.ts`, que so e alcancado depois
 * que este modulo confirmou a identidade do contato. Grupos sao recusados
 * em dois pontos independentes (na leitura dos resultados de busca e de novo
 * depois de abrir), de proposito redundante.
 *
 * **Heuristicas nao validadas**: as fracoes de tela abaixo (onde fica a
 * lupa, onde fica a primeira linha de resultado) seguem o mesmo padrao do
 * `COMPOSE_X_RATIO`/`COMPOSE_Y_RATIO` de `chatSender.ts` e tem a mesma
 * ressalva — foram estimadas a partir do layout padrao do WhatsApp Web, nao
 * medidas contra uma sessao real. Calibre com um print antes de confiar
 * nelas (ver `OVERLAY_WHATSAPP_DRY_RUN=1` em `xdo.ts`, que loga cada clique
 * sem executar).
 */

// --- Heuristicas de layout (fracao da janela ativa) -------------------------

/**
 * Icone de lupa/busca: fica no topo da coluna esquerda (lista de conversas),
 * na mesma faixa horizontal do icone de "nova conversa" e do menu de tres
 * pontos.
 */
const SEARCH_ICON_X_RATIO = 0.07
const SEARCH_ICON_Y_RATIO = 0.065

/** Primeira linha de resultado da busca, logo abaixo da barra de pesquisa. */
const SEARCH_RESULT_FIRST_Y_RATIO = 0.145
/** Meio horizontal da linha: evita o avatar (esquerda) e o badge de nao-lido (direita). */
const SEARCH_RESULT_X_RATIO = 0.2

/** Tempo para os resultados renderizarem depois de digitar o nome. */
const SEARCH_DEBOUNCE_MS = 600
/** Tempo para a conversa abrir depois de clicar no resultado. */
const OPEN_CHAT_SETTLE_MS = 400

// --- Contrato --------------------------------------------------------------

export type LocateStatus =
  | 'already-open'
  | 'opened'
  | 'ambiguous'
  | 'not-found'
  | 'is-group'
  | 'logged-out'
  | 'no-whatsapp'
  | 'error'

export interface LocateResult {
  status: LocateStatus
  /** Nome confirmado por visao (nao o que foi pedido) — em `already-open`/`opened`/`is-group`. */
  contact?: string
  /** Candidatos parecidos, quando `ambiguous`. */
  matches?: string[]
  /** Frase pronta para o Claude repassar ao usuario. */
  detail: string
}

function ok(status: LocateStatus, detail: string, extra: Partial<LocateResult> = {}): LocateResult {
  return { status, detail, ...extra }
}

/**
 * Clica na janela do WhatsApp, e nao "na janela ativa".
 *
 * Duas protecoes juntas, ambas necessarias: o `windowId` faz a coordenada
 * ser calculada sobre a janela certa (com o painel em foco, a "ativa" seria
 * o overlay), e o `withClickThrough` impede que o painel — sempre por cima —
 * engula o clique. Sem as duas, o clique some sem erro nenhum: era assim que
 * o envio dizia ter funcionado sem nada chegar na conversa.
 */
function clickOnChat(windowId: string, xRatio: number, yRatio: number, describe: string): Promise<boolean> {
  return withClickThrough(() => activateAndClickAtRatio(windowId, xRatio, yRatio, describe))
}

// --- Prompts de verificacao ------------------------------------------------

const PROMPT_CURRENT_STATE = `Voce esta olhando a captura de uma janela. Responda SOMENTE com um JSON compacto, sem markdown e sem cercas de codigo:
{"isWhatsApp":<bool>,"screenState":"chat_open"|"qr_login"|"chat_list_no_selection"|"other","isGroup":<bool ou null>,"contactName":<string ou null>}

isWhatsApp: true se a tela e claramente o WhatsApp Web (lista de conversas a esquerda e area de mensagens a direita, ou a tela de login do WhatsApp Web).
screenState: "qr_login" se mostra o QR code para escanear; "chat_open" se uma conversa especifica esta aberta com mensagens visiveis; "chat_list_no_selection" se e o WhatsApp mas nenhuma conversa esta aberta; "other" caso contrario.
Se screenState for "chat_open": isGroup deve ser true quando for uma conversa em GRUPO (varios participantes, nome de grupo em vez de nome de pessoa, indicacao como "voce, Fulano e mais 3 pessoas", varias fotos de perfil sobrepostas), e contactName e o nome exibido no topo da conversa.
Se screenState nao for "chat_open", isGroup e contactName devem ser null.`

const PROMPT_SEARCH_RESULTS = `Voce esta olhando o WhatsApp Web logo apos uma busca na caixa de pesquisa. Responda SOMENTE com um JSON compacto, sem markdown e sem cercas de codigo:
{"hasResults":<bool>,"results":[{"position":<1 para o do topo, 2 para o segundo, ...>,"name":"<nome exibido>","type":"individual"|"group"|"unknown"}]}

Liste apenas os resultados de conversa/contato realmente visiveis, de cima para baixo (normalmente ate 5-8).
"type" e "group" quando o icone mostra varios participantes, o nome parece nome de grupo, ou ha indicacao de multiplos membros; "individual" quando e claramente uma pessoa; "unknown" se nao der para ter certeza.
Se nao houver nenhum resultado (ou aparecer "nenhuma conversa encontrada"), devolva hasResults:false e results:[].`

const PROMPT_OPENED_CONTACT = `Voce esta olhando o WhatsApp Web logo depois de clicar num resultado de busca para abrir uma conversa. Responda SOMENTE com um JSON compacto, sem markdown e sem cercas de codigo:
{"chatOpen":<bool>,"isGroup":<bool>,"contactName":<string ou null>,"composeBoxVisible":<bool>}

chatOpen: true se uma conversa esta de fato aberta (mensagens visiveis, nao e mais so a lista ou os resultados de busca).
isGroup: true se for uma conversa em grupo (varios participantes, nome de grupo, "voce e mais N pessoas", varias fotos sobrepostas).
contactName: o nome exibido no topo da conversa, o mais fiel possivel ao texto na tela.
composeBoxVisible: true se da para ver a caixa de digitar mensagem na parte de baixo.`

interface CurrentStateReply {
  isWhatsApp?: unknown
  screenState?: unknown
  isGroup?: unknown
  contactName?: unknown
}

interface SearchResultsReply {
  hasResults?: unknown
  results?: unknown
}

interface SearchResultRow {
  position: number
  name: string
  type: 'individual' | 'group' | 'unknown'
}

interface OpenedContactReply {
  chatOpen?: unknown
  isGroup?: unknown
  contactName?: unknown
  composeBoxVisible?: unknown
}

function parseSearchRows(raw: unknown): SearchResultRow[] {
  if (!Array.isArray(raw)) return []
  const rows: SearchResultRow[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    if (typeof r['name'] !== 'string') continue
    const type = r['type']
    rows.push({
      position: typeof r['position'] === 'number' ? r['position'] : rows.length + 1,
      name: r['name'],
      type: type === 'individual' || type === 'group' ? type : 'unknown'
    })
  }
  return rows
}

// --- O fluxo ---------------------------------------------------------------

/**
 * Garante que a conversa com `contato` esteja aberta na tela, navegando se
 * preciso. NAO digita nem envia nada — quem faz isso e `chatSender.ts`,
 * depois de receber `already-open` ou `opened` daqui.
 */
export async function locateAndOpenContact(contato: string): Promise<LocateResult> {
  if (!canSpend()) {
    return ok(
      'error',
      'Sem cota disponivel agora para conferir a tela com seguranca — e eu nao navego ate um contato sem confirmar visualmente que e o certo.'
    )
  }

  // --- 1. Que tela e essa? -------------------------------------------------
  const first = await captureActiveWindow()
  if (!first) {
    return ok('error', 'Nao consegui capturar a janela ativa para conferir se o WhatsApp Web esta aberto.')
  }

  const state = parseJsonReply<CurrentStateReply>(
    await askVisionOnce(first, PROMPT_CURRENT_STATE, `Janela ativa: "${first.windowTitle}". Que tela e essa?`)
  )
  if (!state) {
    return ok('error', 'Nao consegui interpretar o que esta na tela agora — abortei antes de clicar em qualquer coisa.')
  }

  if (state.isWhatsApp !== true) {
    return ok(
      'no-whatsapp',
      `A janela ativa ("${first.windowTitle}") nao parece ser o WhatsApp Web. Abra o WhatsApp Web e tente de novo.`
    )
  }
  if (state.screenState === 'qr_login') {
    return ok('logged-out', 'O WhatsApp Web esta na tela de QR code (deslogado). Escaneie o codigo e tente de novo.')
  }

  const openName = typeof state.contactName === 'string' ? state.contactName : null
  if (state.screenState === 'chat_open' && openName && namesLikelyMatch(openName, contato)) {
    if (state.isGroup === true) {
      return ok('is-group', `"${openName}" e um grupo, e eu nao leio nem respondo grupos.`, { contact: openName })
    }
    return ok('already-open', `A conversa com ${openName} ja esta aberta.`, { contact: openName })
  }

  // --- 2. Busca ------------------------------------------------------------
  const windowId = currentWindowId()
  if (!windowId) {
    return ok('error', 'Nao consegui identificar a janela do WhatsApp para agir nela — abortei sem clicar.')
  }

  if (!(await clickOnChat(windowId, SEARCH_ICON_X_RATIO, SEARCH_ICON_Y_RATIO, 'clicar na busca'))) {
    return ok('error', 'Nao consegui clicar na caixa de busca do WhatsApp (xdotool ausente ou janela sumiu?).')
  }
  // Limpa qualquer busca anterior antes de digitar a nova.
  await pressKey('ctrl+a', 'selecionar busca anterior')
  await pressKey('Delete', 'limpar busca anterior')
  if (!(await typeLine(contato))) {
    return ok('error', `Nao consegui digitar "${contato}" na busca.`)
  }
  await wait(SEARCH_DEBOUNCE_MS)

  const afterSearch = await captureActiveWindow()
  if (!afterSearch) {
    await pressKey('Escape', 'fechar busca')
    return ok('error', 'Nao consegui capturar a tela depois da busca.')
  }

  const results = parseJsonReply<SearchResultsReply>(
    await askVisionOnce(afterSearch, PROMPT_SEARCH_RESULTS, `Busquei por "${contato}". O que apareceu?`)
  )
  if (!results) {
    await pressKey('Escape', 'fechar busca')
    return ok('error', 'Nao consegui interpretar os resultados da busca — abortei sem clicar em nada.')
  }

  const rows = parseSearchRows(results.results)
  if (results.hasResults !== true || rows.length === 0) {
    await pressKey('Escape', 'fechar busca')
    return ok('not-found', `A busca por "${contato}" nao retornou nenhuma conversa.`)
  }

  const candidates = rows.filter((r) => namesLikelyMatch(r.name, contato))
  const individuals = candidates.filter((r) => r.type === 'individual')

  if (individuals.length === 0) {
    await pressKey('Escape', 'fechar busca')
    if (candidates.some((r) => r.type === 'group')) {
      return ok('is-group', `"${contato}" parece ser um grupo, e eu nao leio nem respondo grupos.`)
    }
    return ok(
      'not-found',
      `Nao achei nenhum contato individual chamado "${contato}". Resultados que apareceram: ${rows
        .map((r) => r.name)
        .join(', ')}.`
    )
  }

  if (individuals.length > 1) {
    await pressKey('Escape', 'fechar busca')
    return ok(
      'ambiguous',
      `Achei mais de um contato parecido com "${contato}": ${individuals.map((r) => r.name).join(', ')}. ` +
        'Me diga o nome exato de qual deles voce quer.',
      { matches: individuals.map((r) => r.name) }
    )
  }

  const best = individuals[0]!
  if (best.position !== 1) {
    // Deliberado: so a primeira linha tem coordenada estimada com confianca
    // suficiente. Clicar em posicoes mais abaixo somaria o erro da altura de
    // linha (outra heuristica nao validada) ao erro da posicao inicial — e o
    // custo de errar aqui e abrir a conversa de outra pessoa.
    await pressKey('Escape', 'fechar busca')
    return ok(
      'ambiguous',
      `Achei "${best.name}", mas ele nao e o primeiro resultado da busca — so abro automaticamente o primeiro, ` +
        'por seguranca. Abra a conversa dele e me peca de novo, ou me diga o nome exato.',
      { matches: [best.name] }
    )
  }

  // --- 3. Abre e confirma --------------------------------------------------
  if (!(await clickOnChat(windowId, SEARCH_RESULT_X_RATIO, SEARCH_RESULT_FIRST_Y_RATIO, 'abrir primeiro resultado'))) {
    return ok('error', 'Nao consegui clicar no resultado da busca.')
  }
  await wait(OPEN_CHAT_SETTLE_MS)

  const afterOpen = await captureActiveWindow()
  if (!afterOpen) {
    return ok('error', 'Cliquei no contato, mas nao consegui capturar a tela para confirmar que abriu o certo.')
  }

  const confirm = parseJsonReply<OpenedContactReply>(
    await askVisionOnce(afterOpen, PROMPT_OPENED_CONTACT, `Eu queria abrir a conversa com "${contato}". Abriu o que?`)
  )
  if (!confirm) {
    return ok('error', 'Abri algo, mas nao consegui confirmar com quem — nao vou digitar nada sem ter certeza.')
  }

  if (confirm.isGroup === true) {
    const name = typeof confirm.contactName === 'string' ? confirm.contactName : contato
    return ok('is-group', `"${name}" e um grupo, e eu nao leio nem respondo grupos.`, { contact: name })
  }
  if (confirm.chatOpen !== true || confirm.composeBoxVisible !== true) {
    return ok(
      'error',
      'Cliquei no contato mas a conversa nao abriu como esperado (nao vi a caixa de digitar) — abortei por seguranca.'
    )
  }

  const confirmedName = typeof confirm.contactName === 'string' ? confirm.contactName : null
  if (!confirmedName || !namesLikelyMatch(confirmedName, contato)) {
    return ok(
      'error',
      `Abri "${confirmedName ?? 'uma conversa'}", que nao parece ser "${contato}" — abortei sem digitar nada.`
    )
  }

  return ok('opened', `Abri a conversa com ${confirmedName}.`, { contact: confirmedName })
}
