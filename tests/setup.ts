import { afterEach, beforeEach, vi } from 'vitest';

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/rs3pt/');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
