import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { type ChildProcess, spawn } from 'node:child_process'
import { app } from 'electron'
import { z } from 'zod'

/**
 * Ponte com o PET Router — o daemon Python de atalhos ultrarrapidos que
 * mora em `pet_router/`, irmao deste projeto (`aplicacao_claude/pet_router`,
 * ao lado de `aplicacao_claude/claude-overlay`).
 *
 * O objetivo e simples: antes de abrir um turno completo do Claude Agent SDK
 * para uma mensagem do usuario, perguntar a este daemon se o texto bate com
 * um atalho conhecido (abrir programa, abrir URL, disparar busca). Se bater,
 * o proprio daemon ja executou a acao — aqui so resta nao chamar o LLM. Se
 * nao bater, ou se o daemon estiver fora do ar, devolve `null` e quem chamou
 * (`ipc.ts`) segue o fluxo de sempre, como se este modulo nao existisse.
 *
 * Essa ultima frase e a regra mais importante deste arquivo: o roteador e
 * puramente aditivo. Uma falha aqui NUNCA pode travar o envio de uma
 * mensagem — na duvida, `null` e o fluxo normal do SDK resolve.
 */

const ROUTER_PORT = Number(process.env['OVERLAY_ROUTER_PORT'] ?? 8765)
const BASE_URL = `http://127.0.0.1:${ROUTER_PORT}`

// Orcamentos de latencia curtos de proposito: isto roda na frente de TODA
// mensagem enviada, entao um daemon lento ou travado nao pode virar uma
// espera perceptivel. Estourou o tempo, trata como "sem match" e segue.
const HEALTH_TIMEOUT_MS = 300
const ROUTE_TIMEOUT_MS = 400

/**
 * Raiz do projeto Python, irmao deste projeto Electron.
 *
 * `app.getAppPath()` e a raiz do claude-overlay tanto em `npm run dev`
 * quanto no build (mesmo mecanismo usado por `loadRules()` em ipc.ts para
 * achar REGRAS.md) — subir um nivel chega em `aplicacao_claude/`.
 */
const PET_ROUTER_DIR = join(app.getAppPath(), '..', 'pet_router')

let child: ChildProcess | null = null
// So matamos o processo que nos mesmos subimos. Se alguem ja tinha um
// daemon rodando manualmente (testando via terminal, por exemplo), esse
// processo continua vivo depois que o Electron fecha.
let ownedByUs = false

/** Schema do corpo de POST /route — nunca confiamos cegamente no JSON de um processo externo. */
const ShortcutMatchSchema = z.object({
  route: z.enum(['A', 'B', 'C', 'D']),
  matched_phrase: z.string().nullable(),
  distance: z.number().nullable(),
  action: z.record(z.string(), z.unknown()).nullable(),
  executed: z.boolean(),
  execution_detail: z.string().nullable(),
  latency_ms: z.object({
    embed: z.number(),
    search: z.number(),
    execute: z.number(),
    total: z.number()
  })
})

export type ShortcutMatch = z.infer<typeof ShortcutMatchSchema>

function resolveVenvPython(): string {
  const isWindows = process.platform === 'win32'
  return isWindows
    ? join(PET_ROUTER_DIR, '.venv', 'Scripts', 'python.exe')
    : join(PET_ROUTER_DIR, '.venv', 'bin', 'python')
}

/** Sonda se ha um daemon respondendo em BASE_URL — nao diz nada sobre quem o subiu. */
export async function isRouterAlive(): Promise<boolean> {
  try {
    const res = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) })
    return res.ok
  } catch {
    return false
  }
}

/**
 * Sobe o daemon Python, se necessario.
 *
 * Primeiro confere se ja existe um respondendo (rodando manualmente por
 * fora, ou de uma instancia anterior que nao foi encerrada direito) — nesse
 * caso so consome o que ja esta de pe e nunca o mata depois. So spawna um
 * processo novo quando nao ha nenhum, e so quando o venv do pet_router
 * existe: sem ele, os atalhos locais ficam desligados e o resto do app
 * segue intacto (mesmo espirito de `isWatcherAvailable()` para o xdotool).
 */
export async function startRouterDaemon(): Promise<void> {
  if (await isRouterAlive()) {
    console.warn('[pythonRouter] daemon ja esta de pe (externo) — nao subo outro')
    ownedByUs = false
    return
  }

  const pythonBin = resolveVenvPython()
  if (!existsSync(pythonBin)) {
    console.warn(
      `[pythonRouter] venv do pet_router nao encontrado em ${pythonBin} — atalhos locais desligados. ` +
        'Veja pet_router/README.md para instalar.'
    )
    return
  }

  child = spawn(pythonBin, ['main.py'], {
    cwd: PET_ROUTER_DIR,
    stdio: 'pipe',
    env: {
      ...process.env,
      PET_ROUTER_PORT: String(ROUTER_PORT),
      // Sem isto, o stdout do Python fica bufferizado em bloco (nao em
      // linha) por nao estar conectado a um terminal — os logs de boot so
      // apareceriam no console do Electron ao processo terminar, o que
      // inutilizaria o log para depuracao em tempo real.
      PYTHONUNBUFFERED: '1'
    }
  })
  ownedByUs = true

  child.stdout?.on('data', (chunk: Buffer) => {
    console.log('[pet_router]', chunk.toString().trim())
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    console.warn('[pet_router]', chunk.toString().trim())
  })
  child.on('error', (err) => {
    console.warn('[pythonRouter] falha ao subir o daemon:', err)
    child = null
    ownedByUs = false
  })
  child.on('exit', (code) => {
    console.warn('[pythonRouter] daemon saiu (code', code, ')')
    child = null
    ownedByUs = false
  })
}

/** Encerra o daemon — mas so o que nos subimos (ver `ownedByUs`). */
export function stopRouterDaemon(): void {
  if (child && ownedByUs) child.kill('SIGTERM')
  child = null
  ownedByUs = false
}

/**
 * Pergunta ao daemon se `text` bate com um atalho conhecido.
 *
 * Devolve `null` em qualquer um destes casos — todos tratados da mesma
 * forma, porque quem chama so precisa saber "posso pular o LLM ou nao":
 * daemon fora do ar, timeout, resposta fora do contrato esperado, ou Rota D
 * (nada bateu). So devolve algo quando a rota realmente executou A/B/C.
 *
 * Importante: como `/route` executa a acao como efeito colateral, esta
 * funcao NUNCA e chamada de novo automaticamente em caso de timeout — um
 * timeout aqui vira "resultado desconhecido, segue pro LLM", nunca um retry
 * (que arriscaria executar a mesma acao duas vezes).
 */
export async function matchShortcut(text: string): Promise<ShortcutMatch | null> {
  try {
    const res = await fetch(`${BASE_URL}/route`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS)
    })
    if (!res.ok) return null

    const parsed = ShortcutMatchSchema.safeParse(await res.json())
    if (!parsed.success) {
      console.warn('[pythonRouter] resposta de /route fora do contrato esperado:', parsed.error)
      return null
    }
    if (parsed.data.route === 'D') return null
    return parsed.data
  } catch (err) {
    // Daemon fora do ar, timeout, rede indisponivel — nunca trava o envio
    // da mensagem. O fluxo normal do SDK assume a partir daqui.
    console.warn('[pythonRouter] daemon indisponivel, seguindo para o SDK:', err)
    return null
  }
}
