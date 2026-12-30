// 大小写重复路径导致的同步死循环回归：
// 远端/Base 同时存在仅大小写不同的两条 active 路径（AI/Poteto skills.md 与 AI/poteto skills.md），
// Windows 等大小写不敏感文件系统上两者是同一个物理文件。
// - 桌面按大小写不敏感判定后（caseInsensitive: true）：两条都进 case_conflict 阻塞，不下载、不提交；
// - 兜底：即使未识别为大小写冲突，apply 阶段 expectedAbsent 跳过也不能每轮紧循环，
//   连续 3 轮跳过 → 转 write_skipped 阻塞并退避。
import { describe, expect, it, vi } from "vitest";
import { TFolder, TFile } from "obsidian";

import { caseInsensitiveOf } from "../src/sync/local-platform";
import { sha256Hex } from "../src/sync/content-hash";
import { LocalSnapshotBuilder } from "../src/sync/local-snapshot";
import { PATH_MODE_PLAIN, treeRoot } from "../src/sync/path-codec";
import { ReconcileSession, type SyncStatus } from "../src/sync/session";
import { KIND_DIR } from "../src/sync/types";
import type { BaseStore } from "../src/sync/base-store";
import type { PendingStore } from "../src/sync/pending-store";
import type { SnapshotRemote } from "../src/sync/remote";
import type { Entry, Snapshot } from "../src/sync/types";

const enc = new TextEncoder();
const LOWER = "AI/poteto skills.md"; // 远端残留的小写路径（185B 明文）
const UPPER = "AI/Poteto skills.md"; // 本地磁盘/索引里的大写路径（14KB 明文）

function folder(path: string) {
	return Object.assign(new TFolder(), { path, children: [] });
}
function file(path: string) {
	return Object.assign(new TFile(), { path });
}

async function fakeDeps(caseInsensitive: boolean) {
	const small = enc.encode("stale copy"); // 小写路径的远端内容
	const big = enc.encode("current note"); // 大写路径的内容（= 磁盘上同一个物理文件）
	const smallHash = await sha256Hex(small);
	const bigHash = await sha256Hex(big);
	const entries: Snapshot["entries"] = {
		AI: { state: "active", kind: KIND_DIR, file_id: "dir-1" } as Entry,
		[UPPER]: { state: "active", content_hash: bigHash, size: String(big.length) } as Entry,
		// 小写路径在 Base 里是 out_of_scope（Bootstrap 语义）：本地缺失时 gen 出下载动作
		[LOWER]: {
			state: "active",
			content_hash: smallHash,
			size: String(small.length),
			out_of_scope: true,
		} as Entry,
	};
	const base: Snapshot = {
		schema_version: 2,
		device_id: "dev-1",
		vault_id: "42",
		base_revision: "1",
		base_root_hash: await treeRoot(entries, PATH_MODE_PLAIN),
		entries,
	};
	const head = {
		revision: 1n,
		rootHash: base.base_root_hash,
		unchanged: true,
		syncIntervalMs: 0n,
		maxFileSizeBytes: 30n * 1024n * 1024n,
		localDebounceMs: 0n,
		pathEncryptionVersion: 0,
	};
	const bigFile = file(UPPER);
	const writeBinary = vi.fn(async (_path: string, _data?: ArrayBuffer) => {});
	// 模拟 Windows 大小写不敏感：小写路径在索引里查不到 TFile，但磁盘上能解析到同一物理文件（大写那份内容）
	const readBinary = vi.fn(async (path: string) =>
		path === UPPER || path === LOWER ? big : small,
	);
	const exists = vi.fn(async (path: string) => path === LOWER);
	const saveBase = vi.fn(async () => {});
	const commitSnapshot = vi.fn(async () => ({ revision: 1n, rootHash: head.rootHash, changed: false }));
	const getBlob = vi.fn(async (hash: string) => (hash === smallHash ? small : big));
	return {
		small,
		big,
		smallHash,
		bigHash,
		writeBinary,
		commitSnapshot,
		getBlob,
		deps: {
			app: {
				vault: {
					configDir: ".obsidian",
					adapter: {
						readBinary,
						writeBinary,
						stat: vi.fn(async () => null),
						read: vi.fn(async () => ""),
						exists,
						mkdir: vi.fn(async () => {}),
						rmdir: vi.fn(async () => {}),
					},
					getFiles: () => [bigFile],
					getAllLoadedFiles: () => [folder("AI"), bigFile],
					getFileByPath: (path: string) => (path === UPPER ? bigFile : null),
					getAbstractFileByPath: (path: string) => {
						if (path === UPPER) return bigFile;
						if (path === "AI") return folder("AI");
						return null;
					},
					trash: vi.fn(async () => {}),
				},
				workspace: { getLeavesOfType: () => [] },
			},
			getSettings: () => ({ accessToken: "t", vaultId: "42", deviceId: "dev-1" }),
			baseStore: {
				getBase: vi.fn(() => base as Snapshot | null),
				saveBase,
				reset: vi.fn(),
				flush: vi.fn(async () => {}),
			} as unknown as BaseStore,
			pendingStore: {
				getPending: () => null,
				writePrepared: vi.fn(async () => {}),
				markCommitted: vi.fn(async () => {}),
				markApplying: vi.fn(async () => {}),
				clear: vi.fn(async () => {}),
			} as unknown as PendingStore,
			localBuilder: new LocalSnapshotBuilder(),
			pluginDir: ".obsidian/plugins/pickpen",
			pluginId: "pickpen",
			remote: {
				pollHead: vi.fn(async () => ({ ...head })),
				getHead: vi.fn(async () => ({ ...head })),
				getManifest: vi.fn(async () => ({
					revision: head.revision,
					rootHash: head.rootHash,
					vaultId: "42",
					entries,
				})),
				hasBlobs: vi.fn(async () => new Set<string>()),
				putBlob: vi.fn(async () => {}),
				getBlob,
				commitSnapshot,
			} as unknown as SnapshotRemote,
			caseInsensitive,
			onStatus: vi.fn(),
		},
	};
}

