import { existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'

/**
 * "Tee" de `console.log`/`console.warn`/`console.error` para um arquivo em
 * disco — o processo principal nao tinha NENHUM log persistido antes disto:
 * so `console.*` soltos, uteis apenas se o app fosse lancado anexado a um
 * terminal. Como ele normalmente sobe via autostart (sem terminal nenhum),
 * qualquer investigacao dependia de reproduzir o problema com o app preso
 * na mao — o que atrasou o diagnostico de um bug real (processo rodando
 * codigo velho, ver commit que introduziu este arquivo).
 *
 * Escolha deliberada: reescrever os metodos do `console` global em vez de
 * criar um `log()`/`warn()` novo para importar em cada arquivo. O codigo
 * inteiro (`pythonRouter.ts`, `agent.ts`, `ipc.ts`, `screenActor.ts` etc.)
 * ja usa `console.*` — isto captura tudo isso de graca, sem tocar em nenhum
 * desses arquivos.
 */

/** Mesma convencao de `autostart.ts`/`store.ts`: dados do app em `userData`. */
function logFilePath(): string {
  return join(app.getPath('userData'), 'logs', 'main.log')
}

/** Teto de tamanho antes de girar — o app roda 24h via autostart, o arquivo nao pode crescer sem limite. */
const MAX_LOG_BYTES = 5 * 1024 * 1024

/** Se o log de uma execucao anterior já passou do teto, guarda como `.old` e comeca vazio. */
function rotateIfNeeded(path: string): void {
  try {
    if (!existsSync(path)) return
    if (statSync(path).size <= MAX_LOG_BYTES) return
    renameSync(path, `${path}.old`)
  } catch {
    // Girar e' um bonus, nao um requisito — uma falha aqui nao pode impedir o log de continuar.
  }
}

/** Formata uma linha de log; nunca lanca (usado dentro de um tee que nao pode derrubar o app). */
function formatLine(level: string, args: unknown[]): string {
  const text = args
    .map((a) => (typeof a === 'string' ? a : safeStringify(a)))
    .join(' ')
  return `[${new Date().toISOString()}] [${level}] ${text}\n`
}

function safeStringify(value: unknown): string {
  if (value instanceof Error) return value.stack ?? value.message
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * Liga o tee de console para arquivo. Chamar uma unica vez, o mais cedo
 * possivel em `index.ts` — antes de qualquer outro modulo logar algo, para
 * nao perder as primeiras linhas (que costumam ser as mais uteis num boot
 * que deu errado).
 *
 * Nunca lanca: se o diretorio/arquivo nao puder ser preparado (permissao,
 * disco cheio), os `console.*` originais continuam funcionando exatamente
 * como antes — perde-se so a copia em disco, nunca o app.
 */
export function initFileLogging(): void {
  let path: string
  try {
    path = logFilePath()
    mkdirSync(join(app.getPath('userData'), 'logs'), { recursive: true })
    rotateIfNeeded(path)
  } catch (err) {
    console.warn('[logger] nao foi possivel preparar o arquivo de log, seguindo so com console:', err)
    return
  }

  const original = {
    log: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console)
  }

  const writeToFile = (level: string, args: unknown[]): void => {
    // Best-effort e assincrono: escrever log nunca pode atrasar o caminho
    // que gerou a linha. Erro de escrita e' silenciado de proposito (ja
    // avisamos uma vez, em `initFileLogging`, se o setup inicial falhou).
    void appendFile(path, formatLine(level, args)).catch(() => {})
  }

  console.log = (...args: unknown[]) => {
    original.log(...args)
    writeToFile('info', args)
  }
  console.warn = (...args: unknown[]) => {
    original.warn(...args)
    writeToFile('warn', args)
  }
  console.error = (...args: unknown[]) => {
    original.error(...args)
    writeToFile('error', args)
  }

  console.log(`[logger] log de arquivo ligado em ${path}`)
}
