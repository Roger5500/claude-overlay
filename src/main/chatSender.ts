import { withSignature } from '../shared/signature.js'
import { locateAndOpenContact } from './chatLocator.js'
import { activateWhatsAppTab, ensureCdpChromium, isCdpAvailable } from './cdp.js'
import { askVisionOnce, parseJsonReply } from './haikuGlance.js'
import { captureActiveWindow } from './vision.js'
import { currentWindowId } from './watcher.js'
import { openContactViaDom, sendMessageViaDom } from './whatsappDom.js'
import { withClickThrough } from './window.js'
import {
  activateAndClickAtRatio,
  DRY_RUN,
  isXdotoolAvailable,
  jittered,
  pressKey,
  typeMultiline,
  wait
} from './xdo.js'

/**
 * Envio de mensagem no WhatsApp Web, por automacao de UI (xdotool).
 *
 * Nao existe API oficial que sirva aqui: a API de negocios do WhatsApp exige
 * verificacao e opt-in do destinatario, e nao serve para "mandar uma
 * mensagem qualquer" em nome do usuario numa conversa pessoal. A unica forma
 * realista, dentro do escopo deste app, e simular teclado/mouse na janela do
 * navegador onde o WhatsApp Web ja esta aberto — o mesmo tipo de automacao
 * que `watcher.ts` ja faz para ler o titulo da janela, so que agindo em vez
 * de so observando.
 *
 * Este arquivo cuida so de **digitar e enviar**. Achar e abrir a conversa
 * certa e trabalho de `chatLocator.ts`, que verifica por visao antes e
 * depois de abrir — a separacao existe para que a parte que efetivamente
 * escreve numa conversa de outra pessoa seja pequena, obvia, e alcancavel
 * apenas depois de a identidade do contato estar confirmada.
 *
 * Duas travas de seguranca moldam o fluxo:
 *
 * - **Mutex de execucao**: nunca duas automacoes de WhatsApp ao mesmo tempo.
 *   Sem isso, dois envios pedidos no mesmo turno intercalariam cliques e
 *   digitacao — o texto de uma mensagem cairia na conversa da outra.
 * - **Confirmacao explicita antes de chegar aqui**: a ferramenta MCP que
 *   chama isto (`enviar_mensagem_whatsapp`, em `tools.ts`) esta na lista de
 *   confirmacao obrigatoria de `guard.ts`. Depois da primeira aprovacao por
 *   contato, `agent.ts` deixa de mostrar o card — mas as verificacoes por
 *   visao de `chatLocator.ts` continuam rodando SEMPRE, aprovado ou nao.
 *
 * Limitacao conhecida, documentada em vez de escondida: o clique que foca a
 * caixa de mensagem usa uma posicao heuristica (fracao da largura/altura da
 * janela), calibrada para o layout padrao do WhatsApp Web. Zoom, tema ou uma
 * versao nova podem exigir ajustar `COMPOSE_X_RATIO`/`COMPOSE_Y_RATIO`.
 * Rode com `OVERLAY_WHATSAPP_DRY_RUN=1` (ver `xdo.ts`) para ver cada clique
 * calculado sem executar nada.
 */

/**
 * Fracao da largura/altura da janela onde a caixa de digitar geralmente fica
 * no layout padrao do WhatsApp Web: bem embaixo (Y perto de 1.0) e deslocada
 * para a direita (X > 0.5) para nao cair na lista de conversas, que ocupa a
 * faixa esquerda da janela.
 */
const COMPOSE_X_RATIO = 0.65
const COMPOSE_Y_RATIO = 0.94

/**
 * Intervalo minimo entre dois envios de verdade.
 *
 * Duas mensagens disparadas em sequencia imediata tem cadencia de robo — e o
 * WhatsApp e conhecido por reagir mal a automacao obvia. 4s e curto o
 * bastante para "manda pro Fulano e pro Beltrano" nao parecer travado, e
 * longo o bastante para nao parecer flood. O jitter tira a regularidade
 * exata, que e o que mais denuncia automacao.
 */
const MIN_SEND_INTERVAL_MS = Number(process.env['OVERLAY_WHATSAPP_MIN_INTERVAL_MS'] ?? 4_000)

/**
 * Teto de tamanho da mensagem (ja com assinatura). Checado ANTES de digitar:
 * uma mensagem cortada no meio da digitacao seria enviada pela metade, o que
 * e pior do que nao enviar.
 */
const MAX_MESSAGE_LENGTH = 4_000

