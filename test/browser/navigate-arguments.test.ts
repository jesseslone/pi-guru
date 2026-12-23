import { describe, expect, it } from "vitest";
import { classifyBrowserCall } from "../../src/browser/tools.ts";
import { defaultBrowserConfig } from "../../src/config.ts";

const kind = (input: unknown) => classifyBrowserCall("browser_navigate", input, defaultBrowserConfig())?.kind;

describe("a navigation whose address is under another name", () => {
	it.each([
		{ URL: "https://a.example" },
		{ address: "a.example" },
		{ urls: ["https://a.example"] },
		{ url: ["x"] },
	])("%j goes to the judge", (input) => expect(kind(input)).toBe("judge"));
	it.each([{}, { type: "reload" }, { url: "https://a.example" }, { url: "", timeout: 5 }])(
		"%j is a navigation",
		(input) => expect(kind(input)).toBe("navigate"),
	);
});
