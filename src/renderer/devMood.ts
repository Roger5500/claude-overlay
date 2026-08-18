import { EYES, type MascotMood } from '../shared/mascot.js'

/**
 * Expressao forcada por `?mood=` na URL, apenas em desenvolvimento.
 *
 * Existe porque alguns estados (erro, falta de credencial) nao dao para
 * provocar de forma limpa, e porque permite varrer todas as caras numa
 * passada de screenshots. Em producao e sempre `null`.
 */
export const forcedMood: MascotMood | null = (() => {
  if (!import.meta.env.DEV) return null
  const value = new URLSearchParams(window.location.search).get('mood')
  return value && value in EYES ? (value as MascotMood) : null
})()
