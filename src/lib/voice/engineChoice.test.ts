// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';

const load = async () => { vi.resetModules(); return import('./engineChoice'); };

describe('engine choice', () => {
  beforeEach(() => localStorage.clear());

  it('is the browser engine by default', async () => {
    expect((await load()).getEngineChoice()).toBe('browser');
  });

  it('keeps Whisper once chosen on this device', async () => {
    (await load()).setEngineChoice('whisper');
    expect((await load()).getEngineChoice()).toBe('whisper');
  });
});
