/**
 * Molde de `trello.secrets.ts` — esse arquivo (o de verdade) fica fora do
 * git de proposito (ver .gitignore), porque carrega credencial de conta.
 *
 * Para configurar numa maquina nova:
 * 1. https://trello.com/power-ups/admin -> "New" -> cria um Power-Up
 *    qualquer -> aba "API Key" -> "Generate a new API Key".
 * 2. Com a key em maos, abra (trocando SUA_KEY):
 *    https://trello.com/1/authorize?expiration=never&scope=read,write&response_type=token&key=SUA_KEY
 *    Clique "Allow" e copie o token que aparecer.
 * 3. Board id e o trecho depois de trello.com/b/ na URL do board.
 * 4. Lista padrao: GET
 *    https://api.trello.com/1/boards/SEU_BOARD/lists?key=SUA_KEY&token=SEU_TOKEN&fields=name
 *    e pegue o `id` da lista que voce quer usar por padrao.
 *
 * Copie este arquivo para `trello.secrets.ts` e preencha os quatro campos.
 */
export const TRELLO_API_KEY = ''
export const TRELLO_TOKEN = ''
export const TRELLO_BOARD_ID = ''
export const TRELLO_DEFAULT_LIST_ID = ''
export const TRELLO_DEFAULT_LIST_NAME = ''
