/**
 * Percepcao do que esta em foco no macOS — **apenas o titulo da janela ativa**.
 *
 * Equivalente ao `watcherLinux.ts` (xdotool/X11), mas usando `get-windows`
 * (pacote npm, ex-`active-win`, do sindresorhus): no macOS ele funciona
 * lancando um binario Swift empacotado (`get-windows/main`) que fala com o
 * `CGWindowListCopyWindowInfo` do sistema — nao ha `xdotool` equivalente
 * aqui, entao esta e a peca nova que faltava para portar a percepcao.
 *
 * **Exige a permissao de Gravacao de Tela** (Ajustes do Sistema > Privacidade
 * e Seguranca > Gravacao de Tela), concedida ao binario `get-windows/main`
 * dentro de `node_modules`. Sem ela, toda chamada FALHA (o binario sai com
 * codigo != 0 e a mensagem "requires the screen recording permission") — ao
 * contrario do `xdotool` ausente, que so falha por nao existir; aqui o
 * binario existe e roda, so recusa por falta de permissao do SO. Tratamos os
 * dois do mesmo jeito: `available` vira falso e a percepcao desliga sem
 * derrubar o app, exatamente como a falta do `xdotool` no Linux — mas aqui
 * cada poll tenta de novo, porque a permissao pode ser concedida a qualquer
 * momento sem reiniciar o app (a proxima chamada ao binario ja enxerga a
 * concessao nova).
 *
 * `accessibilityPermission: false` desliga o pedido de Acessibilidade: essa
 * permissao so serve para o `get-windows` ler a URL de abas de navegador, que
 * este app nunca usa (o titulo da janela ja basta).
 */
import { activeWindow } from 'get-windows'

const POLL_MS = 20_000

let timer: NodeJS.Timeout | null = null
/** Reflete se a ULTIMA tentativa deu certo — pode virar true a qualquer poll, assim que a permissao for concedida. */
let available = true
/** True so na primeira falha, para o aviso no console nao repetir a cada poll. */
let warnedOnce = false
let current: string | null = null
/** CGWindowID da janela de `current`, como string — mesmo formato que `desktopCapturer` usa em `vision.ts`. */
let currentId: string | null = null
let onChange: ((title: string) => void) | null = null

async function readActiveWindow(): Promise<{ id: string; title: string } | null> {
  try {
    const win = await activeWindow({ accessibilityPermission: false, screenRecordingPermission: true })
    available = true
    if (!win || !win.title) return null
    return { id: String(win.id), title: win.title }
  } catch (err) {
    available = false
    if (!warnedOnce) {
      warnedOnce = true
      console.warn(
        '[watcherMac] Sem permissao de Gravacao de Tela — percepcao de janela desligada. ' +
          'Conceda em Ajustes do Sistema > Privacidade e Seguranca > Gravacao de Tela e tente de novo ' +
          `(o app continua nas outras funcoes). Detalhe: ${(err as Error).message}`
      )
    }
    return null
  }
}

async function poll(): Promise<void> {
  const active = await readActiveWindow()
  if (!active) return
  // Ignora a propria janela do overlay.
  if (active.title === 'Claude Overlay') return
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

/** CGWindowID (como string) da ultima janela real em foco — ver o comentario no topo do arquivo. */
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
