import { askVisionOnce, parseJsonReply } from './haikuGlance.js'
import { locateOnScreen } from './screenLocate.js'
import { canSpend } from './spendGate.js'
import { captureActiveWindow } from './vision.js'
import { currentWindowId } from './watcher.js'
import { withClickThrough } from './window.js'
import { activateAndClickAtRatio, pressKey, typeLine, wait, DRY_RUN } from './xdo.js'

/**
 * Ver e agir em QUALQUER app, generalizando o padrao de tres fases de
 * `chatLocator.ts` (que so sabe navegar ate um contato do WhatsApp).
 *
 * A mesma escolha de risco de `chatLocator.ts` vale aqui, com um agravante:
 * la o alvo e sempre um dos poucos estados conhecidos do WhatsApp Web,
 * calibrados a mao; aqui o alvo e uma descricao livre, e a coordenada de
 * clique e a que um modelo de visao barato INVENTA a partir dela. A resposta
 * continua a mesma — **nunca clicar nem digitar as cegas**: so age depois de
 * o modelo de visao confirmar onde esta o alvo com confianca minima, e so
 * conta como sucesso depois de uma segunda olhada confirmar o efeito.
 *
 * O que esta funcao NAO faz: exigir confirmacao humana antes de agir. A
 * unica excecao documentada em codigo para "agir sem perguntar" (ver
 * REGRAS.md) e `enviar_mensagem_whatsapp`, porque aquilo sai da maquina e
 * chega em outra pessoa sem volta. Um clique aqui fica na maquina do
 * proprio usuario e pode, na maioria dos casos, ser desfeito — entao um
 * card em TODO clique seria o mesmo atrito que este app existe para
 * remover, sem o equivalente de "aprovar uma vez, confiar depois" que o
 * WhatsApp tem (memoria por contato; aqui nao ha "por alvo" que faca
 * sentido guardar). A rede de seguranca fica em duas camadas: a dupla
 * verificacao visual abaixo, e uma trava por palavra-chave em `guard.ts`
 * que recusa por codigo (nao por confianca de modelo, que e falivel)
 * qualquer alvo que pareca irreversivel (excluir conta, confirmar
 * pagamento, etc.) antes mesmo de tentar localizar. Se o uso real mostrar
 * cliques errados com dano de verdade, promover esta tool para
 * `CONFIRM_TOOLS` e mudanca de uma linha em `guard.ts` — a fiacao ja existe.
 *
 * Escopo restrito a JANELA ATIVA, nunca tela cheia: `xdo.ts` so sabe clicar
 * por fracao de UMA janela conhecida (`windowGeometry`). Criar um clique por
 * coordenada absoluta de tela cheia reabriria o mesmo bug ja documentado em
 * `window.ts#withClickThrough` — sem um `windowId` para focar antes, o
 * clique cai em cima de qualquer coisa que esteja por cima daquele ponto,
 * sem erro nenhum reportado. `ver_tela(tela_cheia:true)` serve so para
 * ENTENDER o que ha em outro monitor, nunca para embasar um clique daqui.
 */

const CONFIDENCE_THRESHOLD = 0.7

/** Tempo para o campo assentar o foco depois do clique, antes de digitar. */
const TYPE_SETTLE_MS = 300
/** Tempo para a tela reagir a acao antes da recaptura de verificacao. */
const VERIFY_SETTLE_MS = 500

const PROMPT_VERIFY = `Voce esta olhando a tela logo depois de uma acao do usuario. O que se esperava que tivesse acontecido: "{EXPECTATIVA}".
Responda SOMENTE com um JSON compacto, sem markdown e sem cercas de codigo:
{"succeeded":<bool>,"observed":"<o que mudou (ou nao) na tela, 1 frase curta>"}

IMPORTANTE: succeeded so deve ser true se o que mudou na tela bater ESPECIFICAMENTE com o que se
esperava — nao so "alguma coisa mudou". Um clique que abriu um menu, painel ou dialogo DIFERENTE do
esperado (ex.: esperava-se o painel de busca e abriu um menu de arquivo) e uma FALHA, mesmo que a
tela tenha reagido ao clique. Na duvida entre true e false, responda false.`

interface VerifyReply {
  succeeded?: unknown
  observed?: unknown
}

export interface ActInput {
  /** Descricao do que clicar, o mais especifica possivel. */
  alvo: string
  /** Texto a digitar depois de clicar, se houver. */
  digitar?: string
  /** Tecla a apertar depois de digitar (ou depois do clique, sem `digitar`). */
  teclaApos?: string
}

