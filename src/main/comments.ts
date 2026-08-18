/**
 * As falas do bichinho.
 *
 * Montadas localmente, a partir do titulo da janela ativa: nao gastam token e
 * nenhum dado sai da maquina. Se um dia quiser falas escritas pelo Claude,
 * troque `commentFor` por uma chamada ao agente passando o titulo como
 * contexto — o resto do codigo nao muda.
 */

type Context =
  | 'video'
  | 'study'
  | 'code'
  | 'terminal'
  | 'chat'
  | 'browser'
  | 'music'
  | 'game'
  | 'unknown'

interface Rule {
  context: Context
  /** Casado contra o titulo da janela em minusculas. */
  match: RegExp
}

const RULES: Rule[] = [
  { context: 'video', match: /youtube|netflix|twitch|prime video|vimeo|disney/ },
  {
    // Palavras curtas levam \b de proposito: sem isso "curso" casa dentro de
    // "Cursor" e o editor vira "aula".
    context: 'study',
    match:
      /stack overflow|documentation|\bdocs\b|\bmdn\b|w3schools|wikipedia|\bcursos?\b|\baulas?\b|tutorial|udemy|coursera|alura/
  },
  { context: 'code', match: /visual studio code|vscode|cursor|intellij|pycharm|neovim|sublime|\.(ts|js|py|rs|go|java|c|cpp|rb|php)\b/ },
  { context: 'terminal', match: /terminal|konsole|xterm|bash|zsh|kitty|alacritty/ },
  { context: 'chat', match: /whatsapp|telegram|discord|slack|messenger|gmail|outlook/ },
  { context: 'music', match: /spotify|deezer|soundcloud|music/ },
  { context: 'game', match: /steam|valorant|minecraft|league of legends|game/ },
  { context: 'browser', match: /firefox|chrome|chromium|brave|edge/ }
]

const LINES: Record<Context, string[]> = {
  video: ['assistindo o quê?', 'isso aí é bom?', 'tá de boa vendo vídeo, hein', 'me conta o resumo depois'],
  study: [
    'ainda estudando??',
    'esse site é legal pra aprender?',
    'tá aprendendo o quê?',
    'quer que eu explique alguma parte?'
  ],
  code: [
    'como tá o código?',
    'travou em alguma coisa?',
    'quer que eu dê uma olhada?',
    'esse bug tá difícil?'
  ],
  terminal: ['rodando o quê aí?', 'quer ajuda com algum comando?', 'terminal é vida'],
  chat: ['conversa boa?', 'tô aqui se precisar', 'não esquece de voltar pro trabalho, hein'],
  music: ['boa playlist?', 'tá ouvindo o quê?'],
  game: ['jogando?? e o trabalho?', 'boa partida aí', 'depois me conta se ganhou'],
  browser: ['achou o que procurava?', 'quer que eu pesquise junto?', 'esse site é legal?'],
  unknown: [
    'tudo certo por aí?',
    'tô aqui se precisar',
    'cansado? eu também',
    'me chama se travar em algo'
  ]
}

/** Falas que nao dependem de contexto nenhum. */
const IDLE_LINES = ['opa!', 'só passando', 'tô explorando aqui', 'que tela grande, hein']

/** Ditas quando voce volta depois de ficar ausente da maquina por um tempo. */
const WELCOME_BACK_LINES = [
  'opa, voltou!',
  'que saudade, hein',
  'demorou, hein!',
  'ainda por aqui?',
  'voltou! tava explorando sozinho aqui'
]

function contextOf(title: string): Context {
  const lower = title.toLowerCase()
  for (const rule of RULES) {
    if (rule.match.test(lower)) return rule.context
  }
  return 'unknown'
}

/** Evita repetir a mesma frase duas vezes seguidas. */
let lastLine: string | null = null

function pick(options: string[]): string {
  const usable = options.length > 1 ? options.filter((o) => o !== lastLine) : options
  const chosen = usable[Math.floor(Math.random() * usable.length)]!
  lastLine = chosen
  return chosen
}

/**
 * Uma fala adequada ao momento. `away: true` ignora o titulo por completo —
 * e o comentario de "boas-vindas" ao perceber que voce voltou (ver
 * `main/creature.ts#setSystemAway` e o polling de `powerMonitor` em
 * `main/index.ts`), sempre prioritario sobre o contexto da janela.
 */
export function commentFor(title: string | null, opts?: { away?: boolean }): string {
  if (opts?.away) return pick(WELCOME_BACK_LINES)
  if (!title) return pick(IDLE_LINES)
  return pick(LINES[contextOf(title)])
}

/**
 * Perguntas por contexto, com respostas curtas sugeridas.
 *
 * E o nivel barato do "assistente que pergunta": funciona so com o titulo da
 * janela, sem custo nenhum e sem depender do observador estar ligado. Com o
 * observador ligado, as perguntas passam a vir dele, sobre a tela de verdade.
 */
const QUESTIONS: Partial<Record<Context, Array<{ q: string; choices: string[] }>>> = {
  code: [
    { q: 'travou em alguma coisa aí?', choices: ['travei', 'tá fluindo'] },
    { q: 'quer que eu revise esse trecho?', choices: ['quero', 'agora não'] }
  ],
  study: [
    { q: 'tá aprendendo o quê? posso ajudar a destrinchar', choices: ['pode', 'depois'] },
    { q: 'quer que eu resuma isso pra você?', choices: ['quero', 'não precisa'] }
  ],
  terminal: [{ q: 'algum comando dando erro?', choices: ['tá dando', 'tudo certo'] }],
  browser: [{ q: 'procurando algo específico? posso ajudar', choices: ['pode', 'só olhando'] }],
  video: [{ q: 'quer que eu anote os pontos principais?', choices: ['quero', 'deixa'] }]
}

/**
 * Uma pergunta para puxar conversa, se houver uma boa para o contexto.
 * Devolve `null` quando nao ha — melhor calado do que perguntando a toa.
 */
export function questionFor(title: string | null): { question: string; choices: string[] } | null {
  if (!title) return null
  const options = QUESTIONS[contextOf(title)]
  if (!options || options.length === 0) return null
  const chosen = options[Math.floor(Math.random() * options.length)]!
  return { question: chosen.q, choices: chosen.choices }
}
