/**
 * Comparacao de nomes de contato, tolerante a variacao de escrita.
 *
 * Puro, sem `electron` de proposito (mesmo espirito de `agent.ts`/`guard.ts`):
 * reaproveitado tanto por `chatLocator.ts` (decidir se um resultado de busca
 * do WhatsApp Web "e" o contato pedido) quanto por `agent.ts` (chave da
 * memoria de aprovacao por contato) — os dois precisam da MESMA nocao de
 * "mesmo nome", senao um lugar podia achar que e o mesmo contato e o outro
 * nao.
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

/**
 * Dois nomes "provavelmente" se referem a mesma pessoa: iguais depois de
 * normalizar, ou toda palavra do nome mais curto aparece como palavra
 * inteira no mais longo (ex.: "Roger" casa com "Roger Botelho", mas "Rog"
 * nao casa com "Roger" — precisa ser a palavra inteira, nao um prefixo
 * qualquer, para nao virar permissivo demais).
 */
export function namesLikelyMatch(a: string, b: string): boolean {
  const na = normalizeContact(a)
  const nb = normalizeContact(b)
  if (!na || !nb) return false
  if (na === nb) return true

  const [shorter, longer] = na.length <= nb.length ? [na, nb] : [nb, na]
  const longerWords = new Set(longer.split(' '))
  return shorter.split(' ').every((word) => longerWords.has(word))
}
