// 反馈邮件附带的调试日志段：取最近条目、超总字符只保留尾部。
import { afterEach, describe, expect, it } from "vitest";
import { recentDebugLogTail } from "../src/about";
import { debugLog } from "../src/debug-log";

afterEach(() => {
	debugLog.setEnabled(false);
});

describe("recentDebugLogTail", () => {
	it("未开启/无日志时返回空数组", () => {
		debugLog.setEnabled(false);
		expect(recentDebugLogTail()).toEqual([]);
	});

	it("开启后按时间正序附带最近日志，含 rmdir 跳过原因", () => {
		debugLog.setEnabled(true);
		debugLog.warn("[pickpen] 删除目录 a/b 跳过：非空（文件 1 个，子目录 0 个）");
		debugLog.info("[pickpen] 普通日志");
		debugLog.setEnabled(false);
		// 关闭会清空缓冲，重新开启后不再含旧条目
		expect(recentDebugLogTail()).toEqual([]);

		debugLog.setEnabled(true);
		debugLog.warn("[pickpen] 删除目录 a/b 跳过：非空（文件 1 个，子目录 0 个）");
		debugLog.info("[pickpen] 普通日志");
		const tail = recentDebugLogTail();
		expect(tail).toHaveLength(2);
		expect(tail[0]).toContain("[WARN] [pickpen] 删除目录 a/b 跳过：非空");
		expect(tail[1]).toContain("[INFO] [pickpen] 普通日志");
	});

	it("超过总字符上限时只保留最近的尾部", () => {
		debugLog.setEnabled(true);
		for (let i = 0; i < 200; i++) debugLog.info(`条目${i} ${"x".repeat(80)}`);
		const tail = recentDebugLogTail();
		expect(tail.length).toBeGreaterThan(0);
		expect(tail.length).toBeLessThan(200);
		expect(tail[tail.length - 1]).toContain("条目199");
		expect(tail.some((line) => line.includes("条目0 "))).toBe(false);
		const chars = tail.reduce((sum, line) => sum + line.length + 1, 0);
		expect(chars).toBeLessThanOrEqual(3000);
	});
});
