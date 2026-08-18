import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { getFlowLog, getUnderstanding, isFocusing, startFocus, stopFocus } from './observer.js'

/**
 * Ferramentas que o proprio Claude chama durante a conversa.
 *
 * E o que faz o "veja esse fluxo" funcionar por fala, sem botao: o usuario
 * pede em portugues, o modelo entende a intencao e chama `observar_fluxo`.
 * Um botao exigiria o usuario saber que ele existe; a ferramenta deixa a
 * linguagem natural ser a interface.
 */

function text(body: string): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text' as const, text: body }] }
}

function formatObservations(): string {
  const log = getFlowLog()
  if (log.length === 0) return 'Nenhuma observacao registrada ainda.'
  const t0 = log[0]!.at
  return log
    .map((o, i) => {
      const seconds = Math.round((o.at - t0) / 1000)
      const extra = o.notable ? ` (notou: ${o.notable})` : ''
      return `${i + 1}. [+${seconds}s] ${o.doing}${extra}`
    })
    .join('\n')
}

export const overlayTools = createSdkMcpServer({
  name: 'overlay',
  version: '1.0.0',
  instructions:
    'Ferramentas do Claude Overlay, que roda como um mascote na tela do usuario e ' +
    'consegue observar a janela ativa dele. Use `observar_fluxo` quando o usuario ' +
    'pedir para voce acompanhar, ver ou entender algo que ele vai fazer na tela ' +
    '(ex.: "veja esse fluxo", "acompanha o que eu vou fazer"). Depois use ' +
    '`ler_observacoes` para saber o que aconteceu.',
  tools: [
    tool(
      'observar_fluxo',
      'Passa a observar a tela do usuario de perto por alguns minutos, registrando passo a passo o que ele faz. Use quando ele pedir para voce acompanhar ou entender um fluxo que ele vai demonstrar.',
      { minutos: z.number().min(1).max(10).describe('Por quantos minutos acompanhar (1 a 10)') },
      async ({ minutos }) => {
        const { minutes } = startFocus(minutos)
        // O aviso de nao esperar e literal porque, sem ele, o modelo tentou
        // rodar `sleep 125` no Bash para "aguardar a janela de observacao" —
        // gasto inutil e turno travado a toa.
        return text(
          `Modo foco ligado por ${minutes} minuto(s). A observacao roda sozinha em segundo plano.\n\n` +
            `NAO espere e NAO use Bash/sleep para aguardar. Apenas avise o usuario que voce esta ` +
            `acompanhando, peca para ele fazer o fluxo e ENCERRE seu turno. ` +
            `Quando ele disser que terminou, chame \`ler_observacoes\`.`
        )
      }
    ),
    tool(
      'parar_observacao',
      'Encerra o modo foco antes do tempo, voltando a observacao de fundo.',
      {},
      async () => {
        stopFocus()
        return text('Modo foco encerrado. Voltei a observacao de fundo.')
      }
    ),
    tool(
      'ler_observacoes',
      'Le o passo a passo que foi registrado durante o modo foco, para explicar ou agir sobre o que o usuario fez.',
      {},
      async () =>
        text(
          `${isFocusing() ? '(ainda observando)' : '(observacao encerrada)'}\n\n` +
            `Passo a passo:\n${formatObservations()}`
        )
    ),
    tool(
      'o_que_estou_fazendo',
      'Consulta a ultima leitura do observador sobre o que o usuario esta fazendo agora, sem tirar uma captura nova.',
      {},
      async () => {
        const current = getUnderstanding()
        if (!current) return text('Ainda nao tenho leitura nenhuma — o observador pode estar desligado.')
        const age = Math.round((Date.now() - current.at) / 1000)
        return text(
          `Ha ${age}s: ${current.doing}` + (current.notable ? `\nNotou: ${current.notable}` : '')
        )
      }
    )
  ]
})
