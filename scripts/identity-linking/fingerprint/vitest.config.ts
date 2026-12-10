import { defineConfig } from 'vitest/config';
import path from 'path';

// Run with: npm run test:identity-linking
export default defineConfig({
  root: __dirname,
  // keep vitest's cache in the repo's ignored node_modules, not next to the tests
  cacheDir: path.resolve(__dirname, '..', '..', '..', 'node_modules', '.vite'),
  test: { environment: 'node', include: ['tests/**/*.test.ts'] },
});
