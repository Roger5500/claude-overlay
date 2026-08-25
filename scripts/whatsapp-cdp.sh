#!/usr/bin/env bash
#
# Abre o WhatsApp Web num Chromium com a porta de depuracao (CDP) ligada.
#
# Por que isto existe: o caminho rapido e preciso de responder no WhatsApp
# (ver src/main/cdp.ts / whatsappDom.ts) fala com o DOM da pagina via Chrome
# DevTools Protocol, e isso so funciona se o Chromium foi iniciado com
# --remote-debugging-port. O Chromium so ativa esse recurso NO ARRANQUE — nao
# da' para ligar depois num que ja esta aberto. Este script sobe um do jeito
# certo.
#
# Perfil DEDICADO, separado do seu Chrome do dia a dia — e nao mais o perfil
# padrao do sistema. Versoes recentes do Chrome/Chromium RECUSAM
# --remote-debugging-port no perfil padrao ("DevTools remote debugging
# requires a non-default data directory"), por seguranca: um Chrome com CDP
# aberto da controle total sobre qualquer sessao logada nele, entao a Google
# passou a exigir um perfil separado para isso — nao da para contornar com
# outra flag. Por isso este script sempre passa --user-data-dir apontando
# para um perfil so deste app.
#
# Na PRIMEIRA vez isso significa escanear o QR code do WhatsApp de novo,
# porque o perfil comeca vazio — da segunda em diante a sessao fica salva
# ali (e' sempre a mesma pasta), como qualquer perfil normal do Chrome.
#
# Uso:
#   ./scripts/whatsapp-cdp.sh          # porta padrao 9222
#   OVERLAY_CDP_PORT=9333 ./scripts/whatsapp-cdp.sh
#
# A porta so escuta em 127.0.0.1 (localhost) — nada da sua rede alcanca isto.

set -euo pipefail

PORT="${OVERLAY_CDP_PORT:-9222}"

# Pasta do perfil dedicado. Quando o app sobe este script (ensureCdpChromium
# em src/main/cdp.ts), ele passa OVERLAY_CDP_PROFILE_DIR calculado por
# `app.getPath('userData')` — a mesma pasta que o resto do app usa (ver
# `autostart.ts`), e a fonte de verdade unica. Sem essa variavel (rodando o
# script na mao), calcula o mesmo caminho por conta propria.
if [ -n "${OVERLAY_CDP_PROFILE_DIR:-}" ]; then
  PROFILE_DIR="$OVERLAY_CDP_PROFILE_DIR"
else
  if [ "$(uname -s)" = "Darwin" ]; then
    CONFIG_HOME="$HOME/Library/Application Support"
  else
    CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
  fi
  PROFILE_DIR="$CONFIG_HOME/claude-overlay/chrome-cdp-profile"
fi
mkdir -p "$PROFILE_DIR"

# Acha o binario do Chromium/Chrome. Nomes variam por distro no Linux; no
# macOS o app fica em /Applications, com espaco no nome do binario (por isso
# os dois ultimos candidatos sao caminho fixo, nao nome de PATH).
CHROMIUM_BIN=""
for cand in \
  chromium chromium-browser /usr/lib/chromium/chromium google-chrome \
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  "/Applications/Chromium.app/Contents/MacOS/Chromium"; do
  if command -v "$cand" >/dev/null 2>&1; then
    CHROMIUM_BIN="$(command -v "$cand")"
    break
  fi
  [ -x "$cand" ] && CHROMIUM_BIN="$cand" && break
done

if [ -z "$CHROMIUM_BIN" ]; then
  echo "Nao achei o Chromium/Chrome. Instale o Chromium (Linux: sudo apt install chromium) ou o Google Chrome (macOS: https://www.google.com/chrome/)." >&2
  exit 1
fi

# Se ja houver algo escutando na porta, provavelmente ja esta rodando do
# jeito certo — so avisa e sai, para nao subir uma segunda instancia.
# `lsof` funciona em macOS e Linux; `ss` fica como alternativa so-Linux para
# quando `lsof` nao estiver instalado.
port_is_listening() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1
    return $?
  fi
  if command -v ss >/dev/null 2>&1; then
    ss -ltn "sport = :$PORT" 2>/dev/null | grep -q ":$PORT"
    return $?
  fi
  return 1
}

if port_is_listening; then
  echo "Ja ha um Chromium/Chrome com a porta de debug $PORT ativa. Nada a fazer."
  exit 0
fi

echo "Subindo o Chromium com CDP na porta $PORT (perfil: $PROFILE_DIR) e abrindo o WhatsApp Web..."
exec "$CHROMIUM_BIN" \
  --user-data-dir="$PROFILE_DIR" \
  --remote-debugging-port="$PORT" \
  --remote-allow-origins="http://127.0.0.1:$PORT" \
  --no-first-run --no-default-browser-check \
  https://web.whatsapp.com
