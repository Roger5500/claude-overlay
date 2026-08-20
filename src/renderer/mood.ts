import type { MascotMood } from '../shared/mascot.js'

export interface MoodSignals {
  /** Voce esta segurando ele com o mouse agora. */
  dragging: boolean
  /** Falta credencial utilizavel. */
  authError: boolean
  /** Erro do turno atual, se houver. */
  error: string | null
  /** Ha um pedido de permissao esperando resposta. */
  awaitingPermission: boolean
  /** Acabou de capturar a janela ativa (janela curta, para voce ver que ele olhou). */
  justLooked: boolean
  /** Alguma ferramenta esta rodando agora. */
  toolRunning: boolean
  /** O agente esta respondendo. */
  streaming: boolean
  /** Turno acabou de terminar (janela curta, para dar o retorno). */
  justFinished: boolean
  panelOpen: boolean
  /** Ausencia real (mouse/teclado parados na maquina toda), vinda do main. */
  away: boolean
  /** A cota do plano acabou: ele espera num canto ate ela voltar. */
  outOfTokens: boolean
  /** Humor de personalidade sorteado pelo motor de comportamento, sem nada do agente rolando. */
  idleExpression: MascotMood | null
}

/**
 * Escolhe a expressao do mascote a partir do que esta acontecendo.
 *
 * A ordem importa: e uma cascata do mais urgente para o mais calmo, entao a
 * primeira condicao que casar vence. Fica isolada aqui — e nao espalhada num
 * ternario dentro do App — para a precedencia ser obvia e revisavel.
 */
export function moodFor(s: MoodSignals): MascotMood {
  // Manipulacao direta vem antes de tudo: enquanto voce segura, a reacao a
  // isso e o retorno mais importante da tela. E transitorio — solta e o
  // estado real (erro, permissao pendente...) reaparece na hora.
  if (s.dragging) return 'held'

  // Problemas primeiro: precisam de atencao e nao se resolvem sozinhos.
  if (s.authError) return 'noAuth'

  // Antes de `error` de proposito: sem cota, o proprio bloqueio de gasto
  // emite um erro no painel, e a cara de `X X` vermelha diria "quebrou"
  // quando a verdade e "acabou a cota e ele esta esperando" — que se resolve
  // sozinho na virada da janela.
  if (s.outOfTokens) return 'recharging'

  if (s.error) return 'error'

  // O turno esta travado esperando um clique seu — o caso mais urgente do
  // uso normal, sobretudo com o painel fechado, onde nao ha outro aviso.
  if (s.awaitingPermission) return 'waiting'

  // Acima de `thinking` de proposito: se ele olhou a sua tela, isso e o mais
  // importante a mostrar naquele instante — e a unica forma de voce perceber
  // que uma captura aconteceu.
  if (s.justLooked) return 'looking'

  // Agindo na maquina tem cara propria: distingue de so gerar texto.
  if (s.toolRunning) return 'working'
  if (s.streaming) return 'thinking'

  // Aviso de "terminei" so faz sentido com o painel fechado; aberto, a
  // resposta ja esta na tela.
  if (s.justFinished && !s.panelOpen) return 'done'

  if (s.panelOpen) return 'attentive'
  if (s.away) return 'sleeping'

  // Nada do agente e nada urgente rolando: espaco para a personalidade —
  // sorteada em `main/creature.ts` a cada parada, ou a cara neutra de sempre.
  return s.idleExpression ?? 'idle'
}
