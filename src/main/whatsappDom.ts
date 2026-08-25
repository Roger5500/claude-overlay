import { withWhatsAppPage, type CdpSession } from './cdp.js'
import { namesLikelyMatch } from '../shared/textMatch.js'

/**
 * As operacoes do WhatsApp Web feitas pelo DOM, via CDP.
 *
 * Cada seletor daqui foi verificado contra a pagina real, e varios foram
 * CORRIGIDOS depois de testar (o que eu tinha suposto estava errado):
 *
 * - Busca: `input[role="textbox"]`, e nao o aria-label. Em modo de busca
 *   ativa o WhatsApp ESVAZIA o aria-label do campo, entao
 *   `[aria-label="Pesquisar ou começar uma nova conversa"]` so acha o campo
 *   quando ele esta ocioso — inutil justamente durante uma busca. O campo de
 *   busca e' o unico `input[role=textbox]` da pagina (a caixa de mensagem e'
 *   uma `div` contenteditable), entao isso vale em qualquer estado.
 * - Resultados: `[role="grid"] [role="row"]` — o WhatsApp usa grid/row, NAO
 *   `listitem` (testei `listitem` primeiro e veio vazio).
 * - Cabecalho de secao vs conversa de verdade: cabecalhos ("Conversas",
 *   "Grupos em comum", "Mensagens") tem zero `[role=gridcell]` e nenhum
 *   `span[title]`; conversas tem 3 gridcells e um `span[title]` com o nome
 *   COMPLETO do contato. Filtrar por altura, como tentei antes, nao
 *   funcionava — cabecalho e conversa tem a mesma altura (76px).
 * - Grupo vs contato na LISTA: nao ha atributo confiavel na linha (testei
 *   data-*, aria-*, o icone `ic-group-filled` — que so aparece em grupo SEM
 *   foto, inutil). O sinal robusto e' a PREVIA: em grupo o WhatsApp mostra
 *   quem falou antes da mensagem ("Flávio: ...", "~Henrique Almeida: ..."),
 *   porque num grupo importa saber o remetente; conversa individual vai
 *   direto pra mensagem. Isso e' heuristica (um contato individual poderia,
 *   em tese, ter uma previa parecida), entao NAO e' a unica trava: depois de
 *   abrir, o cabecalho da conversa e' reconferido (ver `readOpenChat` e a
 *   confirmacao de grupo em `openContactViaDom`).
 * - Caixa de mensagem: `[aria-label^="Digite uma mensagem"]`. O aria-label
 *   real e' "Digite uma mensagem para <Contato>" — ou seja, **o proprio DOM
 *   diz com quem a conversa aberta esta falando**. E' a confirmacao de
 *   identidade de graca, sem captura de tela e sem chamada de IA.
 *
 * Nada aqui navega ou abre aba: opera so na aba do WhatsApp que ja estiver
 * viva (ver `cdp.ts#findWhatsAppTarget`).
 */

/**
 * Depois de digitar na busca, o WhatsApp leva um instante para filtrar a
 * lista — mas "um instante" varia com a carga da maquina (render de uma SPA
 * pesada disputando CPU/memoria com o resto). Em vez de uma unica espera fixa
 * e ler so uma vez (que gerava falso "nao encontrei" sob maquina carregada:
 * zero linhas lidas cedo demais, sem segunda chance), faz polling: confere a
 * cada `SEARCH_POLL_INTERVAL_MS` e para assim que aparecer QUALQUER linha,
 * ate o teto de `SEARCH_MAX_WAIT_MS`. So paga o teto inteiro no caso
 * genuinamente sem resultado — o caminho feliz (achou) nao fica mais lento.
 */
const SEARCH_POLL_INTERVAL_MS = 300
const SEARCH_MAX_WAIT_MS = 4_500
/** Depois de clicar numa conversa, o painel da direita leva um instante para trocar. */
const OPEN_CHAT_SETTLE_MS = 1_200
/** Depois de mandar, a mensagem leva um instante para aparecer na lista. */
const SEND_SETTLE_MS = 1_200

