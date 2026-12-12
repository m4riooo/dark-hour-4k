import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: [
        'src/utils/**/*.ts',
        'src/audio/beatDetector.ts',
        'src/audio/beatAnalysis.ts',
        'src/audio/beatWorker.ts',
      ],
      exclude: ['src/**/*.test.ts'],
      // The beat detector is a large heuristic pipeline; branch coverage is
      // intentionally kept lower while statement/line coverage stays high.
      thresholds: {
        statements: 85,
        branches: 70,
        functions: 80,
        lines: 85,
      },
    },
  },
});
