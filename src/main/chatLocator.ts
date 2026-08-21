import { shell } from 'electron'
import { namesLikelyMatch } from '../shared/textMatch.js'
import { askVisionOnce, parseJsonReply } from './haikuGlance.js'
import { locateOnScreen } from './screenLocate.js'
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
 * **Clique na busca: por visao, nao por coordenada fixa.** Ate esta versao,
 * o clique na lupa usava uma fracao de tela fixa (`SEARCH_ICON_X_RATIO`
 * antigo) — e uma falha real, ao vivo, mostrou por que isso nao presta:
 * numa janela de navegador com barra de favoritos visivel, a caixa de busca
 * do WhatsApp Web nao fica onde a fracao assumia, o clique caia em outro
 * lugar da tela, e a busca nunca era digitada. Agora `locateOnScreen`
 * (`screenLocate.ts`) pergunta ao modelo de visao onde esta a caixa de
 * busca a CADA chamada — se adapta ao layout de verdade em vez de assumir
 * um. `SEARCH_RESULT_X_RATIO`/`Y_RATIO` abaixo continuam fixos por enquanto:
 * nenhum teste ao vivo provou que eles tambem erram, so a lupa. Se o mesmo
 * sintoma aparecer neles, a mesma correcao se aplica.
 */

// --- Heuristicas de layout (fracao da janela ativa) -------------------------

/** Primeira linha de resultado da busca, logo abaixo da barra de pesquisa. */
const SEARCH_RESULT_FIRST_Y_RATIO = 0.145
/** Meio horizontal da linha: evita o avatar (esquerda) e o badge de nao-lido (direita). */
const SEARCH_RESULT_X_RATIO = 0.2

/**
 * Tempo para os resultados renderizarem depois de digitar o nome.
 *
 * 600ms medido originalmente; na pratica, com a lista de conversas grande
 * ou a maquina sob carga, o WhatsApp Web as vezes ainda esta renderizando
 * (spinner/lista parcial) quando a captura acontece — a leitura por visao
 * falha em interpretar aquilo como JSON, e o fluxo aborta sem tentar de novo.
 * `RETRY_SETTLE_EXTRA_MS` da mais folga numa segunda tentativa antes de
 * desistir de vez (ver o retry em torno de `askVisionOnce` mais abaixo).
 */
const SEARCH_DEBOUNCE_MS = 600
/** Espera extra da segunda tentativa, quando a primeira leitura falha. */
const RETRY_SETTLE_EXTRA_MS = 900
/** Tempo para a conversa abrir depois de clicar no resultado. */
const OPEN_CHAT_SETTLE_MS = 400
/** Confianca minima para confiar na localizacao por visao da caixa de busca. */
const SEARCH_BOX_CONFIDENCE = 0.6
/**
 * Descricao enviada ao modelo de visao para achar a caixa de busca.
 *
 * Falha real ao vivo: com a descricao generica ("caixa de busca do WhatsApp
 * Web, no topo"), o modelo confundiu a BARRA DE ENDERECO do navegador com a
 * busca do WhatsApp — digitou o nome do contato ali, e o Chromium tratou
 * como pesquisa no Google. A descricao precisa dizer explicitamente o que
 * NAO e, porque as duas coisas realmente se parecem (um campo de texto
 * horizontal perto do topo da janela).
 */
const SEARCH_BOX_TARGET =
  'a caixa de busca DENTRO do aplicativo WhatsApp Web — o campo com o texto ' +
  '"Pesquisar ou começar uma nova conversa" (ou so um icone de lupa), que fica ' +
  'ABAIXO do cabecalho "WhatsApp" e ACIMA da lista de conversas, na coluna da ' +
  'ESQUERDA da pagina. NAO e a barra de enderecos/URL do navegador (aquela fica ' +
  'FORA da pagina, e mostra um endereco tipo "web.whatsapp.com" com icones de ' +
  'aba ao redor) — se so achar a barra de enderecos, responda found:false.'
