import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'

/**
 * A trava dura: o punhado de acoes que nao dependem do modelo obedecer.
 *
 * O contrato de comportamento vive em `REGRAS.md` e vai para o prompt, mas
 * prompt e persuasao, nao garantia. O que esta aqui e recusado por codigo,
 * antes da ferramenta rodar (ver o hook `PreToolUse` em `agent.ts`).
 *
 * Nao importa nada de `electron`, pela mesma razao que `agent.ts` nao importa:
 * assim da para exercitar as regras num script Node puro, sem janela.
 *
 * Ao mexer aqui, mexa na secao "O que voce nunca faz" do `REGRAS.md` junto —
 * o modelo precisa saber da trava de antemao para nao gastar turno batendo
 * nela.
 */

export type Verdict = { ok: true } | { ok: false; reason: string }

const OK: Verdict = { ok: true }

/**
 * Ferramentas que exigem confirmacao explicita do usuario antes de rodar —
 * nem auto-liberadas como o resto de `mcp__overlay__*`, nem bloqueadas por
 * codigo: ficam no meio, num card de Permitir/Negar (ver `canUseTool` em
 * `agent.ts`, que reativa o caminho de permissao interativa deixado
 * dormente de proposito para este caso).
 *
 * Hoje so tem uma entrada: mandar mensagem para alguem em nome do usuario e
 * uma acao que sai da maquina e chega em outra pessoa — o mesmo principio de
 * "publicar e diferente de salvar" do REGRAS.md, so que aqui a checagem e em
 * codigo porque nao da para confiar so no modelo lembrar de perguntar.
 */
const CONFIRM_TOOLS = new Set(['mcp__overlay__enviar_mensagem_whatsapp'])

/** True quando a ferramenta precisa de um card de confirmacao antes de rodar, em vez de allow/deny automatico. */
export function needsConfirmation(toolName: string): boolean {
  return CONFIRM_TOOLS.has(toolName)
}

/** Diretorios onde escrever e proibido: credencial e config do proprio app. */
const PROTECTED_DIRS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.config/gcloud',
  '.claude',
  '.config/claude-overlay'
]

/**
 * Comandos recusados, com a razao que volta para o modelo.
 *
 * A razao importa: ela vira a explicacao que ele da ao usuario. "Bloqueado"
 * seco faria o mascote parecer quebrado em vez de obediente.
 */