export type ActStatus = 'done' | 'not-found' | 'low-confidence' | 'unconfirmed' | 'error'

export interface ActResult {
  status: ActStatus
  /** Frase pronta para o Claude repassar ao usuario. */
  detail: string
}

function ok(status: ActStatus, detail: string): ActResult {
  return { status, detail }
}

function expectativa(input: ActInput): string {
  return input.digitar
    ? `cliquei em "${input.alvo}" e digitei "${input.digitar}"`
    : `cliquei em "${input.alvo}"`
}

/**
 * Ve a tela, decide onde clicar (e o que digitar depois, se pedido), age, e
 * confirma por uma segunda olhada que o efeito esperado aconteceu.
 */
export async function actOnScreen(input: ActInput): Promise<ActResult> {
  if (!canSpend()) {
    return ok('error', 'Sem cota disponivel agora para conferir a tela com seguranca antes de agir.')
  }

  // --- 1. Localizar ----------------------------------------------------
  const before = await captureActiveWindow()
  if (!before) {
    return ok('error', 'Nao consegui capturar a janela ativa para localizar o alvo.')
  }

  const located = await locateOnScreen(before, input.alvo, CONFIDENCE_THRESHOLD)
  if (!located.found) {
    if (located.reason === 'unreadable') {
      return ok('error', 'Nao consegui interpretar a tela para localizar o alvo — abortei antes de clicar em qualquer coisa.')
    }
    if (located.reason === 'low-confidence') {
      return ok(
        'low-confidence',
        `Achei algo parecido com "${input.alvo}", mas sem confianca suficiente para clicar sem risco de errar.` +
          (located.description ? ` O que vi: ${located.description}` : '')
      )
    }
    return ok('not-found', `Nao achei "${input.alvo}" na tela.` + (located.description ? ` O que vi: ${located.description}` : ''))
  }
  const { xRatio, yRatio } = located

  // --- 2. Agir -----------------------------------------------------------
  const windowId = currentWindowId()
  if (!windowId) {
    return ok('error', 'Nao consegui identificar a janela para agir nela — abortei sem clicar.')
  }

  const clicked = await withClickThrough(() =>
    activateAndClickAtRatio(windowId, xRatio, yRatio, `clicar em "${input.alvo}"`)
  )
  if (!clicked) {
    return ok('error', `Achei "${input.alvo}", mas nao consegui clicar (xdotool ausente ou janela sumiu?).`)
  }

  if (input.digitar) {
    await wait(TYPE_SETTLE_MS)
    if (!(await typeLine(input.digitar))) {
      return ok('error', `Cliquei em "${input.alvo}", mas falhei ao digitar "${input.digitar}".`)
    }
  }
  if (input.teclaApos) {
    if (!(await pressKey(input.teclaApos, `tecla ${input.teclaApos} apos agir`))) {
      return ok('error', `Agi em "${input.alvo}", mas falhei ao apertar "${input.teclaApos}" depois.`)
    }
  }

  // Em dry-run nenhuma acao real aconteceu (ver `xdo.ts`): confirmar o
  // efeito visualmente seria enganoso, entao paramos aqui.
  if (DRY_RUN) {
    const teria = input.digitar
      ? `teria clicado em "${input.alvo}" e digitado "${input.digitar}"`
      : `teria clicado em "${input.alvo}"`
    return ok('done', `[dry-run] ${teria}.`)
  }

  // --- 3. Confirmar --------------------------------------------------------
  await wait(VERIFY_SETTLE_MS)
  const after = await captureActiveWindow()
  if (!after) {
    return ok('unconfirmed', `Agi em "${input.alvo}", mas nao consegui capturar a tela depois para confirmar.`)
  }

  const verify = parseJsonReply<VerifyReply>(
    await askVisionOnce(
      after,
      PROMPT_VERIFY.replace('{EXPECTATIVA}', expectativa(input)),
      'O que aconteceu na tela depois da acao?'
    )
  )
  const observed = verify && typeof verify.observed === 'string' ? verify.observed : null
  if (!verify || verify.succeeded !== true) {
    return ok(
      'unconfirmed',
      `Agi em "${input.alvo}", mas nao consegui confirmar que funcionou.` + (observed ? ` O que vi depois: ${observed}` : '')
    )
  }

  const done = input.digitar
    ? `Cliquei em "${input.alvo}" e digitei "${input.digitar}".`
    : `Cliquei em "${input.alvo}".`
  return ok('done', done + (observed ? ` Confirmado: ${observed}` : ''))
}
