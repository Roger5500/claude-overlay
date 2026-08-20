/**
 * Cliente do Chrome DevTools Protocol (CDP) — o caminho preciso para achar e
 * operar elementos do WhatsApp Web.
 *
 * Por que existe: ate aqui, achar a caixa de busca / de mensagem dependia de
 * coordenada heuristica (fracao da geometria da janela) confirmada por uma
 * captura de tela mandada ao Haiku a cada passo. Funciona, mas e' frageil
 * (heuristica nunca calibrada de verdade) e cara (uma chamada de IA por
 * passo). O WhatsApp Web e' uma pagina, e a pagina ja diz onde tudo esta:
 * `[aria-label="Pesquisar ou começar uma nova conversa"]` e' o campo de
 * busca, ponto final. Com CDP a gente pergunta isso direto ao navegador e
 * recebe a posicao exata — sem adivinhar e sem gastar token.
 *
 * Requisito: o Chromium precisa ter sido iniciado com
 * `--remote-debugging-port` (ver `CDP_PORT`). Sem isso, tudo aqui devolve
 * "indisponivel" de forma limpa e quem chama cai no caminho por visao, que
 * continua existindo (ver `chatLocator.ts`).
 *
 * Seguranca: a porta de debug so escuta em 127.0.0.1 e este modulo nunca
 * navega para lugar nenhum — so inspeciona a aba do WhatsApp que ja estiver
 * aberta e envia eventos de entrada para ela. Nunca abre aba nova (o pedido
 * explicito do usuario: reaproveitar a sessao viva, para nao cair no
 * "sessao em uso em outro lugar" nem na tela de QR code).
 *
 * `ensureCdpChromium()`, no fim do arquivo, e a excecao a "nunca navega para
 * lugar nenhum": quando NAO ha Chromium algum com a porta aberta, ela sobe um
 * novo processo (via `scripts/whatsapp-cdp.sh`) para o usuario nao precisar
 * lembrar de rodar o script manualmente. Continua nunca mexendo num Chromium
 * que ja esta rodando — so preenche o vazio de "nenhum aberto".
 */

import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { app } from 'electron'

const execFileAsync = promisify(execFile)

const CDP_PORT = Number(process.env['OVERLAY_CDP_PORT'] ?? 9222)
const CDP_HOST = '127.0.0.1'

/** Timeout de cada comando CDP. Curto: e' tudo local, se demorar e' porque travou. */
const CDP_TIMEOUT_MS = 5_000
/** Timeout para descobrir as abas (HTTP simples, ainda mais rapido). */
const LIST_TIMEOUT_MS = 1_500

interface CdpTarget {
  id: string
  type: string
  title: string
  url: string
  webSocketDebuggerUrl?: string
}

export interface DomRect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Conexao viva com uma aba. Aberta sob demanda e fechada logo depois —
 * manter aberta entre operacoes economizaria alguns milissegundos, mas
 * deixaria um socket pendurado numa aba que o usuario pode fechar a
 * qualquer momento, com reconexao a gerenciar. Nao vale a complexidade.
 */
class CdpSession {
  private nextId = 1
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()

  private constructor(private socket: WebSocket) {
    socket.addEventListener('message', (event) => {
      let msg: { id?: number; result?: unknown; error?: { message?: string } }
      try {
        msg = JSON.parse(String((event as MessageEvent).data))
      } catch {
        return
      }
      if (typeof msg.id !== 'number') return
      const waiter = this.pending.get(msg.id)
      if (!waiter) return
      this.pending.delete(msg.id)
      if (msg.error) waiter.reject(new Error(msg.error.message ?? 'erro CDP'))
      else waiter.resolve(msg.result)
    })
  }