const tick = () => new Promise((r) => setTimeout(r, 5));
async function waitForIdle(session: ReconcileSession): Promise<void> {
	for (let i = 0; i < 400 && session.isRunning(); i++) await tick();
}
function lastStatus(deps: { onStatus: unknown }): SyncStatus {
	const onStatus = deps.onStatus as ReturnType<typeof vi.fn>;
	return onStatus.mock.calls[onStatus.mock.calls.length - 1]?.[0] as SyncStatus;
}

describe("大小写不敏感文件系统判定", () => {
	it("桌面 Windows/macOS 移动端为 true，Linux 桌面为 false", () => {
		expect(caseInsensitiveOf(true, false, false)).toBe(true); // 移动端
		expect(caseInsensitiveOf(false, true, false)).toBe(true); // Windows 桌面
		expect(caseInsensitiveOf(false, false, true)).toBe(true); // macOS 桌面
		expect(caseInsensitiveOf(false, false, false)).toBe(false); // Linux 桌面
	});
});

describe("仅大小写不同的重复路径（桌面大小写不敏感）", () => {
	it("识别为 case 冲突：不下载、不写盘、不提交", async () => {
		const { deps, writeBinary, commitSnapshot, getBlob } = await fakeDeps(true);
		const session = new ReconcileSession(deps as never);
		session.requestRun({ forceAudit: true });
		await waitForIdle(session);
		session.dispose();

		expect(getBlob).not.toHaveBeenCalled();
		expect(writeBinary).not.toHaveBeenCalled();
		expect(commitSnapshot).not.toHaveBeenCalled();
		const status = lastStatus(deps);
		expect(status.lastError).toBe("");
		expect(status.blockedDetails).toEqual(
			expect.arrayContaining([
				{ path: LOWER, reason: "case_conflict" },
				{ path: UPPER, reason: "case_conflict" },
			]),
		);
	});

	it("未识别为冲突时（兜底）：连续跳过 3 轮后转 write_skipped 阻塞，不再紧循环", async () => {
		const { deps, writeBinary, commitSnapshot } = await fakeDeps(false);
		const session = new ReconcileSession(deps as never);
		session.requestRun({ forceAudit: true });
		await waitForIdle(session);
		session.dispose();

		// 3 轮（APPLY_SKIP_SUPPRESS_AFTER）后转阻塞并停：不会无限轮转
		expect(commitSnapshot).toHaveBeenCalledTimes(3);
		expect(writeBinary.mock.calls.map((c) => c[0])).not.toContain(LOWER);
		const status = lastStatus(deps);
		expect(status.lastError).toBe("");
		expect(status.blockedDetails).toEqual(
			expect.arrayContaining([{ path: LOWER, reason: "write_skipped" }]),
		);
		expect(session.isRunning()).toBe(false);
	});
});
