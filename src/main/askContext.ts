import { randomUUID } from 'node:crypto'

/**
 * O contexto por tras de cada pergunta do balao.
 *
 * Existe para o "sim" valer alguma coisa: quando voce responde, o agente
 * recebe junto o que ele estava vendo e o que ele perguntou, em vez de voce
 * ter que reexplicar do zero uma situacao que ele mesmo observou.
 *
 * So memoria, nunca disco — some ao fechar o app, como as observacoes.
 */

export interface AskContext {
  /** O que ele entendeu que voce estava fazendo. */
  doing: string
  /** O detalhe que motivou a pergunta (erro na tela, travamento...). */
  notable: string | null
  question: string
}

const contexts = new Map<string, AskContext>()
/** Teto baixo: so a pergunta aberta importa, o resto e historico morto. */
const MAX_CONTEXTS = 10

export function rememberContext(context: AskContext): string {
  const id = randomUUID()
  contexts.set(id, context)
  while (contexts.size > MAX_CONTEXTS) {
    const oldest = contexts.keys().next().value
    if (oldest === undefined) break
    contexts.delete(oldest)
  }
  return id
}

/** Le e descarta: cada pergunta so e respondida uma vez. */
export function takeContext(id: string): AskContext | null {
  const found = contexts.get(id)
  if (!found) return null
  contexts.delete(id)
  return found
}
