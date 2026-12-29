import { useEffect, useRef, useState } from 'react';
import {
  Activity, ArrowUpRight, AudioLines, Check, Cpu, Database, MemoryStick, MessageCircle,
  PanelRightClose, Sparkles, Terminal,
} from 'lucide-react';
import { BurgerFace } from './BurgerOrb';
import { assistant, desktop, formatLibrarySize, recordCount } from './local';
import { metrics, voiceLabels } from './preview';
import type { ChatMessage, Command, PanelView, VoiceState } from './preview';
import type { SystemSnapshot } from '../backend/src/contracts';

export const panelTabs = [
  { id: 'chat', label: 'Chat', Icon: MessageCircle },
  { id: 'commands', label: 'Commands', Icon: Terminal },
  { id: 'system', label: 'System', Icon: Activity },
] as const;

const suggestions = [
  { text: 'Check system status', Icon: Cpu },
  { text: desktop ? 'What is artificial intelligence?' : 'What can you do?', Icon: Sparkles },
];

const origins = {
  library: 'Local library', saved: 'Saved answer', 'semantic-cache': 'Semantic cache',
  'local-model': 'On-device model', online: 'Online research', tool: 'Local calculation',
  desktop: 'Desktop action', unavailable: '',
};

interface ActivityPanelProps {
  view: PanelView;
  onViewChange: (view: PanelView) => void;
  onClose: () => void;
  messages: ChatMessage[];
  commands: Command[];
  voice: VoiceState;
  busy: boolean;
  system?: SystemSnapshot;
  onCommand: (text: string) => void;
}

export function ActivityPanel({
  view, onViewChange, onClose, messages, commands, voice, busy, system, onCommand,
}: ActivityPanelProps) {
  const chatRef = useRef<HTMLDivElement>(null);
  const readings = desktop ? system : metrics;

  useEffect(() => {
    const chat = chatRef.current;
    if (view === 'chat' && chat) chat.scrollTop = chat.scrollHeight;
  }, [messages, view]);

  return (
    <aside className="activity-panel panel" id="activity-panel" aria-labelledby="activity-heading">
      <div className="activity-header">
        <div className="activity-title">
          <span className="activity-title__icon"><Activity size={17} /></span>
          <h2 id="activity-heading">Activity</h2>
        </div>
        <button type="button" className="icon-button collapse-button" title="Collapse activity" aria-label="Collapse activity" onClick={onClose}>
          <PanelRightClose size={19} />
        </button>
      </div>

      <div className="panel-tabs" role="group" aria-label="Activity views">
        {panelTabs.map(({ id, label, Icon }) => (
          <button key={id} type="button" aria-pressed={view === id} onClick={() => onViewChange(id)}>
            <Icon size={14} aria-hidden="true" /> {label}
          </button>
        ))}
      </div>

      {view === 'chat' && (
        <>
          <div className="chat-messages panel-scroll" aria-label="Conversation" role="log" ref={chatRef}>
            {messages.map((message) => (
              <article className={`chat-message chat-message--${message.author === 'You' ? 'user' : 'burger'}`} key={message.id}>
                {message.author === 'Burger' && <span className="chat-avatar"><BurgerFace /></span>}
                <div className="chat-message__body">
                  <div className="chat-message__author">
                    {message.author}
                    {message.origin && origins[message.origin] && <span className="message-origin">{origins[message.origin]}</span>}
                  </div>
                  <p>{message.text}</p>
                  {(message.model || message.elapsedMs!==undefined) && <small className="message-metadata">
                    {[message.model,message.elapsedMs!==undefined?`${message.elapsedMs} ms`:undefined,
                      message.inputTokens!==undefined?`${(message.inputTokens??0)+(message.outputTokens??0)} tokens`:undefined].filter(Boolean).join(' · ')}
                  </small>}
                  {message.sources && message.sources.length > 0 && (
                    <ol className="message-sources" aria-label="Sources">
                      {message.sources.map((source) => (
                        <li key={source.url}>
                          <SourceAnchor url={source.url}>{source.title}</SourceAnchor>
                          <small>
                            {source.collection}{source.license ? ` · ${source.license}` : ''}
                            {source.questionUrl && <> · <SourceAnchor url={source.questionUrl}>Question</SourceAnchor></>}
                          </small>
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              </article>
            ))}
          </div>
          <div className="suggestions">
            <h3>Try a command</h3>
            {suggestions.map(({ text, Icon }) => (
              <button key={text} type="button" disabled={busy} onClick={() => onCommand(text)}>
                <Icon size={16} aria-hidden="true" /> <span>{text}</span> <ArrowUpRight size={14} aria-hidden="true" />
              </button>
            ))}
          </div>
        </>
      )}

      {view === 'commands' && (
        <div className="panel-scroll command-history" aria-label="Command history">
          {commands.length === 0 ? (
            <div className="empty-state">
              <Terminal size={21} aria-hidden="true" />
              <p>No commands yet</p>
              <span>Voice and typed commands will appear here.</span>
            </div>
          ) : (
            <ul>
              {commands.map((command) => (
                <li key={command.id}>
                  <div className="history-command">
                    <Terminal size={15} aria-hidden="true" /> <span>{command.text}</span>
                  </div>
                  <div className="history-details">
                    <span>{command.source} · {command.time}</span>
                    <span className={`history-status history-status--${command.status.toLowerCase()}`}>
                      {command.status === 'Completed' && <Check size={12} aria-hidden="true" />}
                      {command.status}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {view === 'system' && (
        <div className="panel-scroll system-details" aria-label={desktop ? 'System readings' : 'Sample system readings'}>
          {!desktop && <p className="system-details__note">Sample readings</p>}
          <div className="system-reading">
            <div><Cpu size={17} aria-hidden="true" /> Processor <strong>{readings ? `${readings.cpu}%` : '—'}</strong></div>
            {readings && <progress value={readings.cpu} max={100} aria-label={desktop ? 'Processor usage' : 'Sample processor usage'} />}
          </div>
          <div className="system-reading">
            <div><MemoryStick size={17} aria-hidden="true" /> Memory <strong>{readings ? `${readings.memory}%` : '—'}</strong></div>
            {readings && <progress value={readings.memory} max={100} aria-label={desktop ? 'Memory usage' : 'Sample memory usage'} />}
          </div>
          <div className="system-reading">
            <div><AudioLines size={17} aria-hidden="true" /> Voice <strong>{voiceLabels[voice]}</strong></div>
          </div>
          {desktop && (
            <div className="system-reading library-reading">
              <div><Database size={17} aria-hidden="true" /> Local library <strong>{system ? formatLibrarySize(system.library.bytes) : '—'}</strong></div>
              {system && (
                <>
                  <div><span>Articles</span><strong>{recordCount.format(system.library.articles)}</strong></div>
                  <div><span>Accepted Q&A</span><strong>{recordCount.format(system.library.questions)}</strong></div>
                  <div><span>Collections</span><strong>{recordCount.format(system.library.collections)}</strong></div>
                  <div><span>On-device model</span><strong>{system.modelInstalled ? 'Installed' : 'Unavailable'}</strong></div>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </aside>
  );
}

function SourceAnchor({ url, children }: { url: string; children: string }) {
  const [error, setError] = useState(false);
  return (
    <>
      <a href={url} target="_blank" rel="noreferrer" onClick={async (event) => {
        if (!desktop) return;
        event.preventDefault();
        try { await assistant.openLink(url); setError(false); } catch { setError(true); }
      }}>
        {children}
      </a>
      {error && <span role="status"> Couldn’t open this link.</span>}
    </>
  );
}