  static async open(wsUrl: string): Promise<CdpSession> {
    const socket = new WebSocket(wsUrl)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout ao conectar no CDP')), CDP_TIMEOUT_MS)
      socket.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      })
      socket.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('falha ao conectar no CDP'))
      })
    })
    return new CdpSession(socket)
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`timeout no comando CDP ${method}`))
      }, CDP_TIMEOUT_MS)
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        }
      })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  /**
   * Roda uma expressao JavaScript na pagina e devolve o valor.
   *
   * As expressoes deste projeto sempre devolvem JSON serializado (string),
   * porque `returnByValue` com objeto cru do DOM nao atravessa o protocolo.
   */
  async evaluate<T>(expression: string): Promise<T | null> {
    const result = (await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    })) as { result?: { value?: unknown } }
    const value = result?.result?.value
    if (typeof value !== 'string') return (value as T) ?? null
    try {
      return JSON.parse(value) as T
    } catch {
      return value as unknown as T
    }
  }

  /** Clique real, entregue pelo proprio navegador — nao passa pelo X11, entao nenhuma janela por cima pode engolir. */
  async click(x: number, y: number): Promise<void> {
    const base = { x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 }
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base })
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base })
  }

  /**
   * Digita texto caractere a caractere, como eventos de teclado de verdade.
   *
   * Nao da' para simplesmente setar `.value`/`.textContent`: o WhatsApp Web e'
   * React e ignora mudanca que nao veio de evento de entrada — o texto
   * apareceria na tela e sumiria ao enviar.
   */
  async type(text: string, delayMs = 12): Promise<void> {
    for (const ch of [...text]) {
      await this.send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch })
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp' })
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs))
    }
  }

  /** Uma tecla nomeada (Enter, Escape...). `nativeVirtualKeyCode` e' o que o WhatsApp de fato escuta. */
  async pressKey(key: 'Enter' | 'Escape', modifiers = 0): Promise<void> {
    const spec =
      key === 'Enter'
        ? { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' }
        : { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', modifiers, ...spec })
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers, ...spec })
  }

  close(): void {
    try {
      this.socket.close()
    } catch {
      // socket ja pode ter caido; fechar e' best-effort
    }
  }
}

