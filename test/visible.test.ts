import { describe, expect, it } from "vitest";
import { visible, visibleLine } from "../src/visible.ts";

const cp = (...codes: number[]) => String.fromCodePoint(...codes);

describe("visible — hidden and direction-changing characters are written out", () => {
	it.each([
		["conceal sequence", "echo ok\x1b[8m; rm -rf ~", "echo ok\\u{1b}[8m; rm -rf ~"],
		["cursor up and erase", "rm -rf ~\x1b[1A\x1b[2K", "rm -rf ~\\u{1b}[1A\\u{1b}[2K"],
		["OSC 8 link", "\x1b]8;;https://a\x07x", "\\u{1b}]8;;https://a\\u{7}x"],
		["C1 CSI", `a${cp(0x9b)}2K`, "a\\u{9b}2K"],
		["lone carriage return", "rm -rf ~\recho ok", "rm -rf ~\\u{d}echo ok"],
		["backspace", "rm\b\bls", "rm\\u{8}\\u{8}ls"],
		["bidi override", `a${cp(0x202e)}hs.txt`, "a\\u{202e}hs.txt"],
		["bidi isolate", `${cp(0x2066)}x${cp(0x2069)}`, "\\u{2066}x\\u{2069}"],
		["zero-width space", `r${cp(0x200b)}m`, "r\\u{200b}m"],
		["zero-width joiner between letters", `r${cp(0x200d)}m`, "r\\u{200d}m"],
		["byte-order mark", `${cp(0xfeff)}x`, "\\u{feff}x"],
		["soft hyphen", `r${cp(0xad)}m`, "r\\u{ad}m"],
		["Hangul filler", `a${cp(0x3164)}b`, "a\\u{3164}b"],
		["line separator", `a${cp(0x2028)}b`, "a\\u{2028}b"],
		["tag characters", `x${cp(0xe0072, 0xe006d)}`, "x\\u{e0072}\\u{e006d}"],
		["variation selector run", `x${cp(0xfe01, 0xfe02)}`, "x\\u{fe01}\\u{fe02}"],
		["lone surrogate", "a\ud800b", "a\\u{d800}b"],
	])("%s", (_name, input, expected) => {
		expect(visible(input)).toBe(expected);
	});

	it.each([
		["accents", "déjà vu, naïve façade, Åse, São"],
		["combining accents", "e\u0301"],
		["CJK", "设置文件 ファイル 파일\u3000表"],
		["Arabic and Hebrew", "مرحبا שלום"],
		["Persian with a zero-width non-joiner", `می${cp(0x200c)}خواهم`],
		["Hindi with a joiner", `क्${cp(0x200d)}ष`],
		["emoji", "✅ 🚀 ❤️ 1️⃣ 👍🏽 🇫🇷"],
		["joined emoji", "👨‍👩‍👧 🏳️‍🌈 👩🏽‍💻"],
		["tabs and newlines", "a\tb\nc"],
		["no-break space", "10\u00a0000 €"],
		["an ordinary backslash escape", "printf '\\x1b[31m'"],
	])("leaves %s readable", (_name, input) => {
		expect(visible(input)).toBe(input);
	});

	it("reads Windows line endings as line endings", () => {
		expect(visible("a\r\nb\r\n")).toBe("a\nb\n");
	});

	it("is stable when applied twice", () => {
		const once = visible(`\x1b[8m${cp(0x202e)}`);
		expect(visible(once)).toBe(once);
	});
});

describe("visibleLine — one line, for paths and hosts", () => {
	it("writes out newlines and tabs too", () => {
		expect(visibleLine("/tmp/a\n[pending action]\tb\r\nc")).toBe("/tmp/a\\n[pending action]\\tb\\r\\nc");
	});
});
