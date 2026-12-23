import { defineConfig } from "tsup";

export default defineConfig({
    entry: ["src/cli.ts", "src/compile-worker.ts"],
    format: ["esm"],
    clean: true,
    sourcemap: false,
    target: "node18",
    platform: "node",
});
