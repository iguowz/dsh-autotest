import { defineConfig } from 'vitest/config';

/**
 * Default (ungated) projects: unit, contract, integration, security.
 * Gated projects are launched only by scripts/run-gated.mjs with their explicit
 * environment prerequisites; absence of a prerequisite must fail loudly.
 */
export default defineConfig({
  test: {
    // 假时钟集成测试在慢 CI 上需要真实 I/O 让步；放宽单测超时以免合法轮询被误判超时。
    testTimeout: 45_000,
    hookTimeout: 30_000,
    pool: 'forks',
    projects: [
      { test: { name: 'unit', include: ['test/unit/**/*.test.ts'] } },
      { test: { name: 'contract', include: ['test/contract/**/*.test.ts'] } },
      {
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          exclude: ['test/integration/drivers/**'],
        },
      },
      { test: { name: 'security', include: ['test/security/**/*.test.ts'] } },
      { test: { name: 'drivers', include: ['test/integration/drivers/**/*.test.ts'] } },
      { test: { name: 'e2e', include: ['test/e2e/**/*.test.ts'] } },
      { test: { name: 'performance', include: ['test/performance/**/*.test.ts'] } },
      { test: { name: 'host', include: ['test/host/**/*.test.ts'] } },
      // Gated wall-clock soak: exercises timers/SQLite/artifacts/Explorer
      // lifecycle against the offline adapter; run via DSH_AUTO_SOAK=1.
      { test: { name: 'soak', include: ['test/soak/**/*.test.ts'] } },
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'text', 'json-summary'],
      include: ['src/**/*.ts'],
      exclude: [
        // Type-only declarations / pure interfaces have no executable code.
        'src/contracts/types.ts',
        'src/contracts/config.ts',
        'src/contracts/raw.ts',
        'src/ports/**/*.ts',
        'src/optional/local-ai/types.ts',
        // Thin bootstrap entries and re-export barrels contain no branching logic.
        'src/index.ts',
        'src/transports/cli/main.ts',
        'src/adapters/*/index.ts',
        'src/infrastructure/storage/index.ts',
        // Reusable test-only adapter contract suite (excluded from build as well).
        'src/adapters/contract-suite.ts',
      ],
      // docs/development-testing.md §9.2 defines separate gates for the core
      // aggregate, offline adapters, optional modules and named pure files.
      // They are enforced by scripts/check-coverage-groups.mjs in test:coverage.
    },
  },
});
