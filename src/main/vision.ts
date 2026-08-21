import { desktopCapturer, screen } from 'electron'
import type { DesktopCapturerSource } from 'electron'
import type { CapturedImage } from '../shared/ipc.js'
import { currentWindowId, refreshNow } from './watcher.js'

/**
 * Captura de tela, para o mascote poder ver o que voce esta fazendo.
 *
 * Regras que moldam este arquivo:
 * - **Por padrao, so a janela ativa**, nunca o monitor inteiro. Se nao der
 *   para achar a janela, a mensagem vai sem imagem — jamais cair para a tela
 *   toda sem pedido explicito.
 * - **Tela cheia e excecao deliberada, sob demanda.** `captureFullScreen()`
 *   existe para quando o pedido exige ver algo fora da janela em foco (outro
 *   monitor, outra janela) — so e chamada quando o proprio agente decide
 *   (`ver_tela` com `tela_cheia:true` em `tools.ts`), nunca automaticamente.
 * - **Nada em disco.** O JPEG vive em memoria ate virar a chamada do agente.
 * - So roda sob pedido: mensagem do painel com o botao-olho ligado, ou a
 *   tool `ver_tela` chamada pelo proprio modelo. Nao existe captura
 *   periodica em lugar nenhum (o observador em `observer.ts` usa a mesma
 *   `captureActiveWindow`, mas so dispara com mudanca de tela detectada).
 */

/** Tamanho pedido ao capturador; o Electron preserva a proporcao dentro desta caixa. */
const THUMB = { width: 1280, height: 800 }
/** Largura maxima enviada. Imagem menor = menos token = mais barato. */
const MAX_WIDTH = 1024
const JPEG_QUALITY = 70

/**
 * Fotografa a janela em foco.
 *
 * O alvo vem de `watcher.refreshNow()`, e nao do foco do momento, por um
 * motivo concreto: quando voce digita no painel, a janela em foco e o proprio
 * overlay. O watcher ja ignora `'Claude Overlay'`, entao o titulo que ele
 * guarda e o da ultima janela de verdade que voce usou — que e justamente o
 * que interessa fotografar.
 */
/** Lado da miniatura usada so para detectar mudanca. Minusculo de proposito. */
const DIFF_SIZE = 48

/**
 * Acha a fonte de captura da janela alvo — por ID primeiro, titulo depois.
 *
 * O ID e a via confiavel: verificado nesta plataforma, `desktopCapturer`
 * nomeia as fontes de janela como `window:<id X11 em decimal>:<indice>`, o
 * mesmo numero que o `xdotool getactivewindow` devolve. Casar por titulo era
 * a unica via antes, e ela quebra justamente no WhatsApp Web: o titulo
 * carrega o contador de nao-lidas ("(3) WhatsApp - Chromium") e muda sozinho
 * a cada mensagem que chega. Um titulo guardado ha segundos ja nao casa com
 * nada, `find` devolve `undefined`, e a captura falha sem motivo aparente —
 * foi assim que um envio abortou dizendo "nao consegui capturar a janela".
 *
 * O titulo fica como plano B para quando nao ha ID (watcher indisponivel).
 */
function findWindowSource(sources: DesktopCapturerSource[], title: string): DesktopCapturerSource | undefined {
  const id = currentWindowId()
  if (id) {
    const byId = sources.find((s) => s.id.startsWith(`window:${id}:`))
    if (byId) return byId
  }
  return sources.find((s) => s.name === title)
}

/**
 * Miniatura crua da janela ativa, para comparar com a anterior.
 *
 * E o que segura o custo do observador: comparar dois bitmaps de 48x48
 * localmente e de graca, e so vale gastar uma chamada de LLM quando a tela
 * mudou de verdade.
 */
export async function captureActiveWindowThumb(): Promise<Buffer | null> {
  const title = await refreshNow()
  if (!title) return null
  try {
    const sources = await desktopCapturer.getSources({
      types: ['window'],
      thumbnailSize: { width: DIFF_SIZE, height: DIFF_SIZE }
    })
    const source = findWindowSource(sources, title)
    if (!source || source.thumbnail.isEmpty()) return null
    return source.thumbnail.toBitmap()
  } catch {
    return null
  }
}

