/**
 * Cliente da API REST do Trello — cria tarefas (cards) no board do usuario.
 *
 * Diferente do WhatsApp (sem API oficial acessivel, dai o CDP/DOM em
 * `cdp.ts`/`chatSender.ts`), o Trello tem REST API de verdade: uma key +
 * token da conta do usuario autorizam requisicoes diretas, sem navegador
 * nenhum envolvido — bem mais confiavel que automacao de tela. Credenciais
 * ficam em `trello.secrets.ts` (fora do git, ver `trello.secrets.example.ts`
 * para gerar as suas).
 *
 * Criar um card e' reversivel (da pra apagar depois), entao — diferente de
 * `enviar_mensagem_whatsapp` — esta ferramenta nao passa por confirmacao em
 * `guard.ts`: roda direto, e' o padrao do REGRAS.md.
 */

import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { checkReadPath } from './guard.js'
import {
  TRELLO_API_KEY,
  TRELLO_BOARD_ID,
  TRELLO_DEFAULT_LIST_ID,
  TRELLO_DEFAULT_LIST_NAME,
  TRELLO_TOKEN
} from './trello.secrets.js'

const API_BASE = 'https://api.trello.com/1'
/** Chamadas de metadado (listar listas, criar card): tudo local/rapido do lado do Trello. */
const REQUEST_TIMEOUT_MS = 15_000
/** Upload de arquivo pode demorar mais, principalmente em anexo maior. */
const UPLOAD_TIMEOUT_MS = 30_000

function auth(): string {
  return `key=${TRELLO_API_KEY}&token=${TRELLO_TOKEN}`
}

function configured(): boolean {
  return Boolean(TRELLO_API_KEY && TRELLO_TOKEN && TRELLO_BOARD_ID)
}

interface TrelloList {
  id: string
  name: string
}

/** Faixa Unicode dos acentos combinantes que sobram do NFD (U+0300-U+036F). */
const COMBINING_MARKS = /[\u0300-\u036f]/g

/** Compara nome de lista ignorando maiuscula/minuscula e acento ("em teste" == "Em Teste"). */
function normalize(value: string): string {
  return value.normalize('NFD').replace(COMBINING_MARKS, '').trim().toLowerCase()
}

async function fetchLists(): Promise<TrelloList[]> {
  const res = await fetch(`${API_BASE}/boards/${TRELLO_BOARD_ID}/lists?fields=name&${auth()}`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })
  if (!res.ok) throw new Error(`Trello respondeu ${res.status} ao listar as listas do board`)
  return (await res.json()) as TrelloList[]
}

type ListResult = { ok: true; list: TrelloList } | { ok: false; detail: string }

async function resolveList(nome?: string): Promise<ListResult> {
  if (!nome) return { ok: true, list: { id: TRELLO_DEFAULT_LIST_ID, name: TRELLO_DEFAULT_LIST_NAME } }
  let lists: TrelloList[]
  try {
    lists = await fetchLists()
  } catch (err) {
    return { ok: false, detail: `Falha ao consultar as listas do board: ${(err as Error).message}` }
  }
  const target = normalize(nome)
  const found = lists.find((l) => normalize(l.name) === target) ?? lists.find((l) => normalize(l.name).includes(target))
  if (!found) {
    return {
      ok: false,
      detail: `Nao achei a lista "${nome}" no board. Listas existentes: ${lists.map((l) => l.name).join(', ')}.`
    }
  }
  return { ok: true, list: found }
}

interface CreatedCard {
  id: string
  url: string
}

async function createCard(listId: string, nome: string, descricao?: string): Promise<CreatedCard> {
  const params = new URLSearchParams({ idList: listId, name: nome })
  if (descricao) params.set('desc', descricao)
  const res = await fetch(`${API_BASE}/cards?${params.toString()}&${auth()}`, {
    method: 'POST',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })
  if (!res.ok) throw new Error(`Trello respondeu ${res.status} ao criar o card`)
  const card = (await res.json()) as { id: string; url: string; shortUrl?: string }
  return { id: card.id, url: card.shortUrl ?? card.url }
}

async function attachFile(cardId: string, filePath: string): Promise<string> {
  // Mesma trava que o Read normal usa (guard.ts): nao deixa chave privada
  // virar anexo de card, mesmo esse caminho nao passando pelo hook do SDK.
  const guard = checkReadPath(filePath)
  if (!guard.ok) return `${filePath}: ${guard.reason}`
  try {
    await stat(filePath)
  } catch {
    return `${filePath}: arquivo nao encontrado.`
  }
  const buffer = await readFile(filePath)
  const form = new FormData()
  form.append('file', new Blob([buffer]), basename(filePath))
  try {
    const res = await fetch(`${API_BASE}/cards/${cardId}/attachments?${auth()}`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS)
    })
    if (!res.ok) return `${basename(filePath)}: Trello recusou o anexo (${res.status}).`
    return `${basename(filePath)}: anexado.`
  } catch (err) {
    return `${basename(filePath)}: falha ao enviar (${(err as Error).message}).`
  }
}

async function attachLink(cardId: string, url: string): Promise<string> {
  const params = new URLSearchParams({ url })
  try {
    const res = await fetch(`${API_BASE}/cards/${cardId}/attachments?${params.toString()}&${auth()}`, {
      method: 'POST',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!res.ok) return `${url}: Trello recusou o link (${res.status}).`
    return `${url}: anexado.`
  } catch (err) {
    return `${url}: falha ao anexar (${(err as Error).message}).`
  }
}

export interface AnexoInput {
  /** Caminho absoluto de um arquivo local. */
  caminho?: string
  /** URL para anexar como link. */
  link?: string
}

export interface CriarTarefaInput {
  titulo: string
  descricao?: string
  /** Nome da lista do board. Omitido, cai em `TRELLO_DEFAULT_LIST_NAME`. */
  lista?: string
  anexos?: AnexoInput[]
}

export interface CriarTarefaResult {
  ok: boolean
  detail: string
}

export async function criarTarefaTrello(input: CriarTarefaInput): Promise<CriarTarefaResult> {
  if (!configured()) {
    return {
      ok: false,
      detail:
        'Credenciais do Trello nao configuradas (trello.secrets.ts). Peca ao usuario para gerar key/token em ' +
        'trello.com/power-ups/admin e preencher o arquivo.'
    }
  }

  const listResult = await resolveList(input.lista)
  if (!listResult.ok) return { ok: false, detail: listResult.detail }

  let card: CreatedCard
  try {
    card = await createCard(listResult.list.id, input.titulo, input.descricao)
  } catch (err) {
    return { ok: false, detail: `Falha ao criar o card: ${(err as Error).message}` }
  }

  const anexoResultados: string[] = []
  for (const anexo of input.anexos ?? []) {
    if (anexo.caminho) anexoResultados.push(await attachFile(card.id, anexo.caminho))
    else if (anexo.link) anexoResultados.push(await attachLink(card.id, anexo.link))
  }

  const linhas = [`Card criado em "${listResult.list.name}": ${card.url}`, ...anexoResultados]
  return { ok: true, detail: linhas.join('\n') }
}
