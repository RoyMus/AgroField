// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, Root } from 'react-dom/client';
import '@/i18n';

const support = vi.hoisted(() => ({ both: true }));
vi.mock('@/hooks/useVoiceRecording', () => ({ canChooseEngine: () => support.both }));

import VoiceControls from './VoiceControls';
import { getEngineChoice, setEngineChoice } from '@/lib/voice/engineChoice';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const render = (isRecording: boolean) => act(() => {
  root.render(createElement(VoiceControls, {
    isRecording, onStartRecording: async () => {}, onStopRecording: async () => {},
  }));
});
const options = () => [...document.querySelectorAll('[role="radio"]')] as HTMLButtonElement[];

beforeEach(() => {
  support.both = true;
  setEngineChoice('whisper');
  document.body.innerHTML = '<div id="r"></div>';
  root = createRoot(document.getElementById('r')!);
});
afterEach(() => act(() => root.unmount()));

describe('speech engine picker', () => {
  it('switches engine and remembers it on this device', () => {
    render(false);
    expect(options().map(o => o.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    act(() => options()[1].click());
    expect(getEngineChoice()).toBe('browser');
    expect(localStorage.getItem('voiceEngine')).toBe('browser');
    expect(options()[1].getAttribute('aria-checked')).toBe('true');
  });

  it('is hidden while recording, so the engine never changes mid-session', () => {
    render(true);
    expect(options()).toHaveLength(0);
  });

  it('is hidden when only one engine works here', () => {
    support.both = false;
    render(false);
    expect(options()).toHaveLength(0);
  });
});
