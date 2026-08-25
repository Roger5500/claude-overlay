import { app, Menu, nativeImage, Tray } from 'electron'
import { mascotShapeRects } from '../shared/mascot.js'
import { syncAutostart } from './autostart.js'
import { activateWhatsAppTab, ensureCdpChromium } from './cdp.js'
import { isPaused, setPaused } from './creature.js'
import { setObserving } from './observer.js'
import { isWaylandSession } from './session.js'
import {
  getAutostart,
  getObserving,
  getQuiet,
  setAutostartPref,
  setObservingPref,
  setPausedPref,
  setQuietPref
} from './store.js'
import { decide, getSpendGate } from './spendGate.js'
import { getCachedUsage, summarizeForTray } from './usage.js'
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

/**
 * O portao de gasto no menu, quando ha o que decidir.
 *
 * Existe porque o painel pode estar fechado justamente quando o plano
 * estoura — e nesse estado o app parou de enviar tudo. Sem uma saida aqui,
 * voce so descobriria abrindo o painel e estranhando o silencio.
 */
function spendGateItems(): Electron.MenuItemConstructorOptions[] {
  const gate = getSpendGate()
  if (gate.state === 'ok') return []

  const janela = gate.window === 'week' ? 'semanal' : 'de 5 horas'

  if (gate.state === 'deciding') {
    return [
      { label: `Plano ${janela} acabou — nada está sendo enviado`, enabled: false },
      { label: 'Usar créditos (dinheiro real)', click: () => decide('paid') },
      { label: 'Ficar parado até virar', click: () => decide('paused') },
      { type: 'separator' }
    ]
  }

  if (gate.state === 'allowed') {
    return [
      { label: `Gastando créditos (plano ${janela} acabou)`, enabled: false },
      { label: 'Parar de gastar', click: () => decide('paused') },
      { type: 'separator' }
    ]
  }

  return [
    { label: `Parado: plano ${janela} acabou`, enabled: false },
    { label: 'Usar créditos (dinheiro real)', click: () => decide('paid') },
    { type: 'separator' }
  ]
}

function buildMenu(): Electron.Menu {
  return Menu.buildFromTemplate([
    ...spendGateItems(),
    // So aparece sob Wayland: e o unico aviso garantidamente visivel de que a
    // sessao grafica esta errada quando o app sobe via autostart, sem
    // terminal anexado (o console.warn de index.ts nesse caso nao seria
    // visto por ninguem). `enabled: false` porque e estado, nao acao — mesmo
    // papel que os itens de checkbox abaixo tem para os outros estados.
    ...(isWaylandSession()
      ? [
          { label: 'Sessão Wayland detectada — recursos limitados', enabled: false },
          { type: 'separator' as const }
        ]
      : []),
    { label: 'Abrir/fechar painel', click: () => togglePanel() },
    { label: 'Mostrar/ocultar mascote', click: () => toggleVisibility() },
    {
      // Atalho unico para SEMPRE abrir/achar a janela certa (o perfil
      // dedicado da automacao) em vez do Chrome do dia a dia (clicar no
      // Dock abriria o perfil padrao, que o CDP nunca enxerga — ver
      // cdp.ts). Reaproveita ensureCdpChromium(): reabre a aba se a janela
      // ja esta de pe, ou sobe do zero se nao ha nada.
      label: 'Abrir WhatsApp (automação)',
      click: () => {
        void ensureCdpChromium().then((r) => {
          if (r.ok) void activateWhatsAppTab()
          else console.warn('[tray] Nao foi possivel abrir o WhatsApp da automacao:', r.detail)
        })
      }
    },
    { type: 'separator' },
    // O consumo do plano sem precisar abrir o painel. `enabled: false` porque
    // e estado, nao acao — mesmo papel dos checkbox abaixo. So mostra o que ja
    // foi lido: medir aqui abriria uma sessao do agente so para montar o menu.
    { label: summarizeForTray(getCachedUsage()), enabled: false },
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

/**
 * Remonta o menu para refletir estado novo (hoje: o consumo do plano).
 *
 * O menu de contexto e um snapshot — `setContextMenu` guarda o template do
 * momento, entao um numero que muda depois so aparece remontando.
 */
export function refreshTray(): void {
  if (tray && !tray.isDestroyed()) tray.setContextMenu(buildMenu())
}

export function destroyTray(): void {
  tray?.destroy()
  tray = null
}
