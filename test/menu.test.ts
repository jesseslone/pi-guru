import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { gateItems } from "../src/gate-ui.ts";
import { menuSelectList } from "../src/menu.ts";
import type { SiteGateRequest } from "../src/sites/site-stage.ts";
import { siteGate } from "../src/sites/site-ui.ts";

const plain = (t: string) => t;
const theme = {
	selectedPrefix: plain,
	selectedText: plain,
	description: plain,
	scrollInfo: plain,
	noMatch: plain,
};

describe("menuSelectList", () => {
	it("renders every site-prompt choice label whole at 80 columns", () => {
		const req = {
			toolName: "bash",
			detail: "curl https://example.com",
			host: { ascii: "example.com" },
			wildcard: "*.example.com",
		} as unknown as SiteGateRequest;
		for (const r of [req, { ...req, host: undefined }]) {
			const { items } = siteGate(r as SiteGateRequest);
			const lines = menuSelectList(items, theme).render(80);
			for (const it of items) expect(lines.some((l) => l.includes(it.label))).toBe(true);
			for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(80);
		}
	});

	it("renders every gate choice label whole at 80 columns", () => {
		const items = gateItems(true, undefined, true);
		const lines = menuSelectList(items, theme).render(80);
		for (const it of items) expect(lines.some((l) => l.includes(it.label))).toBe(true);
	});
});