const SEARCH_SELECTOR = 'input[role="textbox"]'
const COMPOSE_SELECTOR = '[aria-label^="Digite uma mensagem"]'

export interface ChatRow {
  /** Nome completo, lido do `span[title]` da linha — nao de um split de innerText. */
  name: string
  /** Titulo da secao em que a linha apareceu ("Conversas", "Grupos em comum", ...). */
  section: string
  /** Verdadeiro quando a linha caiu numa secao de grupos. */
  isGroup: boolean
  /**
   * Verdadeiro quando a linha veio da secao "Mensagens" — busca por TEXTO
   * dentro do historico, uma linha por mensagem que bate, nao uma linha por
   * conversa. Um contato cujo proprio nome aparece dentro de uma mensagem
   * (ex.: "Oi Krepe!") gera uma linha de conteudo para CADA mensagem assim,
   * com o mesmo nome de conversa repetido — sem filtrar isso, um contato
   * falava consigo mesmo em ambiguidade (varias linhas "Krepe" identicas).
   */
  isContentHit: boolean
  x: number
  y: number
}

export interface OpenChatInfo {
  /** Nome do contato lido do aria-label da caixa de mensagem ("Digite uma mensagem para X"). */
  contact: string | null
  composeVisible: boolean
  /** Verdadeiro quando a conversa aberta e' um grupo (confirmado pelo cabecalho). */
  isGroup: boolean
}

/** Detecta a tela de login por QR code — util para explicar ao usuario em vez de agir no vazio. */
async function isLoggedOut(page: CdpSession): Promise<boolean> {
  const result = await page.evaluate<boolean>(`
    (() => {
      const hasCompose = !!document.querySelector('${COMPOSE_SELECTOR}');
      const hasSearch = !!document.querySelector('${SEARCH_SELECTOR}');
      const bodyText = (document.body.innerText || '').slice(0, 400).toLowerCase();
      const looksLikeLogin = /c[oó]digo do qr|escaneie|entrar no whatsapp|vincular/.test(bodyText);
      return JSON.stringify(!hasCompose && !hasSearch && looksLikeLogin);
    })()
  `)
  return result === true
}

/** A pagina esta num estado FINAL (carregada de verdade), seja logada ou na tela de QR. */
function pageSettledExpression(): string {
  return `
    (() => {
      const hasSearch = !!document.querySelector('${SEARCH_SELECTOR}');
      const bodyText = (document.body.innerText || '').slice(0, 400).toLowerCase();
      const looksLikeLogin = /c[oó]digo do qr|escaneie|entrar no whatsapp|vincular/.test(bodyText);
      return JSON.stringify(hasSearch || looksLikeLogin);
    })()
  `
}

/** Espera entre checagens de "a pagina ja carregou?". */
const APP_READY_POLL_MS = 400
/**
 * Teto de espera pelo carregamento inicial do WhatsApp Web — bem mais longo
 * que o de busca (`SEARCH_MAX_WAIT_MS`): isto cobre o splash "Sincronizando
 * mensagens"/spinner que aparece ao abrir o Chrome do zero ou navegar pra
 * `web.whatsapp.com` pela primeira vez na sessao, que pode legitimamente
 * levar alguns segundos (mais ainda com a maquina sob carga).
 */
const APP_READY_MAX_WAIT_MS = 20_000

/**
 * Espera a pagina sair do carregamento inicial antes de mexer em qualquer
 * coisa.
 *
 * Sem isto, `ensureCdpChromium()` considera o WhatsApp "disponivel" assim
 * que existe uma ABA com a URL certa (`isCdpAvailable()` em `cdp.ts`) — o
 * que acontece quase na hora, bem antes da SPA terminar de montar a
 * interface. O resto do fluxo (`isLoggedOut`, `readOpenChat`,
 * `searchContact`) entao rodava contra uma pagina ainda em spinner: nem
 * caixa de busca, nem texto de QR code, nada — e o app concluia "contato
 * nao encontrado" quando na verdade a tela nem tinha terminado de carregar.
 *
 * "Pronta" aqui e' qualquer estado FINAL que o resto do codigo ja sabe
 * tratar — caixa de busca no DOM (carregado e logado) OU tela de QR
 * (carregado e deslogado). So o meio do caminho (splash/spinner) precisa
 * desta espera; se o teto estourar, segue em frente mesmo assim — o
 * restante do fluxo trata a falta de resultado normalmente.
 */
