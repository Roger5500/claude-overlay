import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { sendWhatsAppMessage } from './chatSender.js'
import { getFlowLog, getUnderstanding, isFocusing, readChatNow, startFocus, stopFocus } from './observer.js'
import { actOnScreen } from './screenActor.js'
import { canSpend } from './spendGate.js'
import { captureActiveWindow, captureFullScreen, liveImageFraming } from './vision.js'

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
    'consegue observar a janela ativa dele. Use `ver_tela` PROATIVAMENTE, antes de ' +
    'responder, sempre que entender a tela ajudaria a responder ou agir melhor — nao ' +
    'espere o usuario ligar o botao-olho nem pedir um print explicitamente; se voce ja ' +
    'tem uma imagem atual desta conversa (anexada na mensagem dele), nao precisa tirar ' +
    'outra. Use `observar_fluxo` quando o usuario ' +
    'pedir para voce acompanhar, ver ou entender algo que ele vai fazer na tela ' +
    '(ex.: "veja esse fluxo", "acompanha o que eu vou fazer"). Depois use ' +
    '`ler_observacoes` para saber o que aconteceu. Use `ler_conversa_agora` sempre ' +
    'que o usuario pedir para voce ler, ver ou responder uma conversa de chat ' +
    '(WhatsApp, Telegram, etc.) que ja esta aberta na tela dele AGORA — funciona na ' +
    'hora, mesmo sem nenhum aviso espontaneo ter aparecido, e mesmo com o observador ' +
    'desligado; NAO use `observar_fluxo` nem `ver_tela` para isso (aquele e para acompanhar ' +
    'um fluxo que vai acontecer, e `ver_tela` nao sabe ler conversa estruturada, so mostrar ' +
    'a imagem). Para responder alguem, use ' +
    '`enviar_mensagem_whatsapp`: ela abre a conversa do contato sozinha se precisar (por nome, ou ' +
    'por numero de telefone se a busca por nome nao achar ninguem), confere por visao que abriu a ' +
    'pessoa certa, e manda direto — sem card, entao o texto de `mensagem` tem que ser exatamente ' +
    'o combinado. GRUPOS estao fora do escopo deste app: nunca sao lidos nem respondidos, ' +
    'nem quando o usuario pede explicitamente. Use `agir_na_tela` quando o usuario pedir para ' +
    'voce clicar em algo ou preencher algo na tela dele, em QUALQUER app (nao so WhatsApp) — ' +
    'descreva o alvo o mais especifico possivel; ela mesma olha a tela antes de agir e recusa ' +
    'clicar se nao achar o alvo com confianca.',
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
      'ver_tela',
      'Tira uma captura de tela AGORA e devolve a imagem para voce mesmo interpretar, com o ' +
        'contexto desta conversa. Use sempre que responder ou agir depender de ver o que esta na ' +
        'tela do usuario e voce ainda nao tiver uma imagem atual (a mensagem dele nao veio com ' +
        'captura, ou a ultima que voce viu pode estar desatualizada). Por padrao captura so a ' +
        'janela ativa dele. Passe tela_cheia:true somente quando o pedido exigir ver algo FORA da ' +
        'janela em foco — outro monitor, outra janela, comparar duas coisas ao mesmo tempo. Isto e ' +
        'so para OLHAR: nao serve para embasar um clique de `agir_na_tela`, que so age na janela ativa.',
      {
        tela_cheia: z
          .boolean()
          .optional()
          .describe('true para capturar o monitor inteiro em vez de so a janela ativa. Default false.')
      },
      async ({ tela_cheia }) => {
        if (!canSpend()) {
          return text('Sem cota disponível agora para tirar uma captura de tela.')
        }
        const image = tela_cheia ? await captureFullScreen() : await captureActiveWindow()
        if (!image) {
          return text(
            tela_cheia
              ? 'Não consegui capturar a tela cheia agora.'
              : 'Não consegui capturar a janela ativa agora (pode não haver nenhuma identificada).'
          )
        }
        const origin = tela_cheia ? image.windowTitle : `janela ativa ("${image.windowTitle}")`
        return {
          content: [
            { type: 'image' as const, data: image.base64, mimeType: image.mediaType },
            { type: 'text' as const, text: `[${liveImageFraming(origin)}]` }
          ]
        }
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
      'Manda uma mensagem de texto para um contato no WhatsApp Web, em nome do usuario — direto, sem pedir ' +
        'confirmacao (o texto de `mensagem` tem que ser exatamente o combinado, porque nao ha mais nenhuma tela ' +
        'mostrando antes de sair). Se a conversa com esse contato ainda nao estiver aberta, a propria ferramenta ' +
        'procura pelo nome e abre — conferindo por uma olhada na tela que abriu a pessoa certa antes de digitar ' +
        'qualquer coisa. O WhatsApp Web precisa estar aberto na janela ativa. Nunca manda para GRUPO: se o nome ' +
        'corresponder a um grupo, a ferramenta recusa. Se o nome for ambiguo (varios contatos parecidos) ou a ' +
        'busca nao achar ninguem, ela recusa e devolve o que encontrou, para voce perguntar ao usuario qual e o ' +
        'certo — se ele responder com um numero de telefone (com DDD), chame a ferramenta de novo passando o ' +
        'numero em `contato` no lugar do nome: ela pula a busca e abre a conversa direto por esse numero. Sempre ' +
        'devolve uma explicacao do que aconteceu, inclusive quando nao envia.',
      {
        contato: z
          .string()
          .describe(
            'Nome do contato (uma pessoa, nunca um grupo) como aparece no WhatsApp do usuario, OU um numero de ' +
              'telefone com DDD (majoritariamente digitos) quando a busca por nome nao achou o contato'
          ),
        mensagem: z.string().min(1).describe('Texto exato da mensagem a enviar')
      },
      async ({ contato, mensagem }) => {
        const result = await sendWhatsAppMessage(contato, mensagem)
        return text(result.detail)
      }
    ),
    tool(
      'agir_na_tela',
      'Clica num elemento da tela (e opcionalmente digita algo depois), na janela ativa. Descreva o ' +
        'alvo em linguagem natural, o mais especifico possivel (ex.: "o botao azul Salvar no canto ' +
        'superior direito", nao so "Salvar"). A ferramenta olha a tela antes de agir e RECUSA clicar ' +
        'se nao achar o alvo com confianca — nunca clica as cegas. Depois de agir, ela olha de novo ' +
        'para confirmar que o efeito esperado aconteceu, e conta o resultado. So funciona na janela ' +
        'ativa (nao em outro monitor); se o alvo estiver fora dela, peca ao usuario para trazer a ' +
        'janela certa para frente, ou use `ver_tela` com tela_cheia para confirmar onde ele esta ' +
        'antes de orientar. Recusa por seguranca alvos que pareçam irreversíveis (excluir conta, ' +
        'confirmar pagamento, etc.) — nesses casos, peca para o usuario fazer na mao.',
      {
        alvo: z.string().min(1).describe('Descricao especifica do elemento a clicar, como aparece na tela'),
        digitar: z.string().optional().describe('Texto a digitar depois de clicar, se houver'),
        tecla_apos: z.string().optional().describe('Tecla a apertar depois de digitar (ou do clique), ex: "Return"')
      },
      async ({ alvo, digitar, tecla_apos }) => {
        const result = await actOnScreen({ alvo, digitar, teclaApos: tecla_apos })
        return text(result.detail)
      }
    )
  ]
})
