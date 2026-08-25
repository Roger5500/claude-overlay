import { execFile } from 'node:child_process'

/**
 * Camada fina sobre o `xdotool` — a unica forma de agir na tela (clicar,
 * digitar) que este app tem no X11.
 *
 * Extraido de `chatSender.ts` quando `chatLocator.ts` passou a precisar das
 * mesmas primitivas (clicar, digitar, ler geometria da janela): duplicar
 * isso nos dois arquivos deixaria dois lugares para corrigir a cada bug de
 * automacao. `watcher.ts` continua com o proprio `execFile` porque so LE
 * (titulo da janela) e tem tratamento de ENOENT/`available` proprio, com
 * outra politica de falha.
 *
 * **Modo dry-run**: com `OVERLAY_WHATSAPP_DRY_RUN=1`, nenhuma acao de
 * mouse/teclado acontece de verdade — cada uma so aparece no console com as
 * coordenadas/texto que teria usado. E o que permite exercitar toda a logica
 * de decisao (achou o contato? e grupo? ambiguo?) contra uma tela real sem
 * nenhum risco de mandar mensagem para alguem por engano.
 */

export const DRY_RUN = process.env['OVERLAY_WHATSAPP_DRY_RUN'] === '1'

export interface WindowGeometry {
  x: number
  y: number
  width: number
  height: number
}

export interface XdoResult {
  ok: boolean
  stdout: string
  /** True quando o proprio binario `xdotool` nao existe na maquina. */
  missing: boolean
}

/** Executa `xdotool` com os argumentos dados. Nunca lanca: falha vira `ok:false`. */
export function xdo(args: string[]): Promise<XdoResult> {
  return new Promise((resolve) => {
    execFile('xdotool', args, { timeout: 5000 }, (err, stdout) => {
      const missing = !!err && (err as NodeJS.ErrnoException).code === 'ENOENT'
      resolve({ ok: !err, stdout: stdout?.toString() ?? '', missing })
    })
  })
}

/** Uma acao que MUDA a tela (clique/tecla/digitacao) — respeita o dry-run. */
async function xdoAct(args: string[], describe: string): Promise<XdoResult> {
  if (DRY_RUN) {
    console.log(`[dry-run] ${describe} :: xdotool ${args.join(' ')}`)
    return { ok: true, stdout: '', missing: false }
  }
  return xdo(args)
}

/** `xdotool` esta instalado? Uma leitura barata, usada como pre-condicao. */
export async function isXdotoolAvailable(): Promise<boolean> {
  const result = await xdo(['getactivewindow'])
  return !result.missing
}

/**
 * Geometria de UMA janela especifica, pelo ID X11.
 *
 * Sempre releia isto imediatamente antes de cada clique, nunca reaproveite
 * uma leitura anterior: entre uma verificacao por visao e o clique seguinte
 * o usuario pode ter movido/redimensionado a janela, e uma coordenada
 * calculada sobre a geometria velha cairia no lugar errado da tela.
 *
 * Recebe o ID em vez de usar "a janela ativa" de proposito. Quando o usuario
 * esta digitando no painel, a janela ativa E o overlay — calcular a
 * coordenada como fracao DELE, e nao da janela do WhatsApp, foi uma das duas
 * causas de o envio falhar em silencio (ver o comentario em `chatSender.ts`).
 */
export async function windowGeometry(windowId: string): Promise<WindowGeometry | null> {
  const geo = await xdo(['getwindowgeometry', '--shell', windowId])
  if (!geo.ok) return null

  const fields = new Map(
    geo.stdout
      .split('\n')
      .map((line) => line.split('=') as [string, string])
      .filter((pair) => pair.length === 2)
  )
  const x = Number(fields.get('X'))
  const y = Number(fields.get('Y'))
  const width = Number(fields.get('WIDTH'))
  const height = Number(fields.get('HEIGHT'))
  if ([x, y, width, height].some((n) => Number.isNaN(n))) return null
  return { x, y, width, height }
}

/**
 * Foca a janela `windowId` e clica num ponto dado por FRACAO dela (0..1).
 *
 * O `windowactivate --sync` no inicio nao e decorativo: sem ele, o clique
 * pode cair sobre qualquer janela que esteja por cima naquele ponto da tela
 * (o painel do overlay, um navegador, um popup), e o `xdotool` reportaria
 * sucesso do mesmo jeito — o comando rodou, so nao fez o que se queria. Com
 * o activate, a janela alvo vem para frente antes, e a coordenada calculada
 * sobre a geometria dela passa a valer.
 *
 * Nao dispensa o `withClickThrough()` de `window.ts` para o caso do overlay:
 * a janela dele e `alwaysOnTop` no nivel `screen-saver`, e continua por cima
 * mesmo depois do activate de outra janela.
 */
export async function activateAndClickAtRatio(
  windowId: string,
  xRatio: number,
  yRatio: number,
  describe: string
): Promise<boolean> {
  const activated = await xdoAct(['windowactivate', '--sync', windowId], `focar janela ${windowId}`)
  if (!activated.ok) return false

  const geometry = await windowGeometry(windowId)
  if (!geometry) return false
  const x = Math.round(geometry.x + geometry.width * xRatio)
  const y = Math.round(geometry.y + geometry.height * yRatio)
  const result = await xdoAct(['mousemove', String(x), String(y), 'click', '1'], `${describe} em (${x},${y})`)
  return result.ok
}

export async function pressKey(key: string, describe = `tecla ${key}`): Promise<boolean> {
  const result = await xdoAct(['key', key], describe)
  return result.ok
}

/** Digita uma unica linha (sem quebras). Para texto multi-linha use `typeMultiline`. */
export async function typeLine(text: string): Promise<boolean> {
  if (text.length === 0) return true
  const result = await xdoAct(
    ['type', '--clearmodifiers', '--delay', '15', text],
    `digitar ${JSON.stringify(text.slice(0, 60))}${text.length > 60 ? '…' : ''}`
  )
  return result.ok
}

/**
 * Digita `text` tratando quebra de linha como Shift+Return em vez de Return
 * puro.
 *
 * Isto importa por causa de `withSignature` (`shared/signature.ts`): toda
 * mensagem enviada ganha a "carinha" do mascote numa linha separada, depois
 * de uma linha em branco — e a propria mensagem do usuario tambem pode ter
 * quebras de linha. No WhatsApp Web — como na maioria dos apps de chat —
 * Return sozinho ENVIA a mensagem, e so Shift+Return insere quebra de linha
 * dentro da mesma mensagem. Se a string fosse passada inteira para `xdotool
 * type` (que nao interpreta `\n` como tecla de forma confiavel entre
 * versoes), a mensagem sairia cortada no meio.
 */
export async function typeMultiline(text: string): Promise<boolean> {
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (!(await typeLine(lines[i]!))) return false
    if (i < lines.length - 1) {
      if (!(await pressKey('shift+Return', 'quebra de linha (shift+Return)'))) return false
    }
  }
  return true
}

/** Espera `ms`. Existe para os pontos em que a UI do WhatsApp Web precisa renderizar antes da proxima captura. */
export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Pequena variacao aleatoria (`base` +/- ate `jitter`), para os intervalos
 * entre acoes nao ficarem com cadencia identica de robo.
 */
export function jittered(base: number, jitter: number): number {
  return base + Math.floor(Math.random() * jitter)
}
