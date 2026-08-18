import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { app } from 'electron'

/**
 * Iniciar junto com a sessao, via autostart do padrao XDG.
 *
 * Nao da para usar `app.setLoginItemSettings()`: no Electron 43 ela e
 * `@platform darwin,win32` e nao faz nada no Linux. O caminho suportado aqui e
 * largar um `.desktop` em `~/.config/autostart/`, que XFCE, GNOME e KDE leem.
 *
 * A preferencia guardada no electron-store e a fonte de verdade, e
 * `syncAutostart` e chamado a cada inicializacao: se alguem apagar os arquivos
 * na mao, ou o projeto mudar de pasta, eles se corrigem sozinhos.
 */

const DESKTOP_FILE = 'claude-overlay.desktop'
const LAUNCHER_FILE = 'autostart-launch.sh'

function autostartDir(): string {
  // Respeita XDG_CONFIG_HOME quando definido, com o padrao ~/.config.
  const configHome = process.env['XDG_CONFIG_HOME'] || join(homedir(), '.config')
  return join(configHome, 'autostart')
}

function desktopFilePath(): string {
  return join(autostartDir(), DESKTOP_FILE)
}

function launcherPath(): string {
  return join(app.getPath('userData'), LAUNCHER_FILE)
}

/**
 * O lancador fica num script separado de proposito.
 *
 * A chave `Exec` do padrao XDG trata `;`, aspas e outros como caracteres
 * reservados — um `sh -c '...'` inline ali e recusado pelo
 * `desktop-file-validate`. Com um script, o `Exec` vira um caminho simples e
 * toda a logica de shell fica onde as regras de citacao sao as normais.
 *
 * Roda a versao **construida** (`out/`), nunca o servidor de dev: o
 * `package.json` aponta `main` para `out/main/index.js` e, sem a variavel
 * `ELECTRON_RENDERER_URL`, `window.ts` carrega o HTML do build.
 */
function launcherScript(): string {
  return [
    '#!/bin/sh',
    '# Gerado pelo Claude Overlay — nao edite, e reescrito a cada inicializacao.',
    '',
    '# O compositor pode ainda nao estar de pe logo no login, e sem compositor a',
    '# janela transparente sai preta. A bandeja tambem precisa de um instante.',
    'sleep 5',
    '',
    '# Se esta variavel vazar da sessao, o binario do Electron roda como Node',
    '# puro, sem interface nenhuma.',
    'unset ELECTRON_RUN_AS_NODE',
    '',
    `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(app.getAppPath())}`,
    ''
  ].join('\n')
}

/**
 * Prepara um valor para a chave `Exec` conforme o padrao XDG: se contiver
 * caractere reservado, vai entre aspas duplas com escape de `"`, `` ` ``,
 * `$` e `\`.
 */
function quoteExecArg(value: string): string {
  if (!/[\s"'\\><~|&;$*?#()`]/.test(value)) return value
  return `"${value.replace(/(["`$\\])/g, '\\$1')}"`
}

function desktopEntry(): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Claude Overlay',
    'Comment=Companheiro flutuante do Claude',
    `Exec=${quoteExecArg(launcherPath())}`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    ''
  ].join('\n')
}

/** Cria ou remove os arquivos de autostart para bater com a preferencia. */
export function syncAutostart(enabled: boolean): void {
  try {
    if (enabled) {
      mkdirSync(autostartDir(), { recursive: true })
      writeFileSync(launcherPath(), launcherScript(), 'utf8')
      chmodSync(launcherPath(), 0o755)
      writeFileSync(desktopFilePath(), desktopEntry(), 'utf8')
    } else {
      rmSync(desktopFilePath(), { force: true })
      rmSync(launcherPath(), { force: true })
    }
  } catch (err) {
    // Nao vale derrubar o app por causa disso — so avisa.
    console.warn('Nao foi possivel ajustar o autostart:', err)
  }
}