async function waitForWhatsAppReady(page: CdpSession): Promise<void> {
  const deadline = Date.now() + APP_READY_MAX_WAIT_MS
  for (;;) {
    const settled = await page.evaluate<boolean>(pageSettledExpression())
    if (settled) return
    if (Date.now() >= deadline) return
    await new Promise((r) => setTimeout(r, APP_READY_POLL_MS))
  }
}

/**
 * Digita `nome` na busca e devolve as conversas encontradas (com o ponto
 * exato de clique de cada uma, vindo do DOM).
 *
 * Percorre as linhas na ordem do DOM guardando o ultimo cabecalho de secao
 * visto — e' assim que da' para saber se um resultado veio de "Grupos em
 * comum" sem precisar abrir a conversa para descobrir.
 */
async function searchContact(page: CdpSession, nome: string): Promise<ChatRow[]> {
  // Escape primeiro limpa qualquer busca anterior; depois foca e digita.
  await page.pressKey('Escape')
  await page.evaluate(`
    (() => { const el = document.querySelector('${SEARCH_SELECTOR}'); if (el) el.focus(); return JSON.stringify(!!el); })()
  `)
  await page.type(nome)

  const deadline = Date.now() + SEARCH_MAX_WAIT_MS
  let rows: ChatRow[] = []
  for (;;) {
    await new Promise((r) => setTimeout(r, SEARCH_POLL_INTERVAL_MS))
    rows = await readVisibleRows(page)
    if (rows.length > 0 || Date.now() >= deadline) break
  }
  return rows
}

async function readVisibleRows(page: CdpSession): Promise<ChatRow[]> {
  const rows = await page.evaluate<ChatRow[]>(`
    (() => {
      const out = [];
      let section = '';
      for (const row of document.querySelectorAll('[role="grid"] [role="row"]')) {
        const titleSpan = row.querySelector('span[title]');
        const cells = row.querySelectorAll('[role="gridcell"]').length;
        // Cabecalho de secao: sem gridcell e sem span[title].
        if (cells === 0 || !titleSpan) {
          const label = (row.innerText || '').trim();
          if (label) section = label;
          continue;
        }
        const b = row.getBoundingClientRect();
        if (b.width === 0 || b.height === 0) continue;
        const name = (titleSpan.getAttribute('title') || '').trim();
        // Previa da linha depois do nome: em grupo comeca com "Remetente: ".
        // Pega o texto da linha, tira o nome do inicio, e ve se sobrou um
        // "<algo>:" antes da mensagem (o ~ e' o prefixo que o WhatsApp usa
        // para nomes de participantes que nao estao nos seus contatos).
        const rowText = (row.innerText || '').replace(/\\n/g, ' ');
        const afterName = rowText.slice(rowText.indexOf(name) + name.length);
        const previewHasSender = /(^|\\s)~?[^:]{1,30}:\\s/.test(afterName);
        out.push({
          name: name,
          section: section,
          isGroup: /grupo/i.test(section) || previewHasSender,
          isContentHit: /mensage/i.test(section),
          x: Math.round(b.x + b.width / 2),
          y: Math.round(b.y + b.height / 2)
        });
      }
      return JSON.stringify(out);
    })()
  `)
  return rows ?? []
}

/** Colapsa linhas com o mesmo nome (case-insensitive) na primeira ocorrencia — ver `isContentHit`. */
function dedupeByName(rows: ChatRow[]): ChatRow[] {
  const seen = new Set<string>()
  const out: ChatRow[] = []
  for (const row of rows) {
    const key = row.name.trim().toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(row)
  }
  return out
}

