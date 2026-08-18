import { execFile } from 'node:child_process'

/**
 * Percepcao do que esta em foco — **apenas o titulo da janela ativa**.
 *
 * Nada de captura de tela: o titulo ja diz o app e, num navegador, a pagina
 * ("Ponteiros em C - YouTube — Mozilla Firefox"), que e o suficiente para as
 * perguntas do bichinho. Nenhum pixel e lido e nada sai da maquina: as falas
 * sao montadas localmente em `comments.ts`.
 *
 * Depende do `xdotool` (X11). Sem ele, a percepcao simplesmente desliga e o
 * mascote continua andando e falando coisas genericas.
 */

const POLL_MS = 20_000

let timer: NodeJS.Timeout | null = null
let available = true
let current: string | null = null
let onChange: ((title: string) => void) | null = null

function readActiveTitle(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('xdotool', ['getactivewindow', 'getwindowname'], { timeout: 2000 }, (err, stdout) => {
      if (err) {
        // Falha comum e benigna: nenhuma janela ativa no momento.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') available = false
        resolve(null)
        return
      }
      const title = stdout.trim()
      resolve(title.length > 0 ? title : null)
    })
  })
}

async function poll(): Promise<void> {
  if (!available) return
  const title = await readActiveTitle()
  if (!title) return
  // Ignora a propria janela do overlay.
  if (title === 'Claude Overlay') return
  if (title === current) return
  current = title
  onChange?.(title)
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
 * Rele o titulo agora, sem esperar o proximo poll.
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