/** Tempo para o WhatsApp Web carregar depois de abrir um link direto por numero. */
const OPEN_BY_NUMBER_SETTLE_MS = 3000

/** Contato parece um numero de telefone (majoritariamente digitos) em vez de um nome. */
const PHONE_LIKE = /^\+?[\d\s()-]{8,}$/

function digitsOnly(raw: string): string {
  return raw.replace(/\D/g, '')
}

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

  // Numero de telefone em vez de nome: pula a busca inteira (que depende de
  // achar o contato pelo nome numa lista) e abre a conversa direto por link —
  // util quando a busca por nome nao achou ninguem e o usuario forneceu o
  // numero como alternativa.
  const trimmed = contato.trim()
  if (PHONE_LIKE.test(trimmed)) {
    return openByPhoneNumber(digitsOnly(trimmed))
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

  // Reusa `first` (mesma tela, nada mudou ainda) em vez de tirar outro
  // print so pra localizar a busca.
  const searchBox = await locateOnScreen(first, SEARCH_BOX_TARGET, SEARCH_BOX_CONFIDENCE)
  if (!searchBox.found) {
    return ok(
      'error',
      'Nao consegui localizar a caixa de busca do WhatsApp na tela — abortei antes de clicar em qualquer coisa.' +
        (searchBox.reason !== 'unreadable' && searchBox.description ? ` O que vi: ${searchBox.description}` : '')
    )
  }
  // Limite de sanidade barato, sem depender so do modelo: a lista de
  // conversas (e a busca dentro dela) SEMPRE fica na metade esquerda da
  // janela no WhatsApp Web. Um xRatio alem disso e sinal forte de que a
  // visao confundiu com outra coisa (ja aconteceu ao vivo: a barra de
  // enderecos do navegador, digitar la virou busca no Google em vez de
  // busca de contato) — aborta antes de clicar em vez de arriscar.
  if (searchBox.xRatio > 0.5) {
    return ok(
      'error',
      'A localizacao da busca voltou um ponto fora da coluna de conversas (provavel confusao com outro elemento ' +
        'da tela, como a barra de enderecos do navegador) — abortei por seguranca antes de clicar.'
    )
  }
  if (!(await clickOnChat(windowId, searchBox.xRatio, searchBox.yRatio, 'clicar na busca'))) {
    return ok('error', 'Nao consegui clicar na caixa de busca do WhatsApp (xdotool ausente ou janela sumiu?).')
  }
  // Limpa qualquer busca anterior antes de digitar a nova.
  await pressKey('ctrl+a', 'selecionar busca anterior')
  await pressKey('Delete', 'limpar busca anterior')
  if (!(await typeLine(contato))) {
    return ok('error', `Nao consegui digitar "${contato}" na busca.`)
  }
  await wait(SEARCH_DEBOUNCE_MS)

  // Uma tentativa, e — se a leitura falhar — mais uma com folga extra antes
  // de desistir: e o caso comum de pegar a lista de resultados ainda
  // renderizando (spinner, lista parcial), que confunde a leitura por visao
  // mas se resolve sozinho num instante a mais (ver `RETRY_SETTLE_EXTRA_MS`).
  let results: SearchResultsReply | null = null
  for (let attempt = 0; attempt < 2 && !results; attempt++) {
    if (attempt > 0) await wait(RETRY_SETTLE_EXTRA_MS)

    const afterSearch = await captureActiveWindow()
    if (!afterSearch) {
      await pressKey('Escape', 'fechar busca')
      return ok('error', 'Nao consegui capturar a tela depois da busca.')
    }

    results = parseJsonReply<SearchResultsReply>(
      await askVisionOnce(afterSearch, PROMPT_SEARCH_RESULTS, `Busquei por "${contato}". O que apareceu?`)
    )
  }
  if (!results) {
    await pressKey('Escape', 'fechar busca')
    return ok(
      'error',
      'Nao consegui interpretar os resultados da busca (tentei duas vezes) — abortei sem clicar em nada.'
    )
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

  // Mesmo padrao de retry da leitura dos resultados de busca: a conversa as
  // vezes ainda esta renderizando (nome/avatar/caixa de digitar aparecendo)
  // quando a primeira captura acontece.
  let confirm: OpenedContactReply | null = null
  for (let attempt = 0; attempt < 2 && !confirm; attempt++) {
    if (attempt > 0) await wait(RETRY_SETTLE_EXTRA_MS)

    const afterOpen = await captureActiveWindow()
    if (!afterOpen) {
      return ok('error', 'Cliquei no contato, mas nao consegui capturar a tela para confirmar que abriu o certo.')
    }

    confirm = parseJsonReply<OpenedContactReply>(
      await askVisionOnce(afterOpen, PROMPT_OPENED_CONTACT, `Eu queria abrir a conversa com "${contato}". Abriu o que?`)
    )
  }
  if (!confirm) {
    return ok(
      'error',
      'Abri algo, mas nao consegui confirmar com quem (tentei duas vezes) — nao vou digitar nada sem ter certeza.'
    )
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

/**
 * Abre a conversa de um numero direto, por link, pulando a busca por nome
 * inteira — caminho pensado para quando o usuario ja tentou pelo nome, a
 * busca nao achou ninguem, e ele forneceu o numero como alternativa.
 *
 * `web.whatsapp.com/send?phone=` e o link direto do proprio WhatsApp Web
 * pra abrir uma conversa por numero, sem passar pela caixa de busca — nao
 * tem geometria nenhuma pra acertar. `shell.openExternal` (o mesmo
 * mecanismo que `window.ts` usa pra links clicados no painel) delega ao
 * navegador padrao do sistema; na pratica, se esse navegador ja for o
 * mesmo Chromium com o WhatsApp Web logado, ele reusa a janela existente
 * numa aba nova, mantendo a sessao. Se for outro navegador (ou nenhum
 * logado), a confirmacao abaixo pega isso — nunca digita as cegas.
 */
async function openByPhoneNumber(digits: string): Promise<LocateResult> {
  if (digits.length < 8) {
    return ok('error', `"${digits}" nao parece um numero de telefone valido (poucos digitos).`)
  }

  try {
    await shell.openExternal(`https://web.whatsapp.com/send?phone=${digits}`)
  } catch (err) {
    return ok(
      'error',
      `Nao consegui abrir o link direto para o numero ${digits}: ${err instanceof Error ? err.message : String(err)}`
    )
  }
  await wait(OPEN_BY_NUMBER_SETTLE_MS)

  const afterOpen = await captureActiveWindow()
  if (!afterOpen) {
    return ok('error', 'Abri o link do numero, mas nao consegui capturar a tela para confirmar que carregou certo.')
  }

  const confirm = parseJsonReply<OpenedContactReply>(
    await askVisionOnce(
      afterOpen,
      PROMPT_OPENED_CONTACT,
      `Abri um link direto do WhatsApp Web para o numero ${digits}. Abriu o que?`
    )
  )
  if (!confirm) {
    return ok('error', 'Abri o link do numero, mas nao consegui confirmar o que apareceu — nao vou digitar as cegas.')
  }
  if (confirm.isGroup === true) {
    return ok('is-group', 'O link abriu uma conversa em grupo, e eu nao leio nem respondo grupos.')
  }
  if (confirm.chatOpen !== true || confirm.composeBoxVisible !== true) {
    return ok(
      'error',
      `Abri o link do numero ${digits}, mas a conversa nao carregou como esperado (numero invalido, sem WhatsApp, ` +
        'ou o link abriu noutro navegador sem a sessao logada) — abortei por seguranca.'
    )
  }

  const confirmedName = typeof confirm.contactName === 'string' ? confirm.contactName : null
  return ok('opened', `Abri a conversa do numero ${digits}${confirmedName ? ` (${confirmedName})` : ''}.`, {
    contact: confirmedName ?? digits
  })
}