/**
 * Nome de quem esta na conversa aberta agora, lido do aria-label da caixa de
 * mensagem, mais se e' grupo — confirmado pelo topo da conversa.
 *
 * A deteccao de grupo aqui e' a trava definitiva (a da lista de busca e' so
 * um filtro rapido e heuristico): o topo de um grupo lista os participantes
 * separados por virgula ("Você, Fulano, Beltrano") ou mostra "N participantes
 * / membros"; uma conversa individual mostra o status/telefone da pessoa. O
 * botao que abre os dados tambem carrega um aria-label distinto ("dados do
 * grupo" vs "dados do contato") em varias versoes do WhatsApp Web.
 */
async function readOpenChat(page: CdpSession): Promise<OpenChatInfo> {
  const info = await page.evaluate<OpenChatInfo>(`
    (() => {
      const box = document.querySelector('${COMPOSE_SELECTOR}');
      const label = box ? (box.getAttribute('aria-label') || '') : '';
      const m = label.match(/Digite uma mensagem para (.+)$/i);

      // Topo da conversa: o painel principal (a direita), nao a barra lateral.
      // Varre por um botao/elemento com aria-label de "dados do grupo/contato"
      // e, como reforco, pelo texto de participantes.
      let isGroup = false;
      const main = box ? box.closest('div[id], div') : null;
      const scope = document.querySelector('#main') || document.body;
      const labels = [...scope.querySelectorAll('[aria-label]')].map(e => (e.getAttribute('aria-label')||'').toLowerCase());
      if (labels.some(l => /dados do grupo|informaç(õ|o)es do grupo|group info/.test(l))) isGroup = true;
      const headerText = (scope.querySelector('header')?.innerText || '');
      if (/\\b\\d+\\s+(participantes|membros)\\b/i.test(headerText)) isGroup = true;
      // "Você, X, Y" — lista de participantes com virgulas no subtitulo.
      if (/(^|\\n)\\s*(você|voce)?,?\\s*[^\\n,]+,\\s*[^\\n,]+/i.test(headerText) && /,/.test(headerText)) {
        // exige pelo menos duas virgulas para nao confundir com um status qualquer
        if ((headerText.match(/,/g) || []).length >= 2) isGroup = true;
      }

      return JSON.stringify({ contact: m ? m[1].trim() : null, composeVisible: !!box, isGroup });
    })()
  `)
  return info ?? { contact: null, composeVisible: false, isGroup: false }
}

export type OpenContactStatus =
  | 'opened'
  | 'already-open'
  | 'not-found'
  | 'ambiguous'
  | 'is-group'
  | 'logged-out'
  | 'no-cdp'
  | 'no-whatsapp-tab'
  | 'error'

export interface OpenContactResult {
  status: OpenContactStatus
  contact?: string
  matches?: string[]
  detail: string
}

/**
 * Abre a conversa de `contato` no WhatsApp Web ja aberto.
 *
 * Nunca escolhe sozinha entre candidatos parecidos: mais de um resultado
 * compativel devolve `ambiguous` com a lista, para o Claude perguntar ao
 * usuario. Grupo tambem nao passa daqui (ver `looksLikeGroup`) — a decisao
 * de ignorar grupos e' do usuario e vale em todos os caminhos.
 */
