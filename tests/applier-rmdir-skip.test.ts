// rmdir 被跳过（非空 / 适配器失败）的明细：本地上报回调 + debugLog 原因，供异常上报与反馈日志定位。
import { afterEach, describe, expect, it, vi } from "vitest";
import { TFolder, type App } from "obsidian";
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

	it("只含隐藏/默认排除内容的目录：连内容一起递归删除，不跳过不回调", async () => {
		debugLog.setEnabled(true);
		const details: DirRemoveSkipDetail[] = [];
		const { applier, rmdir } = applierWith({
			exists: async () => true,
			list: async () => ({
				files: ["空目录/.nomedia", "空目录/draft.tmp", "空目录/~$draft.docx"],
				folders: ["空目录/.git"],
			}),
			rmdir: async () => {},
		});
		const skipped = await applier.applyPlan(rmdirArgs(details));
		expect(skipped).toEqual([]);
		expect(details).toEqual([]);
		expect(rmdir).toHaveBeenCalledWith("空目录", true);
		expect(
			debugLog.dump().some((e) => e.level === "info" && e.message.includes("仅含不同步内容")),
		).toBe(true);
	});

	it("隐藏文件 + 可见文件：仍按非空跳过，不删除任何内容，warn 带示例名", async () => {
		debugLog.setEnabled(true);
		const details: DirRemoveSkipDetail[] = [];
		const { applier, rmdir } = applierWith({
			exists: async () => true,
			list: async () => ({ files: ["空目录/.nomedia", "空目录/可见.md"], folders: [] }),
			rmdir: async () => {},
		});
		const skipped = await applier.applyPlan(rmdirArgs(details));
		expect(skipped).toEqual(["空目录"]);
		expect(rmdir).not.toHaveBeenCalled();
		expect(details).toEqual([{ path: "空目录", reason: "not_empty", files: 2, folders: 0 }]);
		const warn = debugLog.dump().find((e) => e.level === "warn");
		expect(warn?.message).toContain("示例：.nomedia、可见.md");
	});

	it("有宿主回收站流程时优先 trashFile，不再直接 rmdir", async () => {
		debugLog.setEnabled(true);
		const details: DirRemoveSkipDetail[] = [];
		const dirFolder = Object.assign(new TFolder(), { path: "空目录" });
		let exists = true;
		const trashFile = vi.fn(async () => {
			exists = false;
		});
		const rmdir = vi.fn(async () => {});
		const app = {
			vault: {
				getFileByPath: () => null,
				getAbstractFileByPath: (path: string) => (path === "空目录" ? dirFolder : null),
				adapter: {
					exists: async () => exists,
					list: async () => ({ files: ["空目录/.nomedia"], folders: [] }),
					rmdir,
				},
			},
			fileManager: { trashFile },
		} as unknown as App;
		const applier = new Applier(app, {} as SnapshotRemote, ".pickpen");
		const skipped = await applier.applyPlan(rmdirArgs(details));
		expect(skipped).toEqual([]);
		expect(trashFile).toHaveBeenCalledWith(dirFolder);
		expect(rmdir).not.toHaveBeenCalled();
	});

	it("trashFile 失败时退回递归 rmdir", async () => {
		debugLog.setEnabled(true);
		const details: DirRemoveSkipDetail[] = [];
		const dirFolder = Object.assign(new TFolder(), { path: "空目录" });
		const trashFile = vi.fn(async () => {
			throw new Error("trash unavailable");
		});
		const rmdir = vi.fn(async () => {});
		const app = {
			vault: {
				getFileByPath: () => null,
				getAbstractFileByPath: (path: string) => (path === "空目录" ? dirFolder : null),
				adapter: {
					exists: async () => true,
					list: async () => ({ files: ["空目录/.nomedia"], folders: [] }),
					rmdir,
				},
			},
			fileManager: { trashFile },
		} as unknown as App;
		const applier = new Applier(app, {} as SnapshotRemote, ".pickpen");
		const skipped = await applier.applyPlan(rmdirArgs(details));
		expect(skipped).toEqual([]);
		expect(trashFile).toHaveBeenCalled();
		expect(rmdir).toHaveBeenCalledWith("空目录", true);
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
