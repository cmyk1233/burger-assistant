export type VoiceState = 'idle' | 'listening' | 'thinking' | 'speaking';
export type PanelView = 'chat' | 'commands' | 'system';

export interface ChatMessage {
  id: string;
  author: 'Burger' | 'You';
  text: string;
  origin?: Answer['origin'];
  sources?: SourceLink[];
  model?:string;
  elapsedMs?:number;
  inputTokens?:number;
  outputTokens?:number;
}

export interface Command {
  id: number;
  text: string;
  source: 'Voice' | 'Typed';
  status: 'Running' | 'Completed' | 'Cancelled' | 'Failed';
  time: string;
}

export const metrics = { cpu: 18, memory: 42 };

export const voiceLabels: Record<VoiceState, string> = {
  idle: 'Standing by',
  listening: 'Listening',
  thinking: 'Thinking',
  speaking: 'Responding',
};

export const openingMessage: ChatMessage = {
  id: 'greeting',
  author: 'Burger',
  text: 'Hey! I’m Burger, your desktop AI buddy. What can I help you with?',
};

export function previewReply(command: string) {
  if (/\b(cpu|memory|ram)\b|system status/i.test(command)) {
    return `In this demo, CPU is at ${metrics.cpu}% and memory is at ${metrics.memory}%. Everything looks steady.`;
  }

  if (/what can you do|^help\b/i.test(command)) {
    return 'You can try the voice controls, send a command, or check the sample system readings.';
  }

  if (/^(hey|hi|hello)(\b|!)/i.test(command)) {
    return 'Hey there! Burger here and ready when you are.';
  }

  return 'Got it! I’ve added your command to the activity log. You’re in preview mode, so this is a simulated reply.';
}
import type { Answer, SourceLink } from '../backend/src/contracts';
