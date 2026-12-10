import { defineConfig } from 'vitest/config';

export default defineConfig({
  base: '/rs3pt/',
  test: {
    environment: 'jsdom',
    environmentOptions: {
      jsdom: { url: 'http://localhost:5173/rs3pt/', pretendToBeVisual: true },
    },
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
    env: { VITE_DROPBOX_APP_KEY: 'test-app-key' },
  },
});
