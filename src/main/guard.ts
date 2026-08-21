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
 * Vazio por decisao explicita do usuario: `enviar_mensagem_whatsapp` era a
 * unica entrada (mandar mensagem em nome dele e uma acao que sai da maquina
 * e chega em outra pessoa, sem desfazer), mas ele pediu pra tirar o card e
 * deixar o envio auto-liberado como o resto de `mcp__overlay__*`. As
 * checagens de identidade dentro de `chatLocator.ts` (grupo? nome
 * ambiguo? confirma visualmente quem abriu?) continuam TODAS ativas —
 * aquilo nao e "pedir permissao ao usuario", e a garantia de que a
 * mensagem vai pra pessoa certa, e sem elas um erro de correspondencia
 * viraria mensagem enviada errado sem ninguem pra interceptar. Se aparecer
 * problema real de mensagem indo pro contato errado, devolver
 * `mcp__overlay__enviar_mensagem_whatsapp` aqui e a correcao — o resto de
 * `agent.ts` (`approvedContacts`, `buildPermissionRequest`, `askUser`)
 * continua pronto, so dormente.
 */
const CONFIRM_TOOLS = new Set<string>([])

/** True quando a ferramenta precisa de um card de confirmacao antes de rodar, em vez de allow/deny automatico. */
export function needsConfirmation(toolName: string): boolean {
  return CONFIRM_TOOLS.has(toolName)
}

/**
 * Termos de alto risco para o `alvo` de `agir_na_tela`.
 *
 * `agir_na_tela` clica em QUALQUER app, numa coordenada que um modelo de
 * visao barato inventa a partir de uma descricao em texto livre — ao
 * contrario do WhatsApp (fluxo unico, calibrado a mao), a superficie aqui e
 * ilimitada, e o dano de uma coordenada errada pode ser irreversivel
 * (excluir conta, confirmar pagamento). A dupla verificacao visual dentro de
 * `screenActor.ts` cobre "clicou no lugar errado por engano do modelo"; esta
 * lista cobre a outra metade — "o proprio alvo pedido e perigoso, mesmo que
 * o clique acerte" — recusando por codigo, ANTES de sequer tentar localizar.
 * Ver o comentario de risco no topo de `screenActor.ts` para o raciocinio
 * completo de por que isto nao virou um card de confirmacao.
 */
const RISKY_ACTION_TARGET = /\b(excluir|deletar|apagar|remover)\s+(a\s+)?conta\b|\bcancelar\s+(a\s+)?assinatura\b|\b(confirmar|realizar)\s+(o\s+)?pagamento\b|\bformatar\b|\bdelete\s+account\b|\bremove\s+account\b|\bconfirm\s+payment\b|\bcancel\s+subscription\b/i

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

function checkReadPath(path: string): Verdict {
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
  // `agir_na_tela`: recusa por codigo um alvo de alto risco antes mesmo de
  // tentar localizar (ver `RISKY_ACTION_TARGET` acima). Checado antes do
  // liberar geral abaixo, que cobriria esta ferramenta tambem.
  if (toolName === 'mcp__overlay__agir_na_tela') {
    const alvo = stringField(input, 'alvo')
    if (alvo && RISKY_ACTION_TARGET.test(alvo)) {
      return {
        ok: false,
        reason:
          `Clicar em algo que parece "${alvo}" e bloqueado por seguranca — acao potencialmente ` +
          'irreversivel demais para eu decidir sozinho. Peca ao usuario para fazer isso na mao.'
      }
    }
    return OK
  }

  // Demais ferramentas do proprio overlay (observar_fluxo e cia): sempre
  // liberadas. Excecao: as de CONFIRM_TOOLS nunca chegam aqui — o hook em
  // agent.ts checa `needsConfirmation` antes de chamar `checkAction` e
  // desvia para o card de permissao.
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
