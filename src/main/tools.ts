import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { sendWhatsAppMessage } from './chatSender.js'
import { getFlowLog, getUnderstanding, isFocusing, readChatNow, startFocus, stopFocus } from './observer.js'
import { criarTarefaTrello } from './trello.js'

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
    '`ler_observacoes` para saber o que aconteceu. Use `ler_conversa_agora` sempre ' +
    'que o usuario pedir para voce ler, ver ou responder uma conversa de chat ' +
    '(WhatsApp, Telegram, etc.) que ja esta aberta na tela dele AGORA — funciona na ' +
    'hora, mesmo sem nenhum aviso espontaneo ter aparecido, e mesmo com o observador ' +
    'desligado; NAO use `observar_fluxo` para isso (aquele e para acompanhar um fluxo ' +
    'que vai acontecer, nao para ler algo que ja esta na tela). Para responder alguem, use ' +
    '`enviar_mensagem_whatsapp`: ela abre a conversa do contato sozinha se precisar, confere ' +
    'por visao que abriu a pessoa certa, e pede confirmacao do usuario na primeira mensagem ' +
    'para cada contato. GRUPOS estao fora do escopo deste app: nunca sao lidos nem respondidos, ' +
    'nem quando o usuario pede explicitamente. Use `criar_tarefa_trello` sempre que o usuario pedir ' +
    'para anotar, criar ou registrar uma tarefa no Trello — roda direto, sem pedir confirmacao ' +
    '(criar card e reversivel, diferente de mandar mensagem).',
  tools: [
    tool(
      'observar_fluxo',
      'Passa a observar a tela do usuario de perto por alguns minutos, registrando passo a passo o que ele faz. Use quando ele pedir para voce acompanhar ou entender um fluxo que ele vai demonstrar — nao para ler algo que ja esta na tela agora (isso e `ler_conversa_agora`).',
      {
        minutos: z
          .number()
          .min(1)
          .max(10)
          .optional()
          .describe('Por quantos minutos acompanhar (1 a 10). Omitido, usa 3.')
      },
      async ({ minutos }) => {
        const { minutes } = startFocus(minutos ?? 3)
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
        const chat = current.chat
        return text(
          `Ha ${age}s: ${current.doing}` +
            (current.notable ? `\nNotou: ${current.notable}` : '') +
            (chat
              ? `\nChat aberto (${chat.app}${chat.contact ? `, ${chat.contact}` : ''}): ` +
                `"${chat.lastMessage ?? '(sem resumo)'}"` +
                (chat.awaitingReply ? ' — parece esperar resposta' : '')
              : '')
        )
      }
    ),
    tool(
      'ler_conversa_agora',
      'Tira uma foto da tela NESTE INSTANTE e le a conversa de chat (WhatsApp, Telegram, Discord etc.) que ' +
        'estiver aberta — quem esta nela e a ultima mensagem visivel. Funciona a qualquer momento, sob pedido: ' +
        'nao depende do observador estar ligado, nem de nenhuma mensagem ter sido detectada sozinha antes. Use ' +
        'sempre que o usuario pedir para ler, ver ou responder uma conversa que ja esta na tela dele agora. ' +
        'Conversas em GRUPO nunca sao lidas: se o que estiver aberto for um grupo, esta ferramenta responde ' +
        'como se nao houvesse conversa nenhuma na tela.',
      {},
      async () => {
        const { observation, reason } = await readChatNow()
        if (!observation) return text(reason ?? 'Não consegui ler a tela agora.')
        if (!observation.chat) {
          return text(
            `A janela ativa não parece ser uma conversa de chat (o que vi: ${observation.doing}). ` +
              'Abra a conversa que você quer que eu leia e tente de novo.'
          )
        }
        const chat = observation.chat
        return text(
          `Conversa no ${chat.app}${chat.contact ? ` com ${chat.contact}` : ''}: ` +
            `"${chat.lastMessage ?? '(não consegui ler o conteúdo)'}"` +
            (chat.awaitingReply ? ' — parece esperar resposta.' : ' — não parece esperar resposta agora.')
        )
      }
    ),
    tool(
      'enviar_mensagem_whatsapp',
      'Manda uma mensagem de texto para um contato no WhatsApp Web, em nome do usuario. Se a conversa com esse ' +
        'contato ainda nao estiver aberta, a propria ferramenta procura pelo nome e abre — conferindo por uma ' +
        'olhada na tela que abriu a pessoa certa antes de digitar qualquer coisa. O WhatsApp Web precisa estar ' +
        'aberto na janela ativa. Nunca manda para GRUPO: se o nome corresponder a um grupo, a ferramenta recusa. ' +
        'Se o nome for ambiguo (varios contatos parecidos), ela tambem recusa e devolve os nomes encontrados, ' +
        'para voce perguntar ao usuario qual deles. Na primeira mensagem para cada contato o usuario confirma num ' +
        'card; depois disso, as proximas para o MESMO contato vao direto nesta conversa. Sempre devolve uma ' +
        'explicacao do que aconteceu, inclusive quando nao envia.',
      {
        contato: z
          .string()
          .describe('Nome do contato (uma pessoa, nunca um grupo), como aparece no WhatsApp do usuario'),
        mensagem: z.string().min(1).describe('Texto exato da mensagem a enviar')
      },
      async ({ contato, mensagem }) => {
        const result = await sendWhatsAppMessage(contato, mensagem)
        return text(result.detail)
      }
    ),
    tool(
      'criar_tarefa_trello',
      'Cria uma tarefa (card) no board do Trello do usuario, em segundo plano, sem pedir confirmacao — ' +
        'diferente do WhatsApp, um card criado e reversivel (da pra apagar depois). Use sempre que o ' +
        'usuario pedir para anotar, criar ou registrar uma tarefa no Trello. Pode anexar arquivo local ' +
        '(pelo caminho no disco) e/ou um link. Se ele nao disser a lista, cai na lista padrao do board; ' +
        'se ele disser um nome que nao bate com nenhuma lista, a ferramenta devolve as listas existentes ' +
        'para voce perguntar.',
      {
        titulo: z.string().min(1).describe('Titulo da tarefa/card'),
        descricao: z.string().optional().describe('Descricao opcional do card'),
        lista: z
          .string()
          .optional()
          .describe('Nome da lista do board onde criar o card. Omitido, usa a lista padrao.'),
        anexos: z
          .array(
            z.object({
              caminho: z.string().optional().describe('Caminho absoluto de um arquivo local para anexar'),
              link: z.string().optional().describe('URL para anexar como link no card')
            })
          )
          .optional()
          .describe('Arquivos locais e/ou links para anexar ao card')
      },
      async ({ titulo, descricao, lista, anexos }) => {
        const result = await criarTarefaTrello({ titulo, descricao, lista, anexos })
        return text(result.detail)
      }
    )
  ]
})
