import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The repository tests: lib/db against a real Postgres. `npm run test:db` needs GATEKEEP_TEST_DATABASE_URL,
// a server where it may create and drop one scratch database per run (see tests/db/global-setup.ts).
export default defineConfig({
    resolve: {
        alias: { '@': fileURLToPath(new URL('.', import.meta.url)) },
    },
    test: {
        environment: 'node',
        include: ['tests/db/**/*.test.ts'],
        globalSetup: ['tests/db/global-setup.ts'],
        setupFiles: ['tests/db/env.ts'],
        // The files share one database
        fileParallelism: false,
    },
});
