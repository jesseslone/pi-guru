import { describe, expect, it } from "vitest";
import { previewText } from "../src/preview.ts";

const limits = { headLines: 3, tailLines: 2, headChars: 100, tailChars: 50 };

describe("previewText", () => {
	it("returns short text whole", () => {
		expect(previewText("a\nb\nc\nd\ne", limits)).toEqual({ text: "a\nb\nc\nd\ne", hidden: undefined });
	});

	it("shows the start and the end and counts what is between", () => {
		const text = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
		const p = previewText(text, limits);
		expect(p.text).toBe(
			"line 1\nline 2\nline 3\n… 15 of 20 lines not shown here (115 of 150 characters) …\nline 19\nline 20",
		);
		expect(p.hidden).toEqual({ lines: 15, totalLines: 20, chars: 115, totalChars: 150 });
	});

	it("cuts one very long line by characters, never inside an emoji", () => {
		const p = previewText("🚀".repeat(500), { ...limits, headChars: 101, tailChars: 51 });
		expect(p.text).toMatch(/^🚀{50}\n… .*1 of 1 lines? .*…\n🚀{25}$/u);
	});

	it("counts empty lines, so blank padding cannot push a line out of sight unannounced", () => {
		const p = previewText(`ok${"\n".repeat(500)}rm -rf ~`, limits);
		expect(p.text).toContain("of 501 lines not shown here");
		expect(p.text.endsWith("rm -rf ~")).toBe(true);
	});
});
