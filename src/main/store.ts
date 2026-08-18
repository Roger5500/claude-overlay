import Store from 'electron-store'
import type { ChatMessage } from '../shared/ipc.js'

export interface OrbPosition {
  x: number
  y: number
}

export interface StoreSchema {
  orbPosition: OrbPosition | null
  /** Historico da sessao atual. Nunca guardar credenciais aqui. */
  history: ChatMessage[]
  /** Reservado para a Fase 2 (selecao de modelo pela UI). */
  model: string | null
  /** Movimento suspenso pelo usuario. */
  paused: boolean
  /** Ele anda, mas nao comenta nada. */
  quiet: boolean
  /** Sobe junto com a sessao (ver main/autostart.ts). */
  autostart: boolean
  /** Mensagens do painel levam uma captura da janela ativa (ver main/vision.ts). */
  seeScreen: boolean
  /**
   * Observacao de fundo ligada (ver main/observer.ts).
   *
   * Padrao `false` de proposito: observar consome a mesma cota do seu Claude
   * Code, entao isso e uma escolha consciente, nunca um padrao silencioso.
   */
  observing: boolean
}

const defaults: StoreSchema = {
  orbPosition: null,
  history: [],
  model: null,
  paused: false,
  quiet: false,
  autostart: false,
  seeScreen: true,
  observing: false
}

let store: Store<StoreSchema>

/** Precisa ser chamado uma vez, depois de `app.whenReady()`. */
export function initStore(): void {
  store = new Store<StoreSchema>({ name: 'claude-overlay', defaults })
}

export function getOrbPosition(): OrbPosition | null {
  return store.get('orbPosition')
}

export function setOrbPosition(pos: OrbPosition): void {
  store.set('orbPosition', pos)
}

export function getPaused(): boolean {
  return store.get('paused')
}

export function setPausedPref(value: boolean): void {
  store.set('paused', value)
}

export function getQuiet(): boolean {
  return store.get('quiet')
}

export function setQuietPref(value: boolean): void {
  store.set('quiet', value)
}

export function getSeeScreen(): boolean {
  return store.get('seeScreen')
}

export function setSeeScreenPref(value: boolean): void {
  store.set('seeScreen', value)
}

export function getObserving(): boolean {
  return store.get('observing')
}

export function setObservingPref(value: boolean): void {
  store.set('observing', value)
}

export function getAutostart(): boolean {
  return store.get('autostart')
}

export function setAutostartPref(value: boolean): void {
  store.set('autostart', value)
}

export function getHistory(): ChatMessage[] {
  return store.get('history')
}

export function setHistory(history: ChatMessage[]): void {
  store.set('history', history)
}
