import { query } from '@anthropic-ai/claude-agent-sdk'
import { homedir } from 'node:os'
import type { CapturedImage } from '../shared/ipc.js'
import { noteRateLimit as noteSpendLimit } from './spendGate.js'

/**
 * Uma pergunta so, com uma imagem, ao modelo barato de visao.
 *
 * Extraido de `observer.ts#glance()` quando `chatLocator.ts` passou a
 * precisar do mesmo padrao em tres pontos da navegacao (que tela e essa? o
 * que a busca retornou? abriu quem eu queria?). Sem esta extracao seriam
 * quatro copias do mesmo `query()`, e a primeira divergencia entre elas
 * (alguem esquecer `thinking: disabled`, ou o `canUseTool` de negacao)
 * passaria despercebida.
 *
 * Tres decisoes ficam garantidas aqui, para todos os chamadores:
 *
 * - **`thinking: disabled`** — medido no observador: cortou a latencia de
 *   11s para 7s e os tokens de saida de 468 para 106, com a mesma qualidade
 *   para uma resposta curta e estruturada.
 * - **`canUseTool` sempre nega** — este caminho olha e responde, nunca age
 *   na maquina. Quem age e o `xdo.ts`, com coordenadas decididas por codigo.
 * - **`rate_limit_event` sempre repassado ao portao de gasto** — estas
 *   chamadas batem no mesmo limite do chat, as vezes antes dele.
 */

/** Modelo das olhadas. Barato e rapido; o chat do painel segue no modelo normal. */
export const GLANCE_MODEL = 'claude-haiku-4-5-20251001'

export interface VisionCallbacks {
  /** Chamado a cada `rate_limit_event`, para quem quiser guardar `utilization` local. */
  onRateLimit?: (info: {
    status?: string
    utilization?: number
    resetsAt?: number
    isUsingOverage?: boolean
    overageInUse?: boolean
  }) => void
}

/**
 * Manda `image` + `userText` ao Haiku sob `systemPrompt` e devolve o texto
 * cru da resposta (ou `null` se a chamada falhou). O parsing do JSON fica
 * com quem chamou, que conhece o formato que pediu.
 */
export async function askVisionOnce(
  image: CapturedImage,
  systemPrompt: string,
  userText: string,
  callbacks: VisionCallbacks = {}
): Promise<string | null> {
  async function* input(): AsyncGenerator<never, void, unknown> {
    yield {
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'base64', media_type: image.mediaType, data: image.base64 }
          },
          { type: 'text', text: userText }
        ]
      },
      parent_tool_use_id: null,
      session_id: ''
    } as never
  }

  let text = ''
  try {
    for await (const m of query({
      prompt: input(),
      options: {
        model: GLANCE_MODEL,
        systemPrompt,
        cwd: homedir(),
        maxTurns: 1,
        thinking: { type: 'disabled' },
        canUseTool: async () => ({ behavior: 'deny' as const, message: 'olhada so observa' })
      }
    })) {
      if (m.type === 'rate_limit_event') {
        // Repassa ao portao de gasto global e, opcionalmente, a quem chamou
        // (o observador guarda `utilization` para frear o proprio ritmo).
        noteSpendLimit(m.rate_limit_info)
        callbacks.onRateLimit?.(m.rate_limit_info)
      }
      if (m.type === 'assistant') {
        for (const block of m.message.content ?? []) {
          if (block.type === 'text') text += block.text
        }
      }
      if (m.type === 'result') break
    }
  } catch (err) {
    console.warn('[vision] olhada falhou:', err)
    return null
  }

  return text
}

/**
 * Parseia a resposta do Haiku como JSON, tolerando as cercas de codigo que
 * ele costuma acrescentar mesmo quando o prompt pede para nao. Devolve
 * `null` em vez de lancar — resposta malformada de um modelo e uma falha
 * esperada, nao excepcional.
 */
export function parseJsonReply<T>(raw: string | null): T | null {
  if (!raw) return null
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/, '')
    .trim()
  try {
    return JSON.parse(cleaned) as T
  } catch {
    return null
  }
}
