import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// Web tests: Vitest + jsdom. CSS is not processed, so the Tailwind plugin is not needed here.
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}', 'src/**/__tests__/**/*.test.{ts,tsx}'],
    restoreMocks: true,
  },
});