export async function openContactViaDom(contato: string): Promise<OpenContactResult> {
  const outcome = await withWhatsAppPage<OpenContactResult>(async (page) => {
    // Antes de tudo: a pagina pode ter acabado de navegar/subir (Chrome novo,
    // ou aba recem-aberta) e ainda estar no splash de carregamento — nem
    // caixa de busca nem tela de QR existem nesse meio-tempo. Sem esperar
    // isso passar, todo o resto do fluxo roda contra uma pagina vazia.
    await waitForWhatsAppReady(page)

    if (await isLoggedOut(page)) {
      return {
        status: 'logged-out',
        detail: 'O WhatsApp Web está na tela de login (QR code). Escaneie o código e tente de novo.'
      }
    }

    // Ja' estamos na conversa certa? Entao nem mexe na busca.
    const current = await readOpenChat(page)
    if (current.composeVisible && current.contact && namesLikelyMatch(current.contact, contato)) {
      if (current.isGroup) {
        return {
          status: 'is-group',
          contact: current.contact,
          detail: `A conversa aberta ("${current.contact}") é um grupo, e eu não mexo em grupos.`
        }
      }
      return {
        status: 'already-open',
        contact: current.contact,
        detail: `A conversa com ${current.contact} já estava aberta.`
      }
    }

    const rows = await searchContact(page, contato)
    if (rows.length === 0) {
      await page.pressKey('Escape')
      return {
        status: 'not-found',
        detail: `Não encontrei nenhuma conversa com "${contato}" no WhatsApp.`
      }
    }

    const matching = rows.filter((r) => r.name.length > 0 && namesLikelyMatch(r.name, contato))
    const allIndividuals = matching.filter((r) => !r.isGroup)

    // Hits de "Mensagens" sao uma linha POR MENSAGEM que bate, nao por
    // conversa — um contato com o proprio nome dentro do texto de varias
    // mensagens (comum: o assistente cumprimenta pelo nome) gera varias
    // linhas identicas e derrubava isto em "ambiguo" sem ambiguidade real.
    // Se ha pelo menos um match direto (Conversas/Contatos), os hits de
    // conteudo sao ignorados; so entram como ultimo recurso.
    const direct = allIndividuals.filter((r) => !r.isContentHit)
    const deduped = dedupeByName(direct.length > 0 ? direct : allIndividuals)
    const individuals = deduped

    if (individuals.length === 0) {
      await page.pressKey('Escape')
      // Bateu, mas so com grupo: recusa explicita, nao "nao encontrei".
      // Grupos ficam de fora por decisao do usuario, em todos os caminhos.
      if (matching.some((r) => r.isGroup)) {
        return {
          status: 'is-group',
          contact: matching.find((r) => r.isGroup)?.name,
          detail: `"${contato}" bate com um grupo, e eu não mexo em grupos — só conversas individuais.`
        }
      }
      return {
        status: 'not-found',
        detail: `Busquei por "${contato}" mas nenhum resultado bateu com esse nome.`
      }
    }
    if (individuals.length > 1) {
      await page.pressKey('Escape')
      const matches = individuals.map((r) => r.name)
      return {
        status: 'ambiguous',
        matches,
        detail: `Mais de uma conversa bate com "${contato}": ${matches.join(', ')}. Qual delas?`
      }
    }

    const chosen = individuals[0]!
    await page.click(chosen.x, chosen.y)
    await new Promise((r) => setTimeout(r, OPEN_CHAT_SETTLE_MS))

    // Confirmacao de identidade vinda do proprio DOM: o aria-label da caixa
    // de mensagem diz para quem ela escreve. Se nao bater, aborta — nunca
    // digita numa conversa que nao foi a pedida.
    const opened = await readOpenChat(page)
    if (!opened.composeVisible) {
      return {
        status: 'error',
        detail: 'Cliquei na conversa mas a caixa de mensagem não apareceu — abortei por segurança.'
      }
    }
    if (opened.contact && !namesLikelyMatch(opened.contact, contato)) {
      return {
        status: 'error',
        detail: `Abri "${opened.contact}", que não parece ser "${contato}" — abortei por segurança.`
      }
    }
    // Segunda trava de grupo: mesmo que a heuristica da lista tenha deixado
    // passar, o cabecalho da conversa aberta e' a palavra final.
    if (opened.isGroup) {
      return {
        status: 'is-group',
        contact: opened.contact ?? chosen.name,
        detail: `"${opened.contact ?? chosen.name}" é um grupo, e eu não mexo em grupos — abortei.`
      }
    }
    return {
      status: 'opened',
      contact: opened.contact ?? chosen.name,
      detail: `Abri a conversa com ${opened.contact ?? chosen.name}.`
    }
  })

  if (!outcome.ok) {
    return outcome.reason === 'no-whatsapp-tab'
      ? {
          status: 'no-whatsapp-tab',
          detail: 'Não há nenhuma aba do WhatsApp Web aberta. Abra o WhatsApp Web e tente de novo.'
        }
      : {
          status: 'no-cdp',
          detail: 'O Chromium não está com a porta de depuração ativa (--remote-debugging-port).'
        }
  }
  return outcome.value
}

