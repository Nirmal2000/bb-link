import { defineConfig } from "vitest/config";

// App-side tests run under vitest. Server-side tests in test/ use node:test.
export default defineConfig({ test: { include: ["app/**/*.test.{ts,tsx}"] } });