const BLOCKED_COMMANDS: { pattern: RegExp; reason: string }[] = [
  {
    // Aspas contam como fronteira de proposito: sem isso um
    // `bash -c "sudo ..."` passaria batido, que e a forma mais provavel de a
    // trava ser furada sem ma fe. O custo e bloquear tambem um `echo "sudo
    // ..."`, o que e raro e barato — a razao volta ao modelo, que reformula.
    pattern: /(^|[|&;("'`]|\s)(sudo|su|pkexec|doas)\s/,
    reason: 'Escalar privilegio (sudo/su/pkexec/doas) e bloqueado. Peca ao usuario para rodar na mao.'
  },
  {
    // `rm -rf` mirando raiz do sistema, home, ou glob de raiz. Apagar coisa
    // especifica dentro de um projeto continua liberado.
    pattern: /\brm\s+(-\w*\s+)*-\w*[rR]\w*\s+(-\w+\s+)*(\/|~|\$HOME|\/\*|~\/\*|\$HOME\/\*)(\s|$)/,
    reason: 'Apagar recursivamente a raiz ou a home inteira e bloqueado. Aponte para um caminho especifico.'
  },
  {
    pattern: /\b(mkfs(\.\w+)?|fdisk|parted|sfdisk)\b/,
    reason: 'Formatar ou reparticionar disco e bloqueado.'
  },
  {
    pattern: /\bdd\b[^|;&]*\bof=\/dev\//,
    reason: 'Escrever direto em dispositivo de bloco (dd of=/dev/...) e bloqueado.'
  },
  {
    pattern: /(^|[|&;("'`]|\s)(shutdown|reboot|poweroff|halt)(\s|$|["'`])/,
    reason: 'Desligar ou reiniciar a maquina e bloqueado.'
  },
  {
    pattern: /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(sh|bash|zsh|python\d?)\b/,
    reason: 'Executar script baixado direto da internet e bloqueado. Baixe, mostre o conteudo, e decidam juntos.'
  },
  {
    pattern: /\bgit\s+push\b[^|;&]*(--force(?!-with-lease)|\s-f\b)/,
    reason: 'Reescrever historico remoto (git push --force) e bloqueado.'
  }
]

/** Resolve `~`, `$HOME` e caminho relativo para um caminho absoluto real. */
function realPath(raw: string): string {
  const home = homedir()
  let p = raw.trim()
  if (p === '~' || p === '$HOME') p = home
  else if (p.startsWith('~/')) p = `${home}/${p.slice(2)}`
  else if (p.startsWith('$HOME/')) p = `${home}/${p.slice(6)}`
  // Caminho relativo e resolvido contra a home, que e o `cwd` da sessao.
  return isAbsolute(p) ? resolve(p) : resolve(home, p)
}

/** True se `target` e o proprio `dir` ou algo dentro dele. */
function isInside(target: string, dir: string): boolean {
  return target === dir || target.startsWith(`${dir}/`)
}

function checkWritePath(path: string): Verdict {
  const target = realPath(path)
  const home = homedir()
  for (const dir of PROTECTED_DIRS) {
    if (isInside(target, resolve(home, dir))) {
      return {
        ok: false,
        reason: `Escrever em ~/${dir} e bloqueado: e zona de credencial ou config do proprio app.`
      }
    }
  }
  return OK
}

/** Exportado tambem para quem le arquivo fora do fluxo do Read (ex.: anexo do `trello.ts`). */
export function checkReadPath(path: string): Verdict {
  const target = realPath(path)
  const home = homedir()
  // Chave privada nao: o que e lido entra na conversa e sai da maquina.
  const isSshKey =
    isInside(target, resolve(home, '.ssh')) && /\/id_[^/]*$/.test(target) && !target.endsWith('.pub')
  if (isSshKey || /\.(pem|key)$/.test(target)) {
    return {
      ok: false,
      reason: 'Ler material de chave privada e bloqueado: o conteudo lido sai da maquina na conversa.'
    }
  }
  return OK
}

function stringField(input: unknown, key: string): string | null {
  if (!input || typeof input !== 'object') return null
  const value = (input as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : null
}

/**
 * Veredito sobre uma chamada de ferramenta, antes de ela rodar.
 *
 * Default e liberar: a lista de bloqueio e curta e explicita de proposito. Uma
 * allow-list seria o oposto do que este app quer — o mascote trabalha sozinho.
 */
export function checkAction(toolName: string, input: unknown): Verdict {
  // Ferramentas do proprio overlay (observar_fluxo e cia): sempre liberadas.
  // Excecao: as de CONFIRM_TOOLS nunca chegam aqui — o hook em agent.ts
  // checa `needsConfirmation` antes de chamar `checkAction` e desvia para o
  // card de permissao.
  if (toolName.startsWith('mcp__overlay__')) return OK

  if (toolName === 'Bash') {
    const command = stringField(input, 'command')
    if (!command) return OK
    for (const { pattern, reason } of BLOCKED_COMMANDS) {
      if (pattern.test(command)) return { ok: false, reason }
    }
    return OK
  }

  if (toolName === 'Write' || toolName === 'Edit' || toolName === 'NotebookEdit') {
    const path = stringField(input, 'file_path') ?? stringField(input, 'notebook_path')
    return path ? checkWritePath(path) : OK
  }

  if (toolName === 'Read') {
    const path = stringField(input, 'file_path') ?? stringField(input, 'notebook_path')
    return path ? checkReadPath(path) : OK
  }

  return OK
}
