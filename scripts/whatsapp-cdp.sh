#!/usr/bin/env bash
#
# Abre o WhatsApp Web num Chromium com a porta de depuracao (CDP) ligada.
#
# Por que isto existe: o mascote responde no WhatsApp Web atraves do MCP do
# Playwright (`mcp__playwright__*`, ver `--cdp-endpoint` em src/main/agent.ts),
# que fala com a pagina via Chrome DevTools Protocol — e isso so funciona se
# o Chromium foi iniciado com --remote-debugging-port. O Chromium so ativa
# esse recurso NO ARRANQUE — nao da' para ligar depois num que ja esta
# aberto. Rode este script (em vez do atalho normal do Chromium) sempre que
# quiser que o mascote consiga agir no WhatsApp Web.
#
# A sua sessao do WhatsApp NAO se perde: ela vive no perfil do Chromium
# (~/.config/chromium/Default), que este script reaproveita. Sem QR code de
# novo, sem "sessao aberta em outro lugar" — desde que voce nao tenha OUTRO
# Chromium aberto no mesmo perfil ao mesmo tempo.
#
# Uso:
#   ./scripts/whatsapp-cdp.sh          # porta padrao 9222
#   OVERLAY_CDP_PORT=9333 ./scripts/whatsapp-cdp.sh
#
# A porta so escuta em 127.0.0.1 (localhost) — nada da sua rede alcanca isto.

set -euo pipefail

PORT="${OVERLAY_CDP_PORT:-9222}"

# Acha o binario do Chromium (nomes variam por distro).
CHROMIUM_BIN=""
for cand in chromium chromium-browser /usr/lib/chromium/chromium google-chrome; do
  if command -v "$cand" >/dev/null 2>&1; then
    CHROMIUM_BIN="$(command -v "$cand")"
    break
  fi
  [ -x "$cand" ] && CHROMIUM_BIN="$cand" && break
done

if [ -z "$CHROMIUM_BIN" ]; then
  echo "Nao achei o Chromium. Instale com: sudo apt install chromium" >&2
  exit 1
fi

# Se ja houver algo escutando na porta, provavelmente ja esta rodando do
# jeito certo — so avisa e sai, para nao subir uma segunda instancia.
if command -v ss >/dev/null 2>&1 && ss -ltn "sport = :$PORT" 2>/dev/null | grep -q ":$PORT"; then
  echo "Ja ha um Chromium com a porta de debug $PORT ativa. Nada a fazer."
  exit 0
fi

echo "Subindo o Chromium com CDP na porta $PORT e abrindo o WhatsApp Web..."
exec "$CHROMIUM_BIN" \
  --remote-debugging-port="$PORT" \
  --remote-allow-origins="http://127.0.0.1:$PORT" \
  https://web.whatsapp.com
