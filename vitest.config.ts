import { configDefaults, defineConfig } from 'vitest/config';
import path from 'path';

export const DB_INDEPENDENT_CONTRACT_TESTS = [
  'tests/integration/api-error-handling.test.ts',
  'tests/integration/database-unavailable.test.ts',
  'tests/integration/health-endpoints.test.ts',
];

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    testTimeout: 10000,
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['tests/unit/**/*.test.{ts,tsx}'],
          setupFiles: ['./tests/setup.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'contract',
          include: [...DB_INDEPENDENT_CONTRACT_TESTS],
          setupFiles: ['./tests/setup.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.{ts,tsx}'],
          exclude: [...configDefaults.exclude, ...DB_INDEPENDENT_CONTRACT_TESTS],
          setupFiles: ['./tests/integration-setup.ts', './tests/setup.ts'],
        },
      },
    ],
  },
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, '.'),
    },
  },
});