/**
 * Diferenca media entre duas miniaturas, de 0 (identicas) a 1.
 * Buffers de tamanhos diferentes contam como mudanca total.
 */
export function thumbDifference(a: Buffer | null, b: Buffer | null): number {
  if (!a || !b || a.length !== b.length || a.length === 0) return 1
  let total = 0
  for (let i = 0; i < a.length; i++) total += Math.abs(a[i]! - b[i]!)
  return total / (a.length * 255)
}

/**
 * Frase de enquadramento que acompanha toda imagem ao vivo enviada ao
 * modelo principal (Sonnet) — seja anexada a uma mensagem do painel
 * (`agent.ts#send`), seja devolvida pela tool `ver_tela` (`tools.ts`).
 *
 * Existe extraida aqui porque sem ela, medido na pratica, o modelo responde
 * com ressalva ("nao estou vendo sua tela, so uma imagem anexada") — e as
 * duas chamadas precisam dizer exatamente a mesma coisa, ou o
 * comportamento diverge dependendo de qual caminho trouxe a imagem.
 *
 * `origin` descreve de onde veio a captura, ex.: `janela ativa ("VS
 * Code")` ou `tela cheia (monitor 1)`.
 */
export function liveImageFraming(origin: string): string {
  return (
    `Esta imagem e uma captura ao vivo da ${origin}, tirada neste instante. ` +
    `Trate-a como "o que o usuario esta vendo agora" e responda com naturalidade ` +
    `sobre ela, sem ressalvas sobre nao ter acesso a tela.`
  )
}

/**
 * Qual monitor capturar quando tela cheia e pedida.
 *
 * `getCursorScreenPoint()` e a melhor aproximacao de "onde o usuario esta
 * olhando agora" que o Electron oferece sem depender de foco de janela —
 * foco, com o painel aberto, seria o proprio overlay, o mesmo problema que
 * motivou `currentWindowId()` em vez de "janela em foco" logo acima.
 */
function targetDisplay(): Electron.Display {
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
}

/**
 * Fotografa o monitor inteiro — excecao deliberada a "so a janela ativa",
 * ver o comentario no topo do arquivo. So deve ser chamada sob pedido
 * explicito do agente (`ver_tela` com `tela_cheia:true`), nunca sozinha.
 */
export async function captureFullScreen(): Promise<CapturedImage | null> {
  try {
    const display = targetDisplay()
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: THUMB
    })
    if (sources.length === 0) return null

    // Casa pelo display_id do monitor sob o cursor; com um monitor so, ou se
    // o id nao bater por algum motivo, cai no primeiro em vez de falhar.
    const source = sources.find((s) => s.display_id === String(display.id)) ?? sources[0]!
    if (source.thumbnail.isEmpty()) return null

    let image = source.thumbnail
    const { width } = image.getSize()
    if (width > MAX_WIDTH) {
      image = image.resize({ width: MAX_WIDTH })
    }

    return {
      base64: image.toJPEG(JPEG_QUALITY).toString('base64'),
      mediaType: 'image/jpeg',
      windowTitle: `tela cheia (monitor ${display.id})`
    }
  } catch (err) {
    console.warn('Nao foi possivel capturar a tela cheia:', err)
    return null
  }
}

export async function captureActiveWindow(): Promise<CapturedImage | null> {
  const title = await refreshNow()
  if (!title) return null

  try {
    const sources = await desktopCapturer.getSources({
      types: ['window'],
      thumbnailSize: THUMB
    })

    const source = findWindowSource(sources, title)
    if (!source || source.thumbnail.isEmpty()) return null

    let image = source.thumbnail
    const { width } = image.getSize()
    if (width > MAX_WIDTH) {
      image = image.resize({ width: MAX_WIDTH })
    }

    return {
      base64: image.toJPEG(JPEG_QUALITY).toString('base64'),
      mediaType: 'image/jpeg',
      windowTitle: title
    }
  } catch (err) {
    // Falha de captura nunca deve derrubar o envio da mensagem.
    console.warn('Nao foi possivel capturar a janela ativa:', err)
    return null
  }
}
