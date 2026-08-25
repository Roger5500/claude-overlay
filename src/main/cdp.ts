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

/** True se ha' ALGUM Chromium respondendo na porta de debug — com ou sem aba do WhatsApp. */
async function isPortReachable(): Promise<boolean> {
  try {
    await listTargets()
    return true
  } catch {
    return false
  }
}

/**
 * Abre `https://web.whatsapp.com` numa aba NOVA do Chromium que ja esta de
 * pe na porta de debug. So chamada de dentro de `doEnsure()`, no caso
 * especifico de a janela dedicada da automacao estar aberta (porta ativa)
 * mas sem NENHUMA aba — por exemplo, se alguem fechou a ultima aba na mao,
 * o processo do Chrome continua vivo em segundo plano (comportamento normal
 * do macOS), so sem nada para o CDP conversar.
 *
 * Isto NAO contradiz "nunca abre aba nova" do topo do arquivo: aquela regra
 * e sobre nao interferir numa sessao que o usuario esta usando de verdade
 * (abrir aba do nada la tocaria a janela dele). Aqui e o oposto — e o
 * PROPRIO perfil dedicado da automacao, sem nenhum uso do usuario para
 * atrapalhar, literalmente sem nenhuma aba aberta. E o mesmo efeito que
 * `scripts/whatsapp-cdp.sh` ja produz ao passar a URL como argumento na
 * primeira subida — so que aqui a janela ja esta de pe, entao repetir o
 * lancamento do processo nao faria nada (Chromium e' instancia unica: o
 * `exec` do script so repassaria a URL e morreria, exatamente como
 * documentado em `unmanagedChromiumPids`).
 */
async function openWhatsAppTab(): Promise<boolean> {
  try {
    const res = await fetch(
      `http://${CDP_HOST}:${CDP_PORT}/json/new?${encodeURIComponent('https://web.whatsapp.com')}`,
      { method: 'PUT', signal: AbortSignal.timeout(LIST_TIMEOUT_MS) }
    )
    return res.ok
  } catch {
    return false
  }
}

/**
 * Foca a aba do WhatsApp e levanta a janela que a contem — mesmo havendo
 * duas janelas de "Google Chrome" na tela (a do dia a dia do usuario e a
 * dedicada da automacao), o endpoint `/json/activate/<id>` age pelo
 * `targetId`, nunca pelo nome do app, entao nao ha ambiguidade sobre qual
 * janela vem pra frente.
 *
 * Chamada depois de todo envio bem sucedido (ver `chatSender.ts`) e pelo
 * atalho "Abrir WhatsApp" da bandeja — pedido explicito do usuario: prova
 * visual, a cada mensagem, de qual janela foi realmente usada.
 */
