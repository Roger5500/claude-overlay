import type { CapturedImage } from '../shared/ipc.js'
import { askVisionOnce, parseJsonReply } from './haikuGlance.js'

/**
 * "Onde esta X nesta captura?" — a metade de localizacao do padrao de
 * `screenActor.ts#actOnScreen`, extraida para `chatLocator.ts` poder
 * reusar o MESMO jeito de achar um elemento por descricao, em vez de um
 * segundo lugar com coordenada fixa "no chute".
 *
 * Foi exatamente uma coordenada fixa (`SEARCH_ICON_X_RATIO`/`Y_RATIO`, em
 * `chatLocator.ts`) que causou uma falha real: numa janela de navegador com
 * barra de favoritos, o clique caia fora da caixa de busca do WhatsApp Web,
 * e a busca nunca era digitada. Localizar por visao, a cada chamada, se
 * adapta ao layout de verdade em vez de assumir um.
 */

const DEFAULT_MIN_CONFIDENCE = 0.7

const PROMPT_LOCATE = `Voce esta olhando a captura de uma janela. Preciso saber onde fica: "{ALVO}".
Responda SOMENTE com um JSON compacto, sem markdown e sem cercas de codigo:
{"found":<bool>,"confidence":<numero de 0 a 1>,"xRatio":<numero de 0 a 1 ou null>,"yRatio":<numero de 0 a 1 ou null>,"description":"<o que voce ve nesse ponto>"}

xRatio/yRatio sao a posicao do CENTRO do alvo como fracao da largura/altura da janela (0=esquerda/topo, 1=direita/baixo).
Se nao tiver certeza razoavel de qual elemento e esse, found deve ser false e confidence baixo — e melhor recusar do que apontar um lugar errado.

Se a janela for um navegador mostrando um site/app, cuidado para nao confundir elementos do
NAVEGADOR (barra de enderecos/URL, abas, barra de favoritos, botoes de voltar/avancar) com
elementos DENTRO da pagina — a menos que o alvo pedido seja explicitamente algo do navegador,
o alvo esta quase sempre dentro do conteudo da pagina, nao na moldura do navegador.`

interface LocateReply {
  found?: unknown
  confidence?: unknown
  xRatio?: unknown
  yRatio?: unknown
  description?: unknown
}

export interface LocatedPoint {
  found: true
  xRatio: number
  yRatio: number
  confidence: number
  description: string | null
}

export interface LocateMiss {
  found: false
  /** `null` quando a leitura em si falhou (nem JSON valido veio). */
  reason: 'not-found' | 'low-confidence' | 'unreadable'
  description: string | null
}

export type LocateResult = LocatedPoint | LocateMiss

/**
 * Pergunta ao modelo de visao onde fica `alvo` em `image`, descrito em
 * linguagem natural. Nunca lanca — falha de leitura vira `LocateMiss` como
 * qualquer outro "nao achei", pra quem chama nao precisar de try/catch.
 */
export async function locateOnScreen(
  image: CapturedImage,
  alvo: string,
  minConfidence: number = DEFAULT_MIN_CONFIDENCE
): Promise<LocateResult> {
  const reply = parseJsonReply<LocateReply>(
    await askVisionOnce(image, PROMPT_LOCATE.replace('{ALVO}', alvo), `Onde esta, nesta tela: ${alvo}?`)
  )
  if (!reply) {
    return { found: false, reason: 'unreadable', description: null }
  }

  const confidence = typeof reply.confidence === 'number' ? reply.confidence : 0
  const xRatio = typeof reply.xRatio === 'number' ? reply.xRatio : null
  const yRatio = typeof reply.yRatio === 'number' ? reply.yRatio : null
  const description = typeof reply.description === 'string' ? reply.description : null

  if (reply.found !== true || xRatio === null || yRatio === null) {
    return { found: false, reason: 'not-found', description }
  }
  if (confidence < minConfidence) {
    return { found: false, reason: 'low-confidence', description }
  }
  return { found: true, xRatio, yRatio, confidence, description }
}
