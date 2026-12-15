/**
 * Logs what voice input heard but could not use as a number, and what it
 * heard for each number it wrote, so misheard numbers can be studied and fixed. Only the transcript text and where it
 * was said are sent (never audio), to the voice_logs table, which the app
 * can write to but not read back. Entries are sent in small batches.
 */
import { supabase } from '@/integrations/supabase/client';
import { getEngineChoice } from './engineChoice';

export interface Miss {
  /** What the speech server returned. */
  heard: string;
  /** The column's header. */
  column: string;
  /** The number written to the cell; absent when nothing was written. */
  wrote?: string;
}

declare const __BUILD__: string;
const BUILD = typeof __BUILD__ === 'string' ? __BUILD__ : 'dev';
const SEND_AFTER_MS = 5000;
const DEVICE_KEY = 'voiceDeviceId';

const deviceId = () => {
  try {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id) {
      id = Math.random().toString(36).slice(2, 10);
      localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  } catch {
    return 'unknown';
  }
};

const queue: Record<string, unknown>[] = [];
let pageId = '';
let timer: ReturnType<typeof setTimeout> | null = null;

const send = () => {
  if (timer) clearTimeout(timer);
  timer = null;
  if (queue.length === 0) return;
  const entries = queue.splice(0, 200);
  if (queue.length) timer = setTimeout(send, SEND_AFTER_MS);
  void supabase.from('voice_logs' as never).insert({
    device_id: deviceId(),
    page_id: pageId || null,
    build: BUILD,
    user_agent: navigator.userAgent,
    url: location.pathname,
    entries,
  } as never).then(({ error }) => {
    if (error) console.warn('Voice miss log not sent:', error.message);
  });
};

/** Records a miss; sent a few seconds later, or when the page is hidden. */
export const logMiss = (miss: Miss, sheetId?: string) => {
  if (sheetId) pageId = sheetId;
  queue.push({ ...miss, engine: getEngineChoice(), at: new Date().toISOString() });
  if (!timer) timer = setTimeout(send, SEND_AFTER_MS);
};

/**
 * Diagnostics (preview only, to be removed before main): what the phone's own
 * speech engine does moment to moment (sessions, errors, read-backs), to find
 * where it stops hearing. Sent with the misses.
 */
export const logVoiceEvent = (event: string, detail: Record<string, unknown> = {}) => {
  queue.push({ event, ...detail, engine: getEngineChoice(), at: new Date().toISOString() });
  if (!timer) timer = setTimeout(send, SEND_AFTER_MS);
};

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (getEngineChoice() === 'browser') logVoiceEvent('page-hidden');
      send();
    }
  });
}
