/**
 * Geometria do mascote do Claude (o "bichinho" de blocos com olhos `> <`).
 *
 * Fonte unica de verdade compartilhada entre o desenho (SVG no renderer) e o
 * recorte da janela (`setShape` no main). Como a silhueta e feita so de
 * retangulos alinhados aos eixos, o recorte fica exato — nada de aproximar
 * curvas — e o desenho nunca sai da regiao clicavel.
 *
 * Coordenadas num grid de VIEW_W x VIEW_H; converta com `mascotShapeRects`.
 */

export const VIEW_W = 100
export const VIEW_H = 86

// Corpo e abas laterais
const BODY_LEFT = 8
const BODY_RIGHT = 92
const TAB_TOP = 42
const TAB_BOTTOM = 53

// Pernas: recortes na base
export const LEG_TOP = 64
const LEGS: Array<[number, number]> = [
  [8, 20],
  [26, 40],
  [60, 74],
  [80, 92]
]

/**
 * Corpo sem as pernas (tronco + abas laterais).
 *
 * Corpo e pernas sao desenhados separados para as pernas poderem se mexer no
 * ciclo de caminhada. Elas so ENCOLHEM (levantam do chao), nunca crescem nem
 * saem do lugar, entao continuam dentro do recorte estatico da janela.
 */
export const BODY_PATH = 'M 8 0 H 92 V 42 H 100 V 53 H 92 V 64 H 8 V 53 H 0 V 42 H 8 Z'

/** As quatro pernas, para o renderer desenhar e animar uma a uma. */
export const LEG_RECTS: Array<{ x: number; width: number }> = LEGS.map(([x0, x1]) => ({
  x: x0,
  width: x1 - x0
}))

export const LEG_HEIGHT = VIEW_H - LEG_TOP

/**
 * Expressoes do mascote, da mais urgente para a mais calma. A ordem de
 * precedencia entre elas mora em `renderer/mood.ts`.
 *
 * `curious`, `content` e `bored` sao "expressoes de personalidade": nao vem
 * do agente, e sim do proprio motor de comportamento (`main/creature.ts`),
 * sorteadas enquanto ele passeia sem nada mais acontecendo — e o que evita
 * que ele fique com a mesma cara o tempo todo fora do chat.
 */
export type MascotMood =
  | 'held'
  | 'noAuth'
  | 'error'
  | 'recharging'
  | 'waiting'
  | 'looking'
  | 'working'
  | 'thinking'
  | 'done'
  | 'attentive'
  | 'sleeping'
  | 'curious'
  | 'content'
  | 'bored'
  | 'idle'

export interface EyePair {
  left: string
  right: string
  stroke: number
  /**
   * Presente so na familia de blocos (ver `blockEyes`). Duas expressoes que
   * declaram `block` sao a mesma barra em alturas diferentes, entao a troca
   * entre elas pode ser INTERPOLADA — o renderer usa isso para nao cortar.
   */
  block?: BlockEye
}

/** Uma barra vertical de olho, descrita pelas pontas em vez de por um `d`. */
export interface BlockEye {
  top: number
  bottom: number
}

const EYE_LEFT_X = 22
const EYE_RIGHT_X = 78

/**
 * A barra de referencia da familia: e ela que o renderer desenha para
 * `idle`, `thinking`, `attentive` e `held` — as outras tres sao alcancadas
 * por `transform` (ver `blockTransform`), e nao por outro path.
 */
export const BLOCK_BASE: BlockEye = { top: 21, bottom: 34 }

export const BLOCK_PATH = {
  left: `M ${EYE_LEFT_X} ${BLOCK_BASE.top} V ${BLOCK_BASE.bottom}`,
  right: `M ${EYE_RIGHT_X} ${BLOCK_BASE.top} V ${BLOCK_BASE.bottom}`
}

/**
 * Descreve um olho de bloco pelas pontas, gerando path e `block` juntos.
 *
 * Escrever o `d` a mao aqui daria a chance de o path e os numeros do morph
 * discordarem — e a discordancia so apareceria no meio de uma transicao, que
 * e o lugar mais dificil de notar um bug de desenho.
 */
function blockEyes(top: number, bottom: number, stroke: number): EyePair {
  return {
    left: `M ${EYE_LEFT_X} ${top} V ${bottom}`,
    right: `M ${EYE_RIGHT_X} ${top} V ${bottom}`,
    stroke,
    block: { top, bottom }
  }
}

/**
 * O `transform` que leva a barra canonica ate `eye`.
 *
 * So mexe em Y: escalar verticalmente uma barra vertical muda a altura sem
 * tocar na largura (que vem do `stroke`, horizontal), entao o bloco continua
 * com a mesma espessura durante todo o percurso.
 */
export function blockTransform(eye: BlockEye): string {
  const baseHeight = BLOCK_BASE.bottom - BLOCK_BASE.top
  const height = eye.bottom - eye.top
  const dy = (eye.top + eye.bottom) / 2 - (BLOCK_BASE.top + BLOCK_BASE.bottom) / 2
  return `translateY(${dy}px) scaleY(${(height / baseHeight).toFixed(4)})`
}

