import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { app } from 'electron'

/**
 * Iniciar junto com a sessao.
 *
 * Dois caminhos, por plataforma, e nenhum dos dois depende de app
 * empacotado/assinado:
 *
 * - **macOS**: um LaunchAgent do `launchd` em `~/Library/LaunchAgents/`,
 *   apontando direto pro binario do Electron que ja existe em
 *   `node_modules/`. `app.setLoginItemSettings()` do proprio Electron faria
 *   isso sem arquivo nenhum, mas so funciona de verdade em build empacotado
 *   e assinado — em `npm run dev`/`npm start` (sem assinatura) ela falha
 *   calada, sem excecao nem log util. Como este projeto nao empacota nem
 *   assina (certificado de desenvolvedor Apple + notarizacao, esforco
 *   grande demais para um app pessoal), o LaunchAgent resolve do mesmo
 *   jeito que o Linux resolve: sem depender de o SO aceitar o app como esta
 *   hoje.
 * - **Linux**: autostart do padrao XDG — larga um `.desktop` em
 *   `~/.config/autostart/`, que XFCE, GNOME e KDE leem.
 *
 * A preferencia guardada no electron-store e a fonte de verdade, e
 * `syncAutostart` e chamado a cada inicializacao: se alguem apagar os arquivos
 * na mao, ou o projeto mudar de pasta, eles se corrigem sozinhos.
 */

const DESKTOP_FILE = 'claude-overlay.desktop'
const LAUNCHER_FILE = 'autostart-launch.sh'
const LAUNCH_AGENT_LABEL = 'com.claudeoverlay.autostart'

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

function launchAgentPath(): string {
  return join(homedir(), 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`)
}

/** Endereco do agente perante o launchd: dominio GUI do usuario + label. */
function launchAgentTarget(): string {
  return `${launchAgentDomain()}/${LAUNCH_AGENT_LABEL}`
}

function launchAgentDomain(): string {
  return `gui/${process.getuid?.() ?? 0}`
}

/** Escapa os caracteres reservados do XML antes de embutir caminhos no plist. */
function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * `ProgramArguments` aponta direto pro binario do Electron que ja existe em
 * `node_modules/` (mesmo par binario+pasta que `launcherScript()` usa no
 * Linux) — nada aqui depende de empacotamento.
 *
 * `KeepAlive.SuccessfulExit=false` relanca sozinho se o processo cair com
 * erro, mas nao quando a saida e limpa: `app.quit()` pelo menu da bandeja
 * sai com codigo 0 e nao deve reabrir o app na hora.
 */
function launchAgentPlist(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key><string>${LAUNCH_AGENT_LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${xmlEscape(process.execPath)}</string>`,
    `    <string>${xmlEscape(app.getAppPath())}</string>`,
    '  </array>',
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key>',
    '  <dict><key>SuccessfulExit</key><false/></dict>',
    '  <key>ProcessType</key><string>Interactive</string>',
    '</dict>',
    '</plist>',
    ''
  ].join('\n')
}

/**
 * `launchctl` e sempre "melhor esforco" aqui: um `bootout` de algo que ja
 * nao esta carregado falha, e tudo bem — e o estado que a gente queria de
 * qualquer jeito. Nunca deve derrubar o app por causa disso.
 */
function launchctl(...args: string[]): boolean {
  try {
    execFileSync('launchctl', args, { stdio: 'ignore' })
    return true
  } catch {
    // idempotente por natureza — ignorar.
    return false
  }
}

function isLaunchAgentLoaded(): boolean {
  try {
    execFileSync('launchctl', ['print', launchAgentTarget()], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** Cria ou remove os arquivos de autostart para bater com a preferencia. */
export function syncAutostart(enabled: boolean): void {
  if (process.platform === 'darwin') {
    try {
      const plistPath = launchAgentPath()
      if (enabled) {
        mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true })

        const next = launchAgentPlist()
        let previous: string | null = null
        try {
          previous = readFileSync(plistPath, 'utf8')
        } catch {
          // Primeira vez — sem arquivo anterior.
        }

        if (previous !== next) {
          // So descarrega e recarrega quando o conteudo muda de fato
          // (caminho do Electron ou do projeto mudou). Isto e essencial:
          // quando o processo atual foi o proprio LaunchAgent quem subiu
          // (o caso normal, todo login), um `bootout` incondicional aqui
          // manda SIGTERM pro job — ou seja, pro processo que esta correndo
          // este codigo agora mesmo. Sem mudanca nenhuma no plist, nao ha
          // motivo pra mexer no launchd.
          writeFileSync(plistPath, next, 'utf8')
          launchctl('bootout', launchAgentTarget())
          launchctl('bootstrap', launchAgentDomain(), plistPath)
        } else if (!isLaunchAgentLoaded()) {
          // Conteudo igual, mas nunca foi carregado (ex.: acabou de ligar a
          // preferencia agora). So bootstrap — nao ha nada pra descarregar.
          launchctl('bootstrap', launchAgentDomain(), plistPath)
        }
      } else {
        launchctl('bootout', launchAgentTarget())
        rmSync(plistPath, { force: true })
      }
    } catch (err) {
      console.warn('Nao foi possivel ajustar o autostart:', err)
    }
    return
  }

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
