import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadEffectiveConfig, parseConfig } from "../src/config.ts";

const EXAMPLE = join(import.meta.dirname, "..", "pi-guru.example.json");

it("pi-guru.example.json holds every setting, each at its default", () => {
	expect(JSON.parse(readFileSync(EXAMPLE, "utf8"))).toEqual(parseConfig({}));
});

it("copied into place, it behaves as no config file does", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-guru-example-"));
	expect(loadEffectiveConfig(EXAMPLE)).toEqual(loadEffectiveConfig(join(dir, "none.json")));
	rmSync(dir, { recursive: true });
});

it("ships with the package", () => {
	const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"));
	expect(pkg.files).toContain("pi-guru.example.json");
});
