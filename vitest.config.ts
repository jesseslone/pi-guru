import { defineConfig } from "vitest/config";
export default defineConfig({ test: {
		// Tests must not pick up, or change, the network setup of the machine they run on.
		env: { PI_GURU_SYSTEM_NETWORK: "off" },
		globalSetup: ["test/global-setup.ts"],
		setupFiles: ["test/setup.ts"],
		testTimeout: 30_000, include: ["test/**/*.test.ts", "bench/**/*.test.ts"] } });
