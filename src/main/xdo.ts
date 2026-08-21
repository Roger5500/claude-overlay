import { execFile } from 'node:child_process'

/**
 * Camada fina sobre o `xdotool` — a unica forma de agir na tela (clicar,
 * digitar) que este app tem no X11.
 *
 * Usado hoje por `screenActor.ts` (a tool generica `agir_na_tela`).
 * `watcher.ts` continua com o proprio `execFile` porque so LE (titulo da
 * janela) e tem tratamento de ENOENT/`available` proprio, com outra
 * politica de falha.
 *
 * **Modo dry-run**: com `OVERLAY_SCREEN_DRY_RUN=1`, nenhuma acao de
 * mouse/teclado acontece de verdade — cada uma so aparece no console com as
 * coordenadas/texto que teria usado. E o que permite exercitar a logica de
 * decisao de `agir_na_tela` (achou o alvo com confianca? o efeito bateu com
 * o esperado?) contra uma tela real sem nenhum risco de clicar em algo
 * indevido.
 */

export const DRY_RUN = process.env['OVERLAY_SCREEN_DRY_RUN'] === '1'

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
 * coordenada como fracao DELE, e nao da janela alvo, ja foi causa real de um
 * clique falhar em silencio.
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

/** Digita uma unica linha (sem quebras). */
export async function typeLine(text: string): Promise<boolean> {
  if (text.length === 0) return true
  const result = await xdoAct(
    ['type', '--clearmodifiers', '--delay', '15', text],
    `digitar ${JSON.stringify(text.slice(0, 60))}${text.length > 60 ? '…' : ''}`
  )
  return result.ok
}

/** Espera `ms`. Existe para os pontos em que a tela precisa renderizar antes da proxima captura. */
export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