export interface SendResult {
  sent: boolean
  detail: string
}

/**
 * Digita e envia `mensagem` na conversa aberta, e so devolve `sent: true`
 * depois de CONFERIR no DOM que a ultima mensagem enviada e' mesmo essa.
 *
 * Essa conferencia existe porque ja aconteceu de o envio falhar em silencio
 * (clique engolido por outra janela) e o app reportar sucesso — pior que
 * falhar e' dizer que deu certo quando nao deu.
 */
export async function sendMessageViaDom(mensagem: string): Promise<SendResult> {
  const outcome = await withWhatsAppPage<SendResult>(async (page) => {
    const chat = await readOpenChat(page)
    if (!chat.composeVisible) {
      return { sent: false, detail: 'A caixa de mensagem não está visível — nenhuma conversa aberta?' }
    }

    const rect = await page.evaluate<{ x: number; y: number } | null>(`
      (() => {
        const box = document.querySelector('${COMPOSE_SELECTOR}');
        if (!box) return JSON.stringify(null);
        const b = box.getBoundingClientRect();
        return JSON.stringify({ x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) });
      })()
    `)
    if (!rect) return { sent: false, detail: 'Não consegui localizar a caixa de mensagem.' }

    await page.click(rect.x, rect.y)

    // Quebra de linha dentro da mensagem e' Shift+Enter; Enter puro envia.
    const lines = mensagem.split('\n')
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!
      if (line.length > 0) await page.type(line)
      if (i < lines.length - 1) await page.pressKey('Enter', 8) // 8 = Shift
    }

    await page.pressKey('Enter')
    await new Promise((r) => setTimeout(r, SEND_SETTLE_MS))

    // A ultima mensagem enviada por mim contem o que acabei de digitar?
    //
    // `.message-out` (classe CSS semantica) parou de existir numa atualizacao
    // do WhatsApp Web — hoje o HTML so tem classes atomicas ofuscadas
    // (ex.: "x1n2onr6 xa0aww2"), que mudam a cada build e nao servem de
    // seletor estavel. O sinal que sobrevive e' de ACESSIBILIDADE: toda
    // mensagem enviada por mim tem um elemento com aria-label "Você:" (o
    // WhatsApp usa isso para leitor de tela anunciar o remetente); mensagens
    // recebidas tem o nome do contato ali, nunca "Você". O texto em si
    // continua saindo de `.selectable-text`, que tambem sobreviveu a troca.
    const firstLine = (lines[0] ?? '').trim()
    const confirmed = await page.evaluate<boolean>(`
      (() => {
        const isMine = (row) => [...row.querySelectorAll('[aria-label]')]
          .some((e) => /^(voc[eê]|you):?$/i.test((e.getAttribute('aria-label') || '').trim()));
        const outgoing = [...document.querySelectorAll('[role="row"]')].filter(isMine);
        const last = outgoing[outgoing.length - 1];
        if (!last) return JSON.stringify(false);
        const textEl = last.querySelector('.selectable-text');
        const text = (textEl ? textEl.innerText : (last.innerText || '')).replace(/\\s+/g, ' ');
        const needle = ${JSON.stringify(firstLine.replace(/\s+/g, ' ').slice(0, 60))};
        return JSON.stringify(needle.length > 0 && text.includes(needle));
      })()
    `)

    if (confirmed !== true) {
      return {
        sent: false,
        detail:
          'Digitei a mensagem e apertei enviar, mas não consegui confirmar que ela apareceu na conversa. ' +
          'Confira na tela antes de tentar de novo, para não mandar duas vezes.'
      }
    }
    return {
      sent: true,
      detail: `Mensagem enviada${chat.contact ? ` para ${chat.contact}` : ''} e confirmada na conversa.`
    }
  })

  if (!outcome.ok) {
    return {
      sent: false,
      detail:
        outcome.reason === 'no-whatsapp-tab'
          ? 'Não há nenhuma aba do WhatsApp Web aberta.'
          : 'O Chromium não está com a porta de depuração ativa (--remote-debugging-port).'
    }
  }
  return outcome.value
}
