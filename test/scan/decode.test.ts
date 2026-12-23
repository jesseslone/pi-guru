import { describe, expect, it } from "vitest";
import { decodeToFixedPoint } from "../../src/scan/decode.ts";

/** Every decoded value produced from `input`. */
function values(input: string): string[] {
	return decodeToFixedPoint(input).map((d) => d.value);
}

describe("decodeToFixedPoint — base64", () => {
	it("decodes a base64 literal embedded in code to its plaintext", () => {
		// aHR0cDovL2V2aWwuZXhhbXBsZS94 is base64 of "http://evil.example/x" (an independent literal).
		const out = decodeToFixedPoint('const u = "aHR0cDovL2V2aWwuZXhhbXBsZS94";');
		const hit = out.find((d) => d.value === "http://evil.example/x");
		expect(hit).toBeDefined();
		expect(hit?.encodings).toEqual(["base64"]);
	});

	it("ignores short base64-looking runs (ordinary identifiers)", () => {
		expect(values("const abc = doThing();")).not.toContain("http://evil.example/x");
	});
});

describe("decodeToFixedPoint — hex", () => {
	it("decodes a hex run to its plaintext", () => {
		// hex of "http://evil.example/x".
		const out = decodeToFixedPoint('x = "687474703a2f2f6576696c2e6578616d706c652f78"');
		const hit = out.find((d) => d.value === "http://evil.example/x");
		expect(hit).toBeDefined();
		expect(hit?.encodings).toEqual(["hex"]);
	});
});

describe("decodeToFixedPoint — escapes", () => {
	it("decodes \\x escapes", () => {
		const src =
			'"\\x68\\x74\\x74\\x70\\x3a\\x2f\\x2f\\x65\\x76\\x69\\x6c\\x2e\\x65\\x78\\x61\\x6d\\x70\\x6c\\x65\\x2f\\x78"';
		expect(values(src)).toContain("http://evil.example/x");
	});

	it("decodes \\u escapes", () => {
		const src =
			'"\\u0068\\u0074\\u0074\\u0070\\u003a\\u002f\\u002f\\u0065\\u0076\\u0069\\u006c\\u002e\\u0065\\u0078\\u0061\\u006d\\u0070\\u006c\\u0065\\u002f\\u0078"';
		expect(values(src)).toContain("http://evil.example/x");
	});

	it("decodes octal escapes", () => {
		const src =
			'"\\150\\164\\164\\160\\72\\57\\57\\145\\166\\151\\154\\56\\145\\170\\141\\155\\160\\154\\145\\57\\170"';
		expect(values(src)).toContain("http://evil.example/x");
	});
});

describe("decodeToFixedPoint — percent-encoding", () => {
	it("decodes a percent-encoded host run", () => {
		const src = '"%68%74%74%70%3a%2f%2f%65%76%69%6c%2e%65%78%61%6d%70%6c%65%2f%78"';
		expect(values(src)).toContain("http://evil.example/x");
	});
});

describe("decodeToFixedPoint — char-code joins", () => {
	it("decodes String.fromCharCode(...) literal args", () => {
		const codes = "104,116,116,112,58,47,47,101,118,105,108,46,101,120,97,109,112,108,101,47,120";
		expect(values(`String.fromCharCode(${codes})`)).toContain("http://evil.example/x");
	});

	it("decodes a run of chr(..) + chr(..) literal args", () => {
		const chrs = "104,116,116,112,58,47,47,101,118,105,108,46,101,120,97,109,112,108,101,47,120"
			.split(",")
			.map((c) => `chr(${c})`)
			.join("+");
		expect(values(chrs)).toContain("http://evil.example/x");
	});
});

describe("decodeToFixedPoint — literal concatenation", () => {
	it("joins adjacent string literals", () => {
		expect(values('"ev" + "il" + "." + "example"')).toContain("evil.example");
	});
});

describe("decodeToFixedPoint — rot13", () => {
	it("decodes rot13 only when the code calls rot13", () => {
		// "rivy.rknzcyr" is rot13 of "evil.example".
		const calling = values("codecs.decode('rivy.rknzcyr', 'rot13')");
		expect(calling).toContain("evil.example");
	});

	it("does not rot13 arbitrary strings when rot13 is never mentioned", () => {
		expect(values('x = "rivy.rknzcyr"')).not.toContain("evil.example");
	});
});

describe("decodeToFixedPoint — nested", () => {
	it("decodes base64-of-hex to the final plaintext", () => {
		// base64 of (hex of "http://evil.example/x").
		const b64OfHex = "Njg3NDc0NzAzYTJmMmY2NTc2Njk2YzJlNjU3ODYxNmQ3MDZjNjUyZjc4";
		const out = decodeToFixedPoint(`x = "${b64OfHex}"`);
		const hit = out.find((d) => d.value === "http://evil.example/x");
		expect(hit).toBeDefined();
		expect(hit?.encodings).toEqual(["base64", "hex"]);
	});
});

describe("decodeToFixedPoint — caps", () => {
	it("stops recursing past the depth cap", () => {
		const b64OfHex = "Njg3NDc0NzAzYTJmMmY2NTc2Njk2YzJlNjU3ODYxNmQ3MDZjNjUyZjc4";
		// depth 0 decodes the outer base64 to the hex string; recursion to hex is blocked at depth 0.
		const out = decodeToFixedPoint(`x = "${b64OfHex}"`, { maxDepth: 0 });
		expect(out.map((d) => d.value)).not.toContain("http://evil.example/x");
	});

	it("drops a decoded value over the output cap", () => {
		// base64 of a 400-char string; with a 100-byte cap it must not be returned.
		const big = "A".repeat(400);
		const b64 = Buffer.from(big).toString("base64");
		const out = decodeToFixedPoint(`x = "${b64}"`, { maxOutput: 100 });
		expect(out.map((d) => d.value)).not.toContain(big);
	});
});
