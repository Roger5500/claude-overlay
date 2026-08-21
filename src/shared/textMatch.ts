/**
 * Normalizacao de nome de contato, tolerante a variacao de escrita.
 *
 * Puro, sem `electron` de proposito (mesmo espirito de `agent.ts`/`guard.ts`).
 * Usado por `observer.ts` como chave de dedup de chat observado.
 */

/**
 * Marcas diacriticas (acentos, til, cedilha) que sobram depois de
 * `normalize('NFD')` separar letra e acento.
 *
 * Usa a propriedade Unicode `\p{Diacritic}` em vez de uma faixa de escapes
 * `̀-ͯ`: aqueles caracteres sao invisiveis no editor e faceis de
 * corromper ao copiar/colar, enquanto esta forma diz o que faz e cobre
 * marcas fora da faixa basica. Exige a flag `u` e ES2018+ (o projeto compila
 * para ES2022).
 */
const DIACRITICS = /\p{Diacritic}/gu

/** Minusculas, sem acento, espacos colapsados e aparados. */
export function normalizeContact(raw: string): string {
  return raw.normalize('NFD').replace(DIACRITICS, '').toLowerCase().replace(/\s+/g, ' ').trim()
}
