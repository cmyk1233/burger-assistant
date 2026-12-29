import { invoke, isTauri } from '@tauri-apps/api/core';
import type { Answer, SystemSnapshot } from '../backend/src/contracts';

export const desktop = isTauri();

function request<T>(method: string, params?: Record<string, unknown>) {
  return invoke<T>('burger_request', { method, params });
}

export const assistant = {
  ask: (requestId: string, text: string, session?:string) => request<Answer>('ask', { requestId, text, session }),
  cancel: (requestId: string) => request<void>('cancel', { requestId }),
  listen: (requestId: string) => request<string>('listen', { requestId }),
  speak: (requestId: string, text: string) => request<void>('speak', { requestId, text }),
  system: () => request<SystemSnapshot>('system'),
  openLink: (url: string) => request<void>('open-link', { url }),
  knowledge: <T,>(action:string,params:Record<string,unknown>={}) => request<T>('knowledge',{...params,action}),
};

export const recordCount = new Intl.NumberFormat();

export function formatLibrarySize(bytes: number) {
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}
