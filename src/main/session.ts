/**
 * Deteccao da sessao grafica (X11 vs Wayland).
 *
 * Modulo a parte, e nao direto em `index.ts`, porque tanto o boot
 * (`index.ts`, para o aviso no console) quanto a bandeja (`tray.ts`, para o
 * item visivel no menu) precisam do resultado — e `tray.ts` importar de
 * `index.ts` criaria um ciclo (`index -> tray -> index`).
 *
 * Existe porque o app depende de X11 de ponta a ponta (`xdotool`, o recorte
 * de janela via `setShape`, a captura de janela por titulo, o posicionamento
 * absoluto) e nenhum desses caminhos tem equivalente funcional sob Wayland
 * puro. Sem essa deteccao, rodar na sessao errada degrada tudo de forma
 * silenciosa — o mascote nao anda, perde percepcao, falha ao capturar a tela
 * — sem nenhum aviso de que a causa e a sessao, nao um bug.
 */
export function isWaylandSession(): boolean {
  const sessionType = process.env['XDG_SESSION_TYPE']
  // XDG_SESSION_TYPE, setado pelo gerenciador de login, e o sinal direto
  // quando presente. WAYLAND_DISPLAY e o fallback para quando essa variavel
  // nao foi exportada mas o socket Wayland existe mesmo assim.
  if (sessionType) return sessionType.toLowerCase() === 'wayland'
  return Boolean(process.env['WAYLAND_DISPLAY'])
}
