import { useEffect, useState } from 'react'
import ChatPanel from './ChatPanel.js'
import Orb from './Orb.js'
import SpeechBubble from './SpeechBubble.js'
import ThoughtBubble from './ThoughtBubble.js'
import { useAgentStream } from './hooks/useAgentStream.js'
import { moodFor } from './mood.js'
import { forcedMood } from './devMood.js'
import type { Corner, CreatureState } from '../shared/ipc.js'

const INITIAL_CREATURE: CreatureState = {
  activity: 'pausing',
  facing: 'left',
  speech: null,
  speechCorner: 'bottom-left',
  away: false,
  outOfTokens: false,
  expression: null,
  quirk: null
}

export default function App(): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [creature, setCreature] = useState<CreatureState>(INITIAL_CREATURE)
  // Mora aqui, e nao no Orb, porque a expressao depende disso: segurar troca a
  // cara do mascote, e quem decide a cara e o `moodFor` abaixo.
  const [held, setHeld] = useState(false)
  const agent = useAgentStream()

  const [panelCorner, setPanelCorner] = useState<Corner>('bottom-right')

  useEffect(
    () =>
      window.overlay.onPanelOpenChanged((state) => {
        setOpen(state.open)
        setPanelCorner(state.corner)
      }),
    []
  )
  useEffect(() => window.overlay.onCreatureChanged(setCreature), [])

  const mood =
    forcedMood ??
    moodFor({
      dragging: held,
      authError: agent.authError,
      error: agent.error,
      awaitingPermission: agent.permission !== null,
      toolRunning: agent.toolRunning,
      streaming: agent.status === 'streaming',
      justFinished: agent.justFinished,
      justLooked: agent.justLooked,
      panelOpen: open,
      // Ausencia real (mouse/teclado parados na maquina toda), vinda do main
      // via powerMonitor — nao um proxy local de atividade no overlay.
      away: creature.away,
      outOfTokens: creature.outOfTokens,
      idleExpression: creature.expression
    })

  function togglePanel(): void {
    void window.overlay.setPanelOpen(!open)
  }

  // O balao da moeda so existe quando ele ja chegou no canto e parou. Enquanto
  // caminha ate la, `activity` ainda e 'walking' e a janela segue pequena —
  // e o que evita a janela crescer no meio do trajeto.
  const dreaming = !open && creature.activity === 'recharging' && creature.outOfTokens

  return (
    <div
      className="app"
      data-layout={
        open ? 'panel' : creature.speech ? 'speech' : dreaming ? 'thought' : 'orb'
      }
      // O CSS empilha e alinha a caixa conforme o canto que o main escolheu,
      // para o desenho bater exatamente com a geometria da janela.
      data-corner={open ? panelCorner : creature.speechCorner}
    >
      {open && (
        <ChatPanel
          messages={agent.messages}
          streaming={agent.status === 'streaming'}
          error={agent.error}
          authError={agent.authError}
          permission={agent.permission}
          onSend={agent.send}
          onCancel={agent.cancel}
          onReset={agent.reset}
          onClose={togglePanel}
          onAnswerPermission={agent.answerPermission}
        />
      )}
      {!open && creature.speech && (
        <SpeechBubble
          utterance={creature.speech}
          corner={creature.speechCorner}
          onDismiss={() => void window.overlay.dismissSpeech()}
          onAnswer={(answer) =>
            void window.overlay.answerSpeech(creature.speech!.contextId, answer)
          }
        />
      )}
      {dreaming && <ThoughtBubble corner={creature.speechCorner} />}
      <Orb
        mood={mood}
        activity={creature.activity}
        facing={creature.facing}
        quirk={creature.quirk}
        onClick={togglePanel}
        onHeldChange={setHeld}
      />
    </div>
  )
}
