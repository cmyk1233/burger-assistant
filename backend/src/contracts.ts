export interface SourceLink {
  title: string;
  url: string;
  collection: string;
  license?: string;
  questionUrl?: string;
  collected?: number;
  published?: string;
  verified?: number;
}

export interface Answer {
  text: string;
  origin: 'library' | 'saved' | 'semantic-cache' | 'local-model' | 'online' | 'desktop' | 'tool' | 'unavailable';
  sources: SourceLink[];
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  verified?: boolean;
  entryId?: string;
  elapsedMs?: number;
}

export interface Settings {
  mode: 'offline' | 'local-only' | 'economy' | 'balanced' | 'maximum';
  online: boolean; ollama: boolean; model: string; context: number; cacheMiB: number;
  storageGiB: number; bandwidthKiB: number; background: boolean; lowResource: boolean;
  private: boolean; folder: string; dailyBackup: boolean; maxLocalTokens: number; saveHistory: boolean;
}

export interface Job {
  id: string; kind: string; label: string; state: string; completed: number;
  total: number | null; message: string | null; updated: number;
}

export interface LauncherItem {
  id:string;
  kind:'app'|'website';
  name:string;
  url?:string;
  builtIn?:boolean;
  favorite?:boolean;
}

export interface MemoryRecord {
  id: string; kind: string; title: string; text: string; updated: number;
  review: boolean;
}

export interface SystemSnapshot {
  cpu: number;
  memory: number;
  library: { bytes: number; articles: number; questions: number; collections: number };
  modelInstalled: boolean;
}