/** Tempo para a mensagem aparecer na conversa antes da conferencia final. */
const SEND_CONFIRM_SETTLE_MS = 900

/**
 * Confere na tela se a mensagem realmente entrou na conversa.
 *
 * Existe porque este arquivo ja mentiu uma vez: com o painel do overlay
 * engolindo o clique, os comandos do `xdotool` retornavam sucesso, nada era
 * digitado, e o app reportava "mensagem enviada". As correcoes de clique
 * (janela por ID + click-through) atacam aquela causa; esta verificacao e a
 * rede por baixo, para qualquer OUTRA causa que apareca depois — teclado
 * roubado por um popup, WhatsApp travado, conversa trocada no meio. Custa
 * uma chamada Haiku por envio, e o preco de nao ter e dizer que mandou sem
 * ter mandado.
 */
const PROMPT_SEND_CONFIRMED = `Voce esta olhando uma conversa do WhatsApp Web logo depois de alguem tentar enviar uma mensagem. Responda SOMENTE com um JSON compacto, sem markdown e sem cercas de codigo:
{"lastMessageIsMine":<bool>,"lastMessageText":<string ou null>,"composeBoxEmpty":<bool>}

lastMessageIsMine: true se a ULTIMA mensagem da conversa (a mais recente, embaixo de tudo) foi enviada pelo proprio usuario — no WhatsApp Web essas ficam alinhadas a direita, com fundo diferente e marca de enviado/entregue.
lastMessageText: o texto dessa ultima mensagem, o mais fiel possivel ao que esta escrito (so o texto, sem horario nem nome).
composeBoxEmpty: true se a caixa de digitar embaixo esta vazia (sinal de que o que foi digitado ja foi enviado); false se ainda ha texto escrito nela.`

interface SendConfirmReply {
  lastMessageIsMine?: unknown
  lastMessageText?: unknown
  composeBoxEmpty?: unknown
}

export interface SendResult {
  sent: boolean
  detail: string
}

// --- Serializacao e ritmo --------------------------------------------------

/**
 * Fila serial de automacoes. Cada envio encadeia na promessa anterior, entao
 * dois pedidos no mesmo turno rodam um DEPOIS do outro, nunca intercalados.
 */
let sendQueue: Promise<unknown> = Promise.resolve()
let lastSendCompletedAt = 0

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const result = sendQueue.then(task, task)
  // A fila segue viva mesmo se uma tarefa falhar — senao um erro travaria
  // todos os envios seguintes da sessao.
  sendQueue = result.then(
    () => undefined,
    () => undefined
  )
  return result
}

// --- O envio ---------------------------------------------------------------

/**
 * Abre a conversa com `contato` (se ainda nao estiver aberta), digita
 * `mensagem` com a assinatura do mascote e envia.
 *
 * Devolve sempre um `SendResult` com `detail` explicativo — inclusive nas
 * recusas (grupo, contato ambiguo, WhatsApp fechado). Nunca lanca: quem
 * chama e uma ferramenta MCP, e uma excecao ali viraria um erro opaco no
 * meio da conversa.
 */
export async function sendWhatsAppMessage(contato: string, mensagem: string): Promise<SendResult> {
  return enqueue(() => doSend(contato, mensagem))
}