export async function activateWhatsAppTab(): Promise<boolean> {
  let target: CdpTarget | null
  try {
    target = await findWhatsAppTarget()
  } catch {
    return false
  }
  if (!target) return false
  try {
    const res = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json/activate/${target.id}`, {
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS)
    })
    return res.ok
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

/**
 * Nomes de binario aceitos como "e' o Chromium/Chrome de verdade" — mesma
 * lista do script de lancamento. Em minusculas de proposito: comparado contra
 * `basename.toLowerCase()` abaixo. `google chrome` cobre o basename real do
 * app no macOS (`Google Chrome.app/Contents/MacOS/Google Chrome`, com espaco
 * e sem hifen — diferente do pacote `google-chrome` do Linux).
 */
const CHROMIUM_BINARY_NAMES = new Set([
  'chromium',
  'chromium-browser',
  'google-chrome',
  'chrome',
  'google chrome'
])

/**
 * Perfil DEDICADO do Chrome/Chromium, so para esta automacao — nunca o
 * perfil padrao que o usuario usa no dia a dia (ver o comentario grande no
 * topo de `scripts/whatsapp-cdp.sh` sobre por que precisa ser assim: versoes
 * recentes do Chrome recusam `--remote-debugging-port` no perfil padrao).
 *
 * `app.getPath('userData')` ja segue a convencao certa por plataforma
 * (`~/Library/Application Support/claude-overlay` no macOS, `~/.config/
 * claude-overlay` no Linux — o mesmo padrao que `autostart.ts` usa), entao
 * calcular aqui e passar para o script via `OVERLAY_CDP_PROFILE_DIR` evita
 * ter a mesma logica de caminho duplicada nos dois lugares podendo divergir.
 */
function cdpProfileDir(): string {
  return join(app.getPath('userData'), 'chrome-cdp-profile')
}

/**
 * Ha um Chromium/Chrome do NOSSO perfil dedicado rodando SEM a porta de
 * debug?
 *
 * `--remote-debugging-port` so pode ser ligado no arranque — se ja ha um
 * processo usando o MESMO `--user-data-dir` e mesmo assim `isCdpAvailable()`
 * deu falso, subir outro processo nao adianta: dois processos apontando para
 * o mesmo perfil sao instancia unica, e o novo so repassa a URL para o que
 * ja esta aberto e morre, sem ligar porta nenhuma.
 *
 * **So confere o NOSSO perfil, nao "qualquer Chrome".** Antes desta funcao
 * olhava qualquer processo de Chrome/Chromium rodando na maquina — o que
 * fazia sentido quando a automacao reaproveitava o perfil padrao do sistema
 * (a mesma instancia unica valia para qualquer Chrome aberto), mas deixou de
 * fazer sentido no dia em que a automacao passou a usar um perfil separado:
 * o Chrome do dia a dia do usuario (perfil padrao) e o desta automacao
 * (perfil dedicado) sao processos INDEPENDENTES — `--user-data-dir`
 * diferente nao disputa instancia unica com nada. Filtrar por "qualquer
 * Chrome" fazia esta funcao devolver `true` sempre que o usuario tivesse o
 * proprio navegador aberto (o caso comum) e recusar abrir a automacao para
 * sempre, achando que fechar o navegador do usuario resolveria algo que na
 * verdade nao tinha nenhum conflito real.
 *
 * Filtra os processos auxiliares (`--type=...`: GPU, renderer, zygote) e o
 * crashpad, que sempre acompanham o processo principal e não devem contar
 * como "tem um Chromium de pe".
 *
 * Devolve os PIDs (nao so `boolean`): como o filtro ja garante que e o
 * NOSSO perfil dedicado — nunca o Chrome do dia a dia do usuario — e seguro
 * `doEnsure()` derrubar esses processos e relancar sozinho, em vez de pedir
 * para o usuario fechar na mao.
 */
async function unmanagedChromiumPids(): Promise<number[]> {
  try {
    // A flag que faz o `pgrep` imprimir a linha de comando inteira (e nao so
    // o PID nu) MUDA de plataforma: `-a` no Linux (procps), mas no macOS
    // (BSD) `-a` significa outra coisa ("incluir processos ancestrais na
    // busca") — silenciosamente NAO imprime a linha de comando, e o parsing
    // abaixo nunca acharia nada para conferir. `-l` e' o que da a linha
    // inteira no macOS.
    const listFlag = process.platform === 'darwin' ? '-l' : '-a'
    // `-i`: o binario do macOS chama "Google Chrome" (maiuscula), diferente
    // do pacote `google-chrome` do Linux — sem case-insensitive o pgrep
    // simplesmente nao acharia o processo la.
    const { stdout } = await execFileAsync('pgrep', [`${listFlag}fi`, 'chromium|chrome'])
    const profileFlag = `--user-data-dir=${cdpProfileDir()}`
    const pids: number[] = []
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      // Formato do pgrep -a/-l: "<pid> <cmd> <args...>". Tira o pid, olha o cmd.
      const spaceIdx = trimmed.indexOf(' ')
      const pid = Number(trimmed.slice(0, spaceIdx))
      const cmd = trimmed.slice(spaceIdx + 1)
      // Isola o caminho do binario dos argumentos cortando na primeira flag
      // (" --..."), em vez de splitar por espaco: no macOS o proprio caminho
      // do app tem espaco ("Google Chrome.app/Contents/MacOS/Google Chrome"),
      // e um split ingenuo cortaria o caminho no meio.
      const flagIndex = cmd.indexOf(' --')
      const binaryPath = (flagIndex === -1 ? cmd : cmd.slice(0, flagIndex)).trim()
      const basename = binaryPath.split('/').pop() ?? ''
      if (!CHROMIUM_BINARY_NAMES.has(basename.toLowerCase())) continue
      if (!cmd.includes(profileFlag)) continue
      // A checagem que da nome a funcao: SEM a porta de debug. Sem isto, o
      // processo principal do NOSSO proprio Chrome dedicado (que claramente
      // TEM `--remote-debugging-port=`, so falhou em `isCdpAvailable()` por
      // outro motivo — por exemplo, sem nenhuma aba aberta) batia aqui
      // tambem, e a funcao dizia "sem porta" bem na cara de um processo com
      // a porta ligada. Esse caso tem tratamento proprio, antes de chegar
      // aqui — ver `isPortReachable`/`openWhatsAppTab` em `doEnsure`.
      if (/--remote-debugging-port=/.test(cmd)) continue
      if (/--type=|crashpad_handler/.test(cmd)) continue
      if (Number.isFinite(pid)) pids.push(pid)
    }
    return pids
  } catch {
    // pgrep sai com codigo != 0 quando nao acha nada — e' o caso comum
    // ("nenhum Chromium rodando"), nao um erro a tratar.
    return []
  }
}

/** Evita duas chamadas simultaneas disparando o script duas vezes — a segunda so espera a primeira. */
let launching: Promise<EnsureCdpResult> | null = null

/** Prazo dado ao processo antigo para sair depois do SIGTERM antes de relancar. */
const KILL_GRACE_MS = 1_500

/**
 * Garante que ha um Chromium com CDP ativo e a aba do WhatsApp aberta,
 * subindo-o sozinho (via `scripts/whatsapp-cdp.sh`) quando nao ha nenhum.
 *
 * Tres casos, verificados em ordem (do mais barato/menos invasivo ao mais
 * pesado): porta ja de pe mas sem aba → so abre a aba; processo do NOSSO
 * perfil rodando sem porta → mata so esse processo (confirmado pelo
 * `--user-data-dir` exato, nunca o Chrome do dia a dia do usuario) e cai
 * para o lancamento normal; nada rodando → sobe o processo do zero.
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
  // Caso mais comum de "CDP indisponivel" com a automacao ja aberta: a
  // janela dedicada esta de pe, com a porta ligada, so sem nenhuma aba (por
  // exemplo, alguem fechou a ultima aba na mao — no macOS isso nao mata o
  // processo, so fecha a janela). Aqui basta abrir a aba, nao precisa
  // relancar nada.
  if (await isPortReachable()) {
    const opened = await openWhatsAppTab()
    if (opened) {
      const deadline = Date.now() + LAUNCH_TIMEOUT_MS
      while (Date.now() < deadline) {
        if (await isCdpAvailable()) return { ok: true, detail: '' }
        await new Promise((resolve) => setTimeout(resolve, LAUNCH_POLL_INTERVAL_MS))
      }
    }
    return {
      ok: false,
      detail:
        'A janela dedicada da automacao de WhatsApp ja esta aberta, mas nao consegui abrir uma aba do ' +
        'WhatsApp Web nela. Abra https://web.whatsapp.com manualmente naquela janela e peca de novo.'
    }
  }

  const stalePids = await unmanagedChromiumPids()
  if (stalePids.length > 0) {
    // Confirmado pelo `--user-data-dir` exato em unmanagedChromiumPids(): e o
    // NOSSO perfil dedicado, nunca o Chrome do dia a dia do usuario. Seguro
    // derrubar e relancar sozinho — a porta so liga no arranque, entao nao
    // ha outro jeito de consertar isso sem reiniciar o processo mesmo.
    for (const pid of stalePids) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // Processo pode ja ter saido sozinho entre a checagem e aqui.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, KILL_GRACE_MS))
  }

  const scriptPath = launchScriptPath()
  if (!existsSync(scriptPath)) {
    return { ok: false, detail: `Script de abertura nao encontrado em ${scriptPath}.` }
  }

  try {
    const child = spawn(scriptPath, [], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, OVERLAY_CDP_PORT: String(CDP_PORT), OVERLAY_CDP_PROFILE_DIR: cdpProfileDir() }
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
