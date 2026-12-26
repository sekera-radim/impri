import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    // Many tests run the real argon2: on a busy machine a correct test can take over 10 s.
    testTimeout: 60_000,
  },
});
