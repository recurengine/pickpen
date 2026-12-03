import { describe, expect, it } from "vitest";

import { MAX_COMMIT_MESSAGE_CHARS, normalizeCommitMessage } from "../src/sync/commit-message";

describe("normalizeCommitMessage", () => {
	it("trim 空白", () => {
		expect(normalizeCommitMessage("  hello  ")).toBe("hello");
		expect(normalizeCommitMessage("   ")).toBe("");
	});

	it("按码点截断到上限，不拆代理对", () => {
		expect([...normalizeCommitMessage("字".repeat(250))].length).toBe(MAX_COMMIT_MESSAGE_CHARS);
		const emoji = "😀".repeat(250);
		expect(normalizeCommitMessage(emoji)).toBe("😀".repeat(MAX_COMMIT_MESSAGE_CHARS));
	});
});