/**
 * Olhos por expressao. Cada olho e uma unica string de path — subpaths
 * multiplos (`M ... M ...`) dao conta ate do `X`, sem precisar de array.
 *
 * Os olhos vivem entre y=20 e y=42, bem dentro do corpo (que vai ate y=64),
 * entao podem derivar e tremer sem encostar no recorte da janela.
 *
 * Trocar de expressao usa dois caminhos, escolhidos por `block`:
 * dentro da familia de blocos a mudanca e interpolada (mesma barra, outra
 * altura); entre formas diferentes ela acontece atras de uma piscada, porque
 * um `X` e um sorriso nao tem como se corresponder ponto a ponto.
 */
export const EYES: Record<MascotMood, EyePair> = {
  // Susto de quem foi pego no colo: blocos mais altos e um pouco mais estreitos.
  held: blockEyes(18, 38, 9),
  // A cara canonica do mascote: dois blocos pretos.
  //
  // Truque de desenho usado nesta familia: um segmento vertical com traco
  // grosso e ponta reta (`butt`) vira um retangulo cheio — a largura vem do
  // `stroke`, a altura do comprimento do segmento. Assim o bloco cabe no
  // mesmo mecanismo de path das outras expressoes, sem caso especial.
  idle: blockEyes(21, 34, 10),
  // Mesmos blocos, erguidos: "olhando para cima, pensando".
  thinking: blockEyes(18, 29, 10),
  // Mesmos blocos, mais altos: painel aberto, atencao em voce.
  attentive: blockEyes(19, 36, 11),
  // fendas concentradas: mexendo na maquina
  working: { left: 'M 17 31 H 31', right: 'M 69 31 H 83', stroke: 8 },
  // arregalados: precisa da sua resposta
  waiting: { left: 'M 18 21 H 30 V 41 H 18 Z', right: 'M 70 21 H 82 V 41 H 70 Z', stroke: 5 },
  // pupila grande e cheia: o instante em que ele fotografa a sua janela.
  // Preenchido (nao contornado) para nao ser confundido com o `waiting`.
  looking: {
    left: 'M 18 24 H 30 V 38 H 18 Z',
    right: 'M 70 24 H 82 V 38 H 70 Z',
    stroke: 13
  },
  // `^ ^` felizes
  done: { left: 'M 17 36 L 24 26 L 31 36', right: 'M 69 36 L 76 26 L 83 36', stroke: 7 },
  // tracinhos baixos
  sleeping: { left: 'M 18 37 H 30', right: 'M 70 37 H 82', stroke: 6 },
  // Esperando a cota voltar: ele dorme. Os mesmos tracinhos baixos do
  // `sleeping` de proposito — quem conta que a espera e por token e o balao de
  // pensamento com a moeda, nao a cara. Duas animacoes dizendo a mesma coisa
  // ao mesmo tempo competiriam entre si.
  recharging: { left: 'M 18 37 H 30', right: 'M 70 37 H 82', stroke: 6 },
  // `X X`
  error: {
    left: 'M 18 22 L 30 40 M 30 22 L 18 40',
    right: 'M 70 22 L 82 40 M 82 22 L 70 40',
    stroke: 6
  },
  // assimetrico: nao entendi como entrar
  noAuth: { left: 'M 18 31 H 30', right: 'M 82 22 L 70 31 L 82 40', stroke: 6 },
  // olho arregalado (oval): "reparou" em algo antes de escolher para onde ir
  curious: {
    left: 'M 19 31 A 5 8 0 1 0 29 31 A 5 8 0 1 0 19 31',
    right: 'M 71 31 A 5 8 0 1 0 81 31 A 5 8 0 1 0 71 31',
    stroke: 4
  },
  // sorriso raso e calmo — mais relaxado que o `done`, sem o pico agudo
  content: { left: 'M 17 32 Q 24 27 31 32', right: 'M 69 32 Q 76 27 83 32', stroke: 6 },
  // palpebra caida, olhando de lado: parado ha muitas pausas seguidas
  bored: { left: 'M 18 28 L 30 33', right: 'M 82 28 L 70 33', stroke: 6 }
}

export interface ShapeRect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Decompoe a silhueta em retangulos, em pixels, para uma caixa `size` x `size`.
 * O mascote e mais largo que alto: ocupa toda a largura e fica centrado
 * verticalmente.
 *
 * `origin` desloca tudo, para quando o mascote nao esta sozinho na janela
 * (por exemplo dividindo espaco com o balao de fala).
 */
export function mascotShapeRects(size: number, origin = { x: 0, y: 0 }): ShapeRect[] {
  const s = size / VIEW_W
  const offsetY = Math.round((size - VIEW_H * s) / 2) + origin.y
  const px = (v: number): number => Math.round(v * s)
  const band = (x0: number, x1: number, y0: number, y1: number): ShapeRect => ({
    x: origin.x + px(x0),
    y: offsetY + px(y0),
    width: px(x1) - px(x0),
    height: px(y1) - px(y0)
  })

  return [
    band(BODY_LEFT, BODY_RIGHT, 0, TAB_TOP), // corpo acima das abas
    band(0, VIEW_W, TAB_TOP, TAB_BOTTOM), // faixa das abas laterais
    band(BODY_LEFT, BODY_RIGHT, TAB_BOTTOM, LEG_TOP), // corpo abaixo das abas
    ...LEGS.map(([x0, x1]) => band(x0, x1, LEG_TOP, VIEW_H))
  ]
}
