// rmdir 被跳过（非空 / 适配器失败）的明细：本地上报回调 + debugLog 原因，供异常上报与反馈日志定位。
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { debugLog } from "../src/debug-log";
import { Applier, type DirRemoveSkipDetail } from "../src/sync/applier";
import type { SnapshotRemote } from "../src/sync/remote";

interface FakeAdapter {
	exists: (path: string) => Promise<boolean>;
	list: (path: string) => Promise<{ files: string[]; folders: string[] }>;
	rmdir: (path: string, recursive?: boolean) => Promise<void>;
}

function appWith(adapter: FakeAdapter): App {
	return { vault: { getFileByPath: () => null, adapter } } as unknown as App;
}

function rmdirArgs(details: DirRemoveSkipDetail[]) {
	return {
		actions: [{ kind: "rmdir" as const, path: "空目录", content_hash: "", size: "0" }],
		conflicts: [],
		expectedHashes: new Map<string, string>(),
		expectedRevision: 1n,
		expectedRootHash: "root",
		tmpDir: "tmp",
		isMobile: false,
		onDirRemoveSkipped: (detail: DirRemoveSkipDetail) => details.push(detail),
	};
}

function applierWith(adapter: FakeAdapter): { applier: Applier; rmdir: ReturnType<typeof vi.fn> } {
	const rmdir = vi.fn(adapter.rmdir);
	const app = appWith({ ...adapter, rmdir });
	return { applier: new Applier(app, {} as SnapshotRemote, ".pickpen"), rmdir };
}

afterEach(() => {
	debugLog.setEnabled(false);
});

describe("rmdir 跳过原因明细", () => {
	it("目录非空：跳过并回调 not_empty（带 files/folders 计数）与本地 warn 日志", async () => {
		debugLog.setEnabled(true);
		const details: DirRemoveSkipDetail[] = [];
		const { applier, rmdir } = applierWith({
			exists: async () => true,
			list: async () => ({ files: ["空目录/隐藏.md"], folders: ["空目录/子目录"] }),
			rmdir: async () => {},
		});
		const skipped = await applier.applyPlan(rmdirArgs(details));
		expect(skipped).toEqual(["空目录"]);
		expect(rmdir).not.toHaveBeenCalled();
		expect(details).toEqual([
			{ path: "空目录", reason: "not_empty", files: 1, folders: 1 },
		]);
		expect(
			debugLog.dump().some((e) => e.level === "warn" && e.message.includes("空目录") && e.message.includes("非空")),
		).toBe(true);
	});

	it("adapter.list 抛错：回调 list_failed 并带 errno", async () => {
		debugLog.setEnabled(true);
		const details: DirRemoveSkipDetail[] = [];
		const { applier } = applierWith({
			exists: async () => true,
			list: async () => {
				throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
			},
			rmdir: async () => {},
		});
		const skipped = await applier.applyPlan(rmdirArgs(details));
		expect(skipped).toEqual(["空目录"]);
		expect(details).toEqual([{ path: "空目录", reason: "list_failed", errno: "EPERM" }]);
		expect(
			debugLog.dump().some((e) => e.level === "warn" && e.message.includes("枚举失败")),
		).toBe(true);
	});

	it("adapter.rmdir 抛错：回调 rmdir_failed 并带 errno", async () => {
		debugLog.setEnabled(true);
		const details: DirRemoveSkipDetail[] = [];
		const { applier } = applierWith({
			exists: async () => true,
			list: async () => ({ files: [], folders: [] }),
			rmdir: async () => {
				throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
			},
		});
		const skipped = await applier.applyPlan(rmdirArgs(details));
		expect(skipped).toEqual(["空目录"]);
		expect(details).toEqual([{ path: "空目录", reason: "rmdir_failed", errno: "EACCES" }]);
		expect(
			debugLog.dump().some((e) => e.level === "warn" && e.message.includes("删除失败")),
		).toBe(true);
	});

	it("rmdir 期间路径已不存在（ENOENT）：按幂等成功处理，不回调也不记跳过", async () => {
		const details: DirRemoveSkipDetail[] = [];
		const { applier } = applierWith({
			exists: async () => true,
			list: async () => ({ files: [], folders: [] }),
			rmdir: async () => {
				throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
			},
		});
		const skipped = await applier.applyPlan(rmdirArgs(details));
		expect(skipped).toEqual([]);
		expect(details).toEqual([]);
	});
});