async function doSend(contato: string, mensagem: string): Promise<SendResult> {
  const finalMessageForLength = withSignature(mensagem)
  if (finalMessageForLength.length > MAX_MESSAGE_LENGTH) {
    return {
      sent: false,
      detail: `A mensagem ficou grande demais (${finalMessageForLength.length} caracteres, o limite aqui e ${MAX_MESSAGE_LENGTH}). Quebre em partes menores.`
    }
  }

  // Ritmo humano: espera o que faltar do intervalo minimo desde o ultimo
  // envio concluido. Vale para os dois caminhos (CDP e xdotool).
  const sinceLast = Date.now() - lastSendCompletedAt
  if (lastSendCompletedAt > 0 && sinceLast < MIN_SEND_INTERVAL_MS) {
    await wait(jittered(MIN_SEND_INTERVAL_MS - sinceLast, 400))
  }

  // Caminho preferido: CDP (fala com o DOM da pagina). Acha os elementos pelo
  // proprio HTML (aria-label, role), sem coordenada heuristica nem chamada de
  // IA, e sem depender de janela por cima / foco de X11. So esta disponivel
  // se o Chromium subiu com --remote-debugging-port E ha uma aba do WhatsApp.
  // Qualquer indisponibilidade cai, de forma limpa, no caminho por visao
  // abaixo — que continua existindo exatamente como estava.
  //
  // Se nao ha CDP de pe, `ensureCdpChromium()` tenta subir um Chromium
  // sozinho antes de desistir (ver cdp.ts) — o usuario nao deveria precisar
  // lembrar de rodar o script toda vez que reinicia a maquina.
  let cdpReady = await isCdpAvailable()
  /** Motivo de `ensureCdpChromium()` ter falhado, para explicar de verdade se o fallback abaixo tambem falhar. */
  let cdpFailureDetail = ''
  if (!cdpReady) {
    const ensured = await ensureCdpChromium()
    cdpReady = ensured.ok
    if (!cdpReady) {
      cdpFailureDetail = ensured.detail
      console.warn('[chatSender] CDP indisponivel, caindo para o caminho por visao:', ensured.detail)
    }
  }
  if (cdpReady) {
    const viaDom = await sendViaCdp(contato, mensagem)
    if (viaDom) return viaDom
    // `null` = o CDP sumiu no meio (aba fechada entre a checagem e o uso).
    // Segue para o fallback por visao em vez de falhar.
  }

  if (!(await isXdotoolAvailable())) {
    // O fallback por coordenada (dependencia deste `if`) e' Linux-only —
    // no macOS/Windows `xdotool` nunca vai existir, entao sugerir instalar
    // seria conselho inutil. O que interessa mostrar ali e' o motivo de
    // verdade: por que o caminho preferido (CDP) nao funcionou.
    const detail =
      process.platform === 'linux'
        ? 'O xdotool nao esta instalado nesta maquina, e sem ele eu nao consigo digitar em outra janela. ' +
          'Instale com: sudo apt install xdotool' +
          (cdpFailureDetail ? ` (a automacao via Chrome tambem falhou: ${cdpFailureDetail})` : '')
        : cdpFailureDetail ||
          'Nao consegui abrir o WhatsApp via automacao do Chrome, e o caminho alternativo por xdotool ' +
            'so existe no Linux.'
    return { sent: false, detail }
  }

  const finalMessage = withSignature(mensagem)

  // Toda a navegacao e verificacao de identidade acontece aqui dentro.
  const located = await locateAndOpenContact(contato)
  if (located.status !== 'already-open' && located.status !== 'opened') {
    return { sent: false, detail: located.detail }
  }

  const confirmedName = located.contact ?? contato

  const windowId = currentWindowId()
  if (!windowId) {
    return { sent: false, detail: 'Perdi a janela do WhatsApp na hora de digitar — nao enviei nada.' }
  }

  // Duas protecoes juntas (ver `clickOnChat` em chatLocator.ts): clicar sobre
  // a geometria da janela CERTA, e impedir que o painel do overlay — sempre
  // por cima — engula o clique. A falta das duas era a causa de o envio
  // "funcionar" sem nada chegar na conversa.
  const clicked = await withClickThrough(() =>
    activateAndClickAtRatio(windowId, COMPOSE_X_RATIO, COMPOSE_Y_RATIO, 'clicar na caixa de mensagem')
  )
  if (!clicked) {
    return { sent: false, detail: 'Nao consegui clicar na caixa de mensagem — nao enviei nada.' }
  }

  if (!(await typeMultiline(finalMessage))) {
    return {
      sent: false,
      detail:
        `Abri a conversa com ${confirmedName} e cliquei na caixa, mas falhei ao digitar a mensagem ` +
        '(pode ser algum caractere que o xdotool nao consegue escrever). Confira se sobrou texto pela metade na conversa.'
    }
  }

  if (!(await pressKey('Return', 'enviar mensagem'))) {
    return {
      sent: false,
      detail: `Digitei a mensagem na conversa com ${confirmedName}, mas nao consegui apertar Enter para enviar.`
    }
  }

  lastSendCompletedAt = Date.now()

  // Em dry-run nada foi digitado de verdade, entao conferir a tela so
  // encontraria a conversa como estava — o resultado seria um falso negativo.
  if (DRY_RUN) {
    return { sent: true, detail: `[dry-run] teria enviado para ${confirmedName}: "${finalMessage}"` }
  }

  const confirmation = await confirmSent(mensagem)
  if (!confirmation.confirmed) {
    return {
      sent: false,
      detail:
        `Digitei e apertei Enter na conversa com ${confirmedName}, mas NAO consegui confirmar que a mensagem ` +
        `entrou: ${confirmation.reason} Confira a conversa antes de tentar de novo — pode ter ficado texto ` +
        'pela metade na caixa.'
    }
  }

  return { sent: true, detail: `Mensagem enviada para ${confirmedName} no WhatsApp: "${finalMessage}"` }
}

