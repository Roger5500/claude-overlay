import { execFile } from 'node:child_process'

/**
 * Percepcao do que esta em foco no Linux/X11 — **apenas o titulo da janela ativa**.
 *
 * Nada de captura de tela: o titulo ja diz o app e, num navegador, a pagina
 * ("Ponteiros em C - YouTube — Mozilla Firefox"), que e o suficiente para as
 * perguntas do bichinho. Nenhum pixel e lido e nada sai da maquina: as falas
 * sao montadas localmente em `comments.ts`.
 *
 * Depende do `xdotool` (X11). Sem ele, a percepcao simplesmente desliga e o
 * mascote continua andando e falando coisas genericas.
 *
 * Extraido de `watcher.ts` quando o macOS ganhou implementacao propria
 * (`watcherMac.ts`) — `watcher.ts` virou um despachante que escolhe entre os
 * dois pela plataforma, mantendo a mesma interface para quem consome
 * (`index.ts`, `vision.ts`, `chatLocator.ts`, `chatSender.ts`).
 */

const POLL_MS = 20_000

let timer: NodeJS.Timeout | null = null
let available = true
let current: string | null = null
/** ID X11 da janela de `current` — ver `currentWindowId()`. */
let currentId: string | null = null
let onChange: ((title: string) => void) | null = null

function run(args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('xdotool', args, { timeout: 2000 }, (err, stdout) => {
      if (err) {
        // Falha comum e benigna: nenhuma janela ativa no momento.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') available = false
        resolve(null)
        return
      }
      const out = stdout.trim()
      resolve(out.length > 0 ? out : null)
    })
  })
}

/**
 * Le o ID e o titulo da janela ativa.
 *
 * Sao duas chamadas em vez do `getactivewindow getwindowname` encadeado de
 * antes porque o ID importa por si so: com ele da para agir sobre AQUELA
 * janela especifica depois (focar, medir, clicar), em vez de torcer para que
 * ela ainda seja a "ativa" no momento da acao — que e justamente o que nao
 * acontece quando o usuario esta digitando no painel do overlay.
 */
async function readActiveWindow(): Promise<{ id: string; title: string } | null> {
  const id = await run(['getactivewindow'])
  if (!id) return null
  const title = await run(['getwindowname', id])
  if (!title) return null
  return { id, title }
}

async function poll(): Promise<void> {
  if (!available) return
  const active = await readActiveWindow()
  if (!active) return
  // Ignora a propria janela do overlay.
  if (active.title === 'Claude Overlay') return
  // O ID e reatribuido mesmo quando o titulo nao mudou: a mesma janela pode
  // manter o titulo e, ainda assim, ser uma instancia nova (aba reaberta,
  // app reiniciado), e agir sobre um ID morto falharia em silencio.
  currentId = active.id
  if (active.title === current) return
  current = active.title
  onChange?.(active.title)
}

export function startWatcher(cb: (title: string) => void): void {
  if (timer) return
  onChange = cb
  void poll()
  timer = setInterval(() => void poll(), POLL_MS)
}

export function stopWatcher(): void {
  if (timer) clearInterval(timer)
  timer = null
  onChange = null
}

export function currentTitle(): string | null {
  return current
}

/**
 * ID X11 da ultima janela real em foco (nunca a do overlay).
 *
 * E o que permite agir sobre a janela certa mesmo com o painel do overlay
 * em foco: `xdotool getactivewindow` devolveria o proprio overlay nesse
 * momento, e um clique calculado sobre a geometria dele cairia no lugar
 * errado. Ver `activateAndClickAtRatio` em `xdo.ts`.
 */
export function currentWindowId(): string | null {
  return currentId
}

/**
 * Rele o titulo (e o ID) agora, sem esperar o proximo poll.
 *
 * Usado logo antes de capturar a tela: com `POLL_MS` de 20s, o titulo podia
 * estar velho e a captura acabaria mirando a janela errada.
 */
export async function refreshNow(): Promise<string | null> {
  await poll()
  return current
}

export function isWatcherAvailable(): boolean {
  return available
}
