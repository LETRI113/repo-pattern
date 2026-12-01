import { defineConfig } from "tsup";

export default defineConfig({
  entry: { v2: "packages/cli/index.ts" }, format: ["esm"], target: "node20",
  outExtension: () => ({ js: ".mjs" }), clean: true,
});
