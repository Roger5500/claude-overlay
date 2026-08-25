/**
 * Percepcao do que esta em foco (titulo da janela ativa) — despachante fino
 * por plataforma.
 *
 * A implementacao de verdade mora em `watcherLinux.ts` (xdotool/X11, a
 * original) e `watcherMac.ts` (get-windows, nova). As duas expoem a mesma
 * interface, entao ninguem que consome este modulo (`index.ts`, `vision.ts`,
 * `chatLocator.ts`, `chatSender.ts`) precisa saber qual esta rodando.
 *
 * Windows nao tem implementacao ainda: cai no modulo Linux, que so falha
 * (xdotool nao existe la) e desliga a percepcao com o mesmo aviso que um
 * Linux sem xdotool instalado — nao trava o app.
 */
import * as linux from './watcherLinux.js'
import * as mac from './watcherMac.js'

const impl = process.platform === 'darwin' ? mac : linux

export const startWatcher = impl.startWatcher
export const stopWatcher = impl.stopWatcher
export const currentTitle = impl.currentTitle
export const currentWindowId = impl.currentWindowId
export const refreshNow = impl.refreshNow
export const isWatcherAvailable = impl.isWatcherAvailable