/**
 * Envio inteiro pela via CDP (DOM): abre o contato, digita e envia, tudo
 * conversando com a pagina — sem xdotool, sem clique de X11, sem chamada de
 * IA. Devolve o `SendResult` final, ou `null` se o CDP se mostrar
 * indisponivel no meio do caminho (aba do WhatsApp fechada entre a checagem
 * e o uso) — nesse caso quem chama cai no fallback por visao.
 *
 * Recusas de negocio (grupo, ambiguo, nao encontrado, deslogado) NAO voltam
 * `null`: sao respostas legitimas, com `detail` proprio, e devem ser
 * entregues ao usuario em vez de reprocessadas pelo caminho antigo — tentar
 * o fallback nesses casos so acabaria mostrando a tela de login ou abrindo a
 * conversa errada.
 */
async function sendViaCdp(contato: string, mensagem: string): Promise<SendResult | null> {
  const opened = await openContactViaDom(contato)

  if (opened.status === 'no-cdp' || opened.status === 'no-whatsapp-tab') {
    // CDP evaporou entre `isCdpAvailable()` e agora — deixa o fallback tentar.
    return null
  }
  if (opened.status !== 'opened' && opened.status !== 'already-open') {
    // is-group / ambiguous / not-found / logged-out / error: resposta final.
    return { sent: false, detail: opened.detail }
  }

  const confirmedName = opened.contact ?? contato
  const finalMessage = withSignature(mensagem)

  if (DRY_RUN) {
    return { sent: true, detail: `[dry-run/CDP] teria enviado para ${confirmedName}: "${finalMessage}"` }
  }

  const result = await sendMessageViaDom(finalMessage)
  lastSendCompletedAt = Date.now()

  if (result.sent) {
    // Pedido do usuario: a janela certa pula pra frente a cada envio, prova
    // visual de qual Chrome foi de fato usado (existem duas janelas de
    // "Google Chrome" possiveis — a do dia a dia e a dedicada da automacao,
    // ver cdp.ts). Fire-and-forget: nunca deve atrasar nem falhar o envio,
    // que ja terminou com sucesso.
    void activateWhatsAppTab()
    return { sent: true, detail: `Mensagem enviada para ${confirmedName} no WhatsApp: "${finalMessage}"` }
  }
  // Envio via DOM falhou na confirmacao. Nao caimos pro fallback aqui: o
  // caminho por visao repetiria a digitacao e arriscaria mandar em dobro.
  return result
}

/**
 * Olha a conversa depois do Enter e diz se a mensagem esta la de verdade.
 *
 * Compara so o inicio do texto original (sem a assinatura): o resumo do
 * modelo pode abreviar o fim, e a carinha em blocos Unicode e justamente a
 * parte que ele tende a nao transcrever igual. Se o comeco bate e a ultima
 * mensagem e do proprio usuario, chegou.
 */
async function confirmSent(originalMessage: string): Promise<{ confirmed: boolean; reason: string }> {
  await wait(SEND_CONFIRM_SETTLE_MS)

  const image = await captureActiveWindow()
  if (!image) {
    return { confirmed: false, reason: 'nao consegui capturar a conversa para conferir.' }
  }

  const reply = parseJsonReply<SendConfirmReply>(
    await askVisionOnce(image, PROMPT_SEND_CONFIRMED, 'A ultima mensagem da conversa foi enviada por mim agora?')
  )
  if (!reply) {
    return { confirmed: false, reason: 'nao consegui interpretar a conversa para conferir.' }
  }

  if (reply.lastMessageIsMine !== true) {
    return { confirmed: false, reason: 'a ultima mensagem da conversa nao parece ter sido enviada por voce.' }
  }

  const seen = typeof reply.lastMessageText === 'string' ? reply.lastMessageText : ''
  const expectedStart = originalMessage.trim().slice(0, 25).toLowerCase()
  if (expectedStart.length > 0 && !seen.toLowerCase().includes(expectedStart)) {
    return {
      confirmed: false,
      reason: `a ultima mensagem na tela ("${seen.slice(0, 60)}") nao parece ser a que eu escrevi.`
    }
  }

  return { confirmed: true, reason: '' }
}
