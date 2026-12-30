import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  Activity, ArrowUp, AudioLines, Cpu, Database, FlaskConical, FolderSearch, Grid2X2, Keyboard, MemoryStick, MessageCirclePlus, Mic,
  PanelRightClose, PanelRightOpen, Sparkles, Square,
} from 'lucide-react';
import { ActivityPanel, panelTabs } from './ActivityPanel';
import { BurgerFace, BurgerOrb, Waveform } from './BurgerOrb';
import { assistant, desktop, formatLibrarySize } from './local';
import { KnowledgeDashboard } from './KnowledgeDashboard';
import { LauncherPanel } from './LauncherPanel';
import { ComputerFiles } from './ComputerFiles';
import { metrics, openingMessage, previewReply, voiceLabels } from './preview';
import type { ChatMessage, Command, PanelView, VoiceState } from './preview';
import type { Answer, SystemSnapshot } from '../backend/src/contracts';

const commandTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const wait = (ms: number) => new Promise<void>((done) => window.setTimeout(done, ms));

interface Operation {
  token: string;
  commandId?: number;
}

export function App() {
  const [voice, setVoice] = useState<VoiceState>('idle');
  const [panelOpen, setPanelOpen] = useState(true);
  const [panelView, setPanelView] = useState<PanelView>('chat');
  const [activeSection, setActiveSection] = useState<PanelView | 'voice'>('voice');
  const [messages, setMessages] = useState<ChatMessage[]>([openingMessage]);
  const [commands, setCommands] = useState<Command[]>([]);
  const [latestReply, setLatestReply] = useState('');
  const [input, setInput] = useState('');
  const [system, setSystem] = useState<SystemSnapshot>();
  const [knowledgeOpen,setKnowledgeOpen]=useState(false);
  const [launcherOpen,setLauncherOpen]=useState(false);
  const [filesOpen,setFilesOpen]=useState(false);
  const session=useRef(crypto.randomUUID());
  const nextCommandId = useRef(1);
  const active = useRef<Operation | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const micRef = useRef<HTMLButtonElement>(null);
  const panelToggleRef = useRef<HTMLButtonElement>(null);

  const listening = voice === 'listening';
  const busy = voice === 'thinking' || voice === 'speaking';
  const commandBlocked = busy || (desktop && listening);
  const voiceButtonLabel = desktop ? (listening ? 'Stop listening' : 'Start listening') : (listening ? 'Finish mock listening' : 'Start mock listening');
  const shownMetrics = desktop ? system : metrics;

  useEffect(() => {
    if (!desktop) return;
    let live = true;
    let pending = false;
    async function refresh() {
      if (pending) return;
      pending = true;
      try {
        const stats = await assistant.system();
        if (live) setSystem(stats);
      } catch {
        if (live) setSystem(undefined);
      } finally {
        pending = false;
      }
    }
    void refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => { live = false; window.clearInterval(timer); };
  }, []);

  function updateCommand(id: number, status: Command['status']) {
    setCommands((current) => current.map((command) => command.id === id ? { ...command, status } : command));
  }

  function showReply(reply: Answer, id: string) {
    setMessages((current) => [...current, { id, author: 'Burger', ...reply }]);
    setLatestReply(reply.text);
  }

  async function runCommand(value: string, source: Command['source'] = 'Typed') {
    const text = value.trim();
    if (!text || active.current) return;

    const command: Command = {
      id: nextCommandId.current++,
      text,
      source,
      status: 'Running',
      time: commandTime.format(new Date()),
    };

    setCommands((current) => [command, ...current]);
    setMessages((current) => [...current, { id: `prompt-${command.id}`, author: 'You', text }]);
    const operation = { token: crypto.randomUUID(), commandId: command.id };
    active.current = operation;
    setVoice('thinking');

    try {
      let reply: Answer;
      if (desktop) reply = await assistant.ask(operation.token, text,session.current);
      else {
        await wait(850);
        reply = { text: previewReply(text), origin: 'unavailable', sources: [] };
      }
      if (active.current !== operation) return;
      updateCommand(command.id, desktop && reply.origin === 'unavailable' ? 'Failed' : 'Completed');
      showReply(reply, `reply-${command.id}`);
      setVoice('speaking');

      if (desktop && source === 'Voice') await assistant.speak(operation.token, reply.text).catch(() => {});
      else await wait(1250);
    } catch (error) {
      if (active.current !== operation) return;
      const text = error instanceof Error ? error.message : String(error);
      updateCommand(command.id, 'Failed');
      showReply({ text, origin: 'unavailable', sources: [] }, `error-${command.id}`);
    } finally {
      if (active.current === operation) {
        active.current = null;
        setVoice('idle');
      }
    }
  }

  function submitCommand(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!input.trim() || commandBlocked || active.current) return;
    void runCommand(input);
    setInput('');
  }

  async function toggleVoice() {
    if (listening) {
      if (desktop) stopVoice();
      else void runCommand('Check system status', 'Voice');
      return;
    }
    if (voice !== 'idle' || active.current) return;
    setVoice('listening');
    if (!desktop) return;

    const operation = { token: crypto.randomUUID() };
    active.current = operation;
    try {
      const text = await assistant.listen(operation.token);
      if (active.current !== operation) return;
      if (text) {
        active.current = null;
        void runCommand(text, 'Voice');
      } else {
        showReply({ text: 'I didn’t catch that. Try again or type a command.', origin: 'unavailable', sources: [] }, operation.token);
      }
    } catch (error) {
      if (active.current === operation) {
        showReply({ text: error instanceof Error ? error.message : String(error), origin: 'unavailable', sources: [] }, operation.token);
      }
    } finally {
      if (active.current === operation) {
        active.current = null;
        setVoice('idle');
      }
    }
  }

  function stopVoice() {
    const operation = active.current;
    active.current = null;
    if (voice === 'thinking' && operation?.commandId !== undefined) updateCommand(operation.commandId, 'Cancelled');
    if (desktop && operation) void assistant.cancel(operation.token).catch(() => {});
    setVoice('idle');
  }

  function showPanel(view: PanelView) {
    setPanelOpen(true);
    setPanelView(view);
    setActiveSection(view);
  }

  function closePanel() {
    setPanelOpen(false);
    setActiveSection('voice');
    panelToggleRef.current?.focus();
  }

  const onKeyboardShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (knowledgeOpen || launcherOpen || filesOpen || event.defaultPrevented || event.repeat || event.isComposing) return;

    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      inputRef.current?.focus();
    }

    if (event.key === 'Escape' && voice !== 'idle') {
      event.preventDefault();
      stopVoice();
    }

    if (event.code === 'Space' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, button, select, a, [contenteditable="true"]')) return;
      if (busy) return;
      event.preventDefault();
      void toggleVoice();
    }
  });

  useEffect(() => {
    const handler = (event: KeyboardEvent) => onKeyboardShortcut(event);
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  const shortReply = latestReply.length > 150 ? `${latestReply.slice(0, 145).trimEnd()}…` : latestReply;
  const headline = listening ? 'I’m listening…' : voice === 'thinking' ? 'One moment…' : shortReply || 'Hey, I’m Burger.';
  const hint = listening
    ? (desktop ? 'Speak your command. Burger will send it when you pause.' : 'Use the mic button again to send a sample voice command.')
    : 'Tap the mic or type a command to get started.';

  return (
    <div className="app-shell" data-voice={voice}>
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark"><BurgerFace /></span>
          <span className="brand-name">Burger</span>
          <span className="brand-divider" aria-hidden="true" />
          <span className="brand-tagline">Desktop assistant</span>
        </div>
        {desktop ? (
          <div className="topbar-tools">
            <button type="button" className="preview-badge library-badge" onClick={() => setFilesOpen(true)}>
              <FolderSearch size={14} aria-hidden="true" /> Computer Files
            </button>
            <button type="button" className="preview-badge library-badge" onClick={() => setLauncherOpen(true)}>
              <Grid2X2 size={14} aria-hidden="true" /> Apps &amp; Websites
            </button>
            <button type="button" className="preview-badge library-badge" onClick={() => setKnowledgeOpen(true)}>
              <Database size={14} aria-hidden="true" /> Knowledge &amp; Memory
            </button>
          </div>
        ) : (
          <span className="preview-badge" title="Voice, commands, and system readings are simulated">
            <FlaskConical size={14} aria-hidden="true" /> Preview mode
          </span>
        )}
      </header>

      <div className="workspace">
        <nav className="tool-rail" aria-label="Workspace">
          <button
            type="button"
            className="rail-button"
            aria-pressed={activeSection === 'voice'}
            aria-label="Voice console"
            title="Voice console"
            onClick={() => {
              setActiveSection('voice');
              micRef.current?.focus();
            }}
          >
            <AudioLines size={21} />
          </button>
          <span className="rail-divider" aria-hidden="true" />
          {panelTabs.map(({ id, label, Icon }) => (
            <button key={id} type="button" className="rail-button" aria-pressed={activeSection === id} aria-label={label} title={label} onClick={() => showPanel(id)}>
              <Icon size={20} />
            </button>
          ))}
          {desktop && <button type="button" className="rail-button" aria-label="New conversation" title="New conversation"
            disabled={commandBlocked} onClick={()=>{
              session.current=crypto.randomUUID();
              setMessages([openingMessage]);setCommands([]);setLatestReply('');
              showPanel('chat');
            }}><MessageCirclePlus size={20}/></button>}
        </nav>

        <main className="main-workspace">
          <div className="workspace-heading">
            <h1>Talk to Burger</h1>
            <div className="workspace-actions">
              <form className="command-bar" onSubmit={submitCommand} aria-label="Quick command">
                <Sparkles size={18} className="command-bar__icon" aria-hidden="true" />
                <input
                  ref={inputRef}
                  aria-label="Ask Burger anything"
                  aria-keyshortcuts="Control+K Meta+K"
                  placeholder="Ask Burger anything…"
                  value={input}
                  maxLength={2500}
                  onChange={(event) => setInput(event.target.value)}
                  autoComplete="off"
                />
                {input.trim() ? (
                  <button type="submit" className="send-button" title="Send command" aria-label="Send command" disabled={commandBlocked}>
                    <ArrowUp size={17} aria-hidden="true" />
                  </button>
                ) : (
                  <kbd className="command-shortcut" aria-hidden="true">Ctrl K</kbd>
                )}
              </form>
              <button
                type="button"
                className="icon-button panel-toggle"
                ref={panelToggleRef}
                aria-expanded={panelOpen}
                aria-controls={panelOpen ? 'activity-panel' : undefined}
                aria-label={panelOpen ? 'Hide activity panel' : 'Show activity panel'}
                title={panelOpen ? 'Hide activity panel' : 'Show activity panel'}
                onClick={() => panelOpen ? closePanel() : showPanel(panelView)}
              >
                {panelOpen ? <PanelRightClose size={19} /> : <PanelRightOpen size={19} />}
              </button>
            </div>
          </div>

          <div className={`dashboard${panelOpen ? ' dashboard--with-activity' : ''}`}>
            <section className="voice-panel panel" aria-labelledby="voice-heading">
              <div className="voice-panel__heading">
                <AudioLines size={16} aria-hidden="true" />
                <h2 id="voice-heading">Voice console</h2>
              </div>
              <div className="voice-panel__visual">
                <BurgerOrb label={`${voiceButtonLabel} with Burger`} onClick={toggleVoice} busy={busy} listening={listening} />
                <div className="voice-status" role="status">
                  <span className="status-dot" aria-hidden="true" /> {voiceLabels[voice]}
                </div>
                <Waveform />
              </div>

              <div className="voice-copy">
                <p className={`voice-copy__headline${headline === shortReply ? ' voice-copy__headline--reply' : ''}`}>{headline}</p>
                {((voice === 'idle' && !latestReply) || listening) && <p className="voice-copy__hint">{hint}</p>}
                {headline === shortReply && shortReply !== latestReply && (
                  <button type="button" className="voice-copy__link" onClick={() => showPanel('chat')}>Read full reply</button>
                )}
              </div>

              <div className="voice-controls" role="group" aria-label="Voice controls">
                <button type="button" title="Type a command" aria-label="Type a command" className="icon-button voice-controls__side" onClick={() => inputRef.current?.focus()}>
                  <Keyboard size={20} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  title={voiceButtonLabel}
                  aria-label={voiceButtonLabel}
                  className="mic-button"
                  ref={micRef}
                  aria-pressed={listening}
                  disabled={busy}
                  onClick={toggleVoice}
                >
                  {listening ? <AudioLines size={24} /> : <Mic size={22} />}
                </button>
                <button type="button" title="Stop voice activity" aria-label="Stop voice activity" className="icon-button voice-controls__side" disabled={voice === 'idle'} onClick={stopVoice}>
                  <Square size={16} aria-hidden="true" />
                </button>
              </div>

              <div className="voice-shortcut">
                {voice === 'idle' ? <><kbd>Space</kbd> to talk</> : <><kbd>Esc</kbd> to stop</>}
              </div>
            </section>

            {panelOpen && (
              <ActivityPanel
                view={panelView}
                onViewChange={showPanel}
                onClose={closePanel}
                messages={messages}
                commands={commands}
                voice={voice}
                busy={commandBlocked}
                system={system}
                onCommand={runCommand}
              />
            )}
          </div>

          <footer className="monitor" aria-label="System monitor">
            <button type="button" className="monitor-title" onClick={() => showPanel('system')}>
              <Activity size={16} aria-hidden="true" /> System monitor
            </button>
            <div className="monitor-item">
              <Cpu size={15} aria-hidden="true" /> <span>CPU</span> <strong>{shownMetrics ? `${shownMetrics.cpu}%` : '—'}</strong>
            </div>
            <div className="monitor-item">
              <MemoryStick size={15} aria-hidden="true" /> <span>RAM</span> <strong>{shownMetrics ? `${shownMetrics.memory}%` : '—'}</strong>
            </div>
            {desktop && system && <button type="button" className="monitor-title" onClick={()=>setKnowledgeOpen(true)}>
              <Database size={15} aria-hidden="true"/> {formatLibrarySize(system.library.bytes)} library
            </button>}
            <div className="monitor-voice">
              <span className="status-dot" aria-hidden="true" /> <span>Voice</span> <strong>{voiceLabels[voice]}</strong>
            </div>
          </footer>
        </main>
      </div>
      {knowledgeOpen && <KnowledgeDashboard onClose={()=>setKnowledgeOpen(false)}/>}
      {launcherOpen && <LauncherPanel onClose={()=>setLauncherOpen(false)}/>}
      {filesOpen && <ComputerFiles onClose={()=>setFilesOpen(false)}/>}
    </div>
  );
}
