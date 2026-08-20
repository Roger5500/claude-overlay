/**
 * A "carinha" do mascote anexada ao fim de toda mensagem que ele manda no
 * WhatsApp — e' o que deixa claro pra quem recebe que foi o bichinho que
 * escreveu aquilo, nao a pessoa digitando de verdade.
 *
 * Isto e' aplicado em codigo, e nao pedido ao modelo via prompt: assim a
 * assinatura sai igual sempre, sem depender do Claude lembrar de incluir (ou
 * reformular) ela a cada chamada.
 *
 * Mora em `shared/` (puro, sem `electron`) porque tem dois consumidores em
 * lados opostos: `chatSender.ts`, que digita a mensagem de fato, e
 * `agent.ts`, que monta o card de confirmacao com o texto EXATO que sera
 * enviado — nunca aprovar uma coisa e mandar outra. Se isto morasse em
 * `chatSender.ts`, importa-lo de `agent.ts` arrastaria junto
 * `chatLocator` -> `vision`/`window` -> `electron`, quebrando a propriedade
 * documentada de `agent.ts` de rodar num script Node puro, sem janela.
 */

export const MASCOT_SIGNATURE = '▐▛███▜▌\n ▜█████▛▘\n  ▘▘ ▝▝'

export function withSignature(message: string): string {
  return `${message}\n\n${MASCOT_SIGNATURE}`
}
