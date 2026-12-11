// the tests run inside workerd with the worker's own bindings from wrangler.jsonc, against a local
// d1 the migrations are applied to (test/setup.ts)
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin"
import { defineConfig } from "vitest/config"

export default defineConfig(async () => ({
	plugins: [
		cloudflareTest({
			main: "./src/index.ts",
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: { bindings: { TEST_MIGRATIONS: await readD1Migrations("./migrations") } },
		}),
	],
	test: { setupFiles: ["./test/setup.ts"] },
}))
