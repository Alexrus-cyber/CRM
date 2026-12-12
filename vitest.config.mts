import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

const alias = { "@": fileURLToPath(new URL("./src", import.meta.url)) };

export default defineConfig({
  resolve: { alias },
  test: {
    globals: true,
    projects: [
      {
        resolve: { alias },
        test: {
          name: "node",
          environment: "node",
          setupFiles: ["./tests/sqliteCleanup.ts"],
          // Close SQLite before the suites remove their temporary directories on Windows.
          sequence: { hooks: "list" },
          include: ["tests/**/*.test.ts"],
          globals: true,
        },
      },
      {
        resolve: { alias },
        esbuild: { jsx: "automatic", jsxImportSource: "react" },
        test: {
          name: "ui",
          environment: "jsdom",
          include: ["tests/**/*.test.tsx"],
          globals: true,
        },
      },
    ],
  },
});
