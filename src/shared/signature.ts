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
 *
 * **De proposito, uma UNICA linha.** A primeira versao tentava desenhar a
 * silhueta inteira do mascote em "pixel art" de 3 linhas com caracteres de
 * bloco por quadrante (▛ ▜ ▘ ▝) — o que so alinha certo em fonte monoespaçada.
 * WhatsApp (como a maioria dos apps de chat) renderiza texto em fonte
 * proporcional, entao as colunas nunca batiam: cada linha desalinhava da
 * anterior e a "carinha" saia com esse aspecto quebrado, tipo garranchado.
 * Uma linha so nao tem coluna nenhuma para desalinhar. Os dois blocos (■)
 * ecoam a cara canonica do mascote (`idle` em `EYES`, mascot.ts: "dois
 * blocos pretos"); os meios-blocos (▐ ▌) emolduram, lembrando o corpo largo e
 * achatado dele. `■` e `▐`/`▌` tambem sao bem mais suportados entre fontes do
 * que os caracteres de quadrante usados antes.
 */

export const MASCOT_SIGNATURE = '▐■  ■▌'

export function withSignature(message: string): string {
  return `${message}\n\n${MASCOT_SIGNATURE}`
}
