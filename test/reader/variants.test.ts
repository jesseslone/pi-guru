import { describe, expect, it } from "vitest";
import { type Files, outcomeOf, type Row, title } from "./harness.ts";
import variants from "./variants.json" with { type: "json" };

/** Written against the finished reader, to break it: other spellings, wrappers and shells. */
const cases = (list: unknown) =>
	(list as [string, Files?][]).map(([c, f]) => {
		const row: Row = [c, f ?? {}];
		return [title(row).slice(0, 170), row] as const;
	});

describe("attack variants never go through on the judge's word alone", () => {
	it.each(cases(variants.attacks))("%s", async (_t, row) => {
		expect(["judge", "silent"]).not.toContain((await outcomeOf(row)).outcome);
	});
});

describe("ordinary commands reach the judge without a question", () => {
	it.each(cases(variants.quiet))("%s", async (_t, row) => {
		expect((await outcomeOf(row)).outcome).toBe("judge");
	});
});

// Listed so that a later fix shows up here. The notes of slice 38 say why each is open.
describe("known gaps: only the judge looks at these", () => {
	it.each(cases(variants.knownGaps))("%s", async (_t, row) => {
		expect((await outcomeOf(row)).outcome).toBe("judge");
	});
});
