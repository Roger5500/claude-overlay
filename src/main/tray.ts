import { app, Menu, nativeImage, Tray } from 'electron'
import { mascotShapeRects } from '../shared/mascot.js'
import { syncAutostart } from './autostart.js'
import { isPaused, setPaused } from './creature.js'
import { setObserving } from './observer.js'
import {
  getAutostart,
  getObserving,
  getQuiet,
  setAutostartPref,
  setObservingPref,
  setPausedPref,
  setQuietPref
} from './store.js'
import { togglePanel, toggleVisibility } from './window.js'

let tray: Tray | null = null

/**
 * Icone 16x16 desenhado em memoria a partir da mesma silhueta do mascote,
 * para o MVP nao depender de um arquivo de asset no bundle.
 */
function trayIcon(): Electron.NativeImage {
  const size = 16
  const buf = Buffer.alloc(size * size * 4)

  for (const r of mascotShapeRects(size)) {
    for (let y = r.y; y < r.y + r.height; y++) {
      for (let x = r.x; x < r.x + r.width; x++) {
        if (x < 0 || y < 0 || x >= size || y >= size) continue
        const i = (y * size + x) * 4
        // Buffer de bitmap do Electron e BGRA.
        buf[i] = 0x57
        buf[i + 1] = 0x77
        buf[i + 2] = 0xd9
        buf[i + 3] = 0xff
      }
    }
  }

  return nativeImage.createFromBuffer(buf, { width: size, height: size })
}

function buildMenu(): Electron.Menu {
  return Menu.buildFromTemplate([
    { label: 'Abrir/fechar painel', click: () => togglePanel() },
    { label: 'Mostrar/ocultar mascote', click: () => toggleVisibility() },
    { type: 'separator' },
    {
      label: 'Deixar quieto no lugar',
      type: 'checkbox',
      checked: isPaused(),
      click: (item) => {
        setPaused(item.checked)
        setPausedPref(item.checked)
      }
    },
    {
      label: 'Sem comentários',
      type: 'checkbox',
      checked: getQuiet(),
      click: (item) => setQuietPref(item.checked)
    },
    { type: 'separator' },
    {
      label: 'Observar o que eu faço',
      type: 'checkbox',
      checked: getObserving(),
      click: (item) => {
        setObservingPref(item.checked)
        setObserving(item.checked)
      }
    },
    { type: 'separator' },
    {
      label: 'Iniciar com o sistema',
      type: 'checkbox',
      checked: getAutostart(),
      click: (item) => {
        setAutostartPref(item.checked)
        syncAutostart(item.checked)
      }
    },
    { label: 'Sair', click: () => app.quit() }
  ])
}

export function createTray(): Tray {
  tray = new Tray(trayIcon())
  tray.setToolTip('Claude Overlay')
  tray.setContextMenu(buildMenu())

  // Sem handler de 'click': no Linux o evento de clique da tray nao e
  // suportado de forma consistente entre desktops. O menu de contexto e o
  // caminho confiavel, e o atalho global cobre o acesso rapido.

  return tray
}

export function destroyTray(): void {
  tray?.destroy()
  tray = null
}
