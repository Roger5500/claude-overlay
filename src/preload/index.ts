import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import {
  Channels,
  type AgentEvent,
  type ChatMessage,
  type CreatureState,
  type OverlayApi,
  type PanelState,
  type SpendGate,
  type UsageSnapshot
} from '../shared/ipc.js'

/** Assina um canal main->renderer e devolve a funcao de cancelamento. */
function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, payload: T): void => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: OverlayApi = {
  sendMessage: (text) => ipcRenderer.invoke(Channels.sendMessage, text),
  cancel: () => ipcRenderer.invoke(Channels.cancel),
  resetSession: () => ipcRenderer.invoke(Channels.resetSession),
  getHistory: () => ipcRenderer.invoke(Channels.getHistory) as Promise<ChatMessage[]>,
  resolvePermission: (id, allow) => ipcRenderer.invoke(Channels.resolvePermission, id, allow),
  getSeeScreen: () => ipcRenderer.invoke(Channels.getSeeScreen) as Promise<boolean>,
  setSeeScreen: (value) => ipcRenderer.invoke(Channels.setSeeScreen, value),
  setPanelOpen: (open) => ipcRenderer.invoke(Channels.setPanelOpen, open),
  dragStart: () => ipcRenderer.invoke(Channels.dragStart),
  dragMove: (dx, dy) => ipcRenderer.invoke(Channels.dragMove, dx, dy),
  dragEnd: () => ipcRenderer.invoke(Channels.dragEnd),
  setHoverSolid: (solid) => ipcRenderer.invoke(Channels.setHoverSolid, solid),
  dismissSpeech: () => ipcRenderer.invoke(Channels.dismissSpeech),
  answerSpeech: (contextId, answer) =>
    ipcRenderer.invoke(Channels.answerSpeech, contextId, answer),
  quit: () => ipcRenderer.invoke(Channels.quit),
  getUsage: () => ipcRenderer.invoke(Channels.getUsage) as Promise<UsageSnapshot | null>,
  getSpendGate: () => ipcRenderer.invoke(Channels.getSpendGate) as Promise<SpendGate>,
  decideSpend: (choice) => ipcRenderer.invoke(Channels.decideSpend, choice),
  onAgentEvent: (cb) => subscribe<AgentEvent>(Channels.agentEvent, cb),
  onPanelOpenChanged: (cb) => subscribe<PanelState>(Channels.panelOpenChanged, cb),
  onCreatureChanged: (cb) => subscribe<CreatureState>(Channels.creatureChanged, cb),
  onUsageChanged: (cb) => subscribe<UsageSnapshot>(Channels.usageChanged, cb),
  onSpendGateChanged: (cb) => subscribe<SpendGate>(Channels.spendGateChanged, cb)
}

contextBridge.exposeInMainWorld('overlay', api)