async function listTargets(): Promise<CdpTarget[]> {
  const res = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json/list`, {
    signal: AbortSignal.timeout(LIST_TIMEOUT_MS)
  })
  if (!res.ok) throw new Error(`CDP respondeu ${res.status}`)
  return (await res.json()) as CdpTarget[]
}

/**
 * Acha a aba do WhatsApp Web JA ABERTA. Nunca abre uma nova — se nao houver
 * nenhuma, devolve `null` e quem chama explica isso ao usuario. Abrir uma
 * aba aqui seria justamente o que causa "sessao aberta em outro lugar" e a
 * tela de QR code.
 */
async function findWhatsAppTarget(): Promise<CdpTarget | null> {
  const targets = await listTargets()
  return (
    targets.find((t) => t.type === 'page' && /web\.whatsapp\.com/i.test(t.url ?? '')) ?? null
  )
}

export type CdpUnavailableReason = 'no-cdp' | 'no-whatsapp-tab'

/**
 * Abre uma sessao CDP na aba do WhatsApp e roda `fn`, fechando a conexao no
 * fim aconteca o que acontecer.
 *
 * Devolve `{ ok: false, reason }` quando o CDP nao esta disponivel (Chromium
 * sem `--remote-debugging-port`) ou nao ha aba do WhatsApp aberta — nunca
 * lanca por isso, porque os dois casos sao esperados e tem tratamento no
 * chamador (cair para o caminho por visao, ou avisar o usuario).
 */
export async function withWhatsAppPage<T>(
  fn: (page: CdpSession) => Promise<T>
): Promise<{ ok: true; value: T } | { ok: false; reason: CdpUnavailableReason }> {
  let target: CdpTarget | null
  try {
    target = await findWhatsAppTarget()
  } catch {
    return { ok: false, reason: 'no-cdp' }
  }
  if (!target?.webSocketDebuggerUrl) return { ok: false, reason: 'no-whatsapp-tab' }

  let session: CdpSession
  try {
    session = await CdpSession.open(target.webSocketDebuggerUrl)
  } catch {
    return { ok: false, reason: 'no-cdp' }
  }
  try {
    return { ok: true, value: await fn(session) }
  } finally {
    session.close()
  }
}

/** True se ha' um Chromium com porta de debug aberta E uma aba do WhatsApp nela. */
export async function isCdpAvailable(): Promise<boolean> {
  try {
    return (await findWhatsAppTarget()) !== null
  } catch {
    return false
  }
}

// --- Auto-lancamento do Chromium com CDP ------------------------------------

/**
 * So chama `app.getAppPath()` na hora de usar (nunca no topo do modulo): o
 * resto deste arquivo e' de proposito livre de `electron`, o que permite
 * testar a conversa com a pagina via CDP num script Node puro, sem subir o
 * app inteiro — e' assim que este caminho foi validado ao vivo.
 */
function launchScriptPath(): string {
  return join(app.getAppPath(), 'scripts', 'whatsapp-cdp.sh')
}

/** Intervalo entre checagens de "ja subiu?" depois de disparar o script. */
const LAUNCH_POLL_INTERVAL_MS = 1_000
/** Teto de espera: Chromium frio + WhatsApp Web carregando pode levar alguns segundos. */
const LAUNCH_TIMEOUT_MS = 20_000

export interface EnsureCdpResult {
  ok: boolean
  /** Vazio quando `ok`. Motivo legivel quando nao deu, para log/depuracao. */
  detail: string
}

/** Nomes de binario aceitos como "e' o Chromium/Chrome de verdade" — mesma lista do script de lancamento. */
const CHROMIUM_BINARY_NAMES = new Set(['chromium', 'chromium-browser', 'google-chrome', 'chrome'])

/**
 * Ha algum Chromium (ou Chrome) rodando SEM a porta de debug?
 *
 * `--remote-debugging-port` so pode ser ligado no arranque — se ha um
 * Chromium de pe e mesmo assim `isCdpAvailable()` deu falso, subir outro
 * processo nao adianta: o Chromium e' de instancia unica e o novo processo
 * so repassa a URL para o que ja esta aberto e morre, sem ligar porta
 * nenhuma. Filtra os processos auxiliares (`--type=...`: GPU, renderer,
 * zygote) e o crashpad, que sempre acompanham o processo principal e não
 * devem contar como "tem um Chromium de pe".
 *
 * `pgrep -f` bate em qualquer processo cuja linha de comando MENCIONE a
 * palavra em qualquer lugar — isso pegava falso-positivo em coisas como
 * `npm exec @playwright/mcp --browser chromium` (o Playwright MCP deste
 * proprio projeto). Por isso confere o BINARIO de verdade (primeiro token
 * da linha de comando), nao so uma substring solta.
 */
async function hasUnmanagedChromiumRunning(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('pgrep', ['-af', 'chromium|chrome'])
    return stdout.split('\n').some((line) => {
      const trimmed = line.trim()
      if (!trimmed) return false
      // Formato do pgrep -f: "<pid> <cmd> <args...>". Tira o pid, olha o cmd.
      const cmd = trimmed.slice(trimmed.indexOf(' ') + 1)
      const binaryPath = cmd.split(/\s+/)[0] ?? ''
      const basename = binaryPath.split('/').pop() ?? ''
      if (!CHROMIUM_BINARY_NAMES.has(basename.toLowerCase())) return false
      return !/--type=|crashpad_handler/.test(cmd)
    })
  } catch {
    // pgrep sai com codigo != 0 quando nao acha nada — e' o caso comum
    // ("nenhum Chromium rodando"), nao um erro a tratar.
    return false
  }
}

/** Evita duas chamadas simultaneas disparando o script duas vezes — a segunda so espera a primeira. */
let launching: Promise<EnsureCdpResult> | null = null

/**
 * Garante que ha um Chromium com CDP ativo e a aba do WhatsApp aberta,
 * subindo-o sozinho (via `scripts/whatsapp-cdp.sh`) quando nao ha nenhum.
 *
 * So tenta subir um processo NOVO quando nao ha Chromium algum rodando — se
 * houver um sem a porta de debug, devolve `ok: false` explicando, em vez de
 * fechar a janela do usuario para reabrir do jeito certo (isso e' decisao
 * dele, nunca automatica: ver a pergunta feita antes de reiniciar o Chromium
 * na sessao que motivou isto).
 */
export async function ensureCdpChromium(): Promise<EnsureCdpResult> {
  if (await isCdpAvailable()) return { ok: true, detail: '' }
  if (launching) return launching
  launching = doEnsure().finally(() => {
    launching = null
  })
  return launching
}

async function doEnsure(): Promise<EnsureCdpResult> {
  if (await hasUnmanagedChromiumRunning()) {
    return {
      ok: false,
      detail:
        'Ha um Chromium aberto sem a porta de depuracao ligada (ela so liga no arranque). ' +
        'Feche-o e peca de novo para eu religar sozinho, ou rode manualmente: ./scripts/whatsapp-cdp.sh'
    }
  }

  const scriptPath = launchScriptPath()
  if (!existsSync(scriptPath)) {
    return { ok: false, detail: `Script de abertura nao encontrado em ${scriptPath}.` }
  }

  try {
    const child = spawn(scriptPath, [], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, OVERLAY_CDP_PORT: String(CDP_PORT) }
    })
    // Desligado do ciclo de vida do Electron de proposito: a janela do
    // Chromium deve sobreviver a um restart do pet, exatamente como
    // sobreviveria se o usuario a tivesse aberto manualmente.
    child.unref()
  } catch (err) {
    return { ok: false, detail: `Falha ao lancar o Chromium: ${(err as Error).message}` }
  }

  const deadline = Date.now() + LAUNCH_TIMEOUT_MS
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, LAUNCH_POLL_INTERVAL_MS))
    if (await isCdpAvailable()) return { ok: true, detail: '' }
  }
  return {
    ok: false,
    detail:
      'Abri o Chromium mas o WhatsApp Web nao ficou pronto a tempo — confira se sobrou uma tela de QR code pendente.'
  }
}

export type { CdpSession }
