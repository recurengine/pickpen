// 远端目录 tombstone 在本地被 rmdir 跳过（非空）时：按轮次聚合上报一次 DirRemoveSkippedError
// （Phase=sync，context 带 dir_skip_* 计数，message 不带路径）。
import { describe, expect, it, vi } from "vitest";
import { TFolder } from "obsidian";

import { LocalSnapshotBuilder } from "../src/sync/local-snapshot";
import { PATH_MODE_PLAIN, treeRoot } from "../src/sync/path-codec";
import { ReconcileSession } from "../src/sync/session";
import { DirRemoveSkippedError } from "../src/sync/fs-errors";
import { KIND_DIR } from "../src/sync/types";
import type { BaseStore } from "../src/sync/base-store";
import type { PendingStore } from "../src/sync/pending-store";
import type { SnapshotRemote } from "../src/sync/remote";
import type { Entry, Snapshot } from "../src/sync/types";

const reportErrorMock = vi.hoisted(() => vi.fn());
vi.mock("../src/error-report/reporter", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/error-report/reporter")>();
	return { ...actual, reportError: reportErrorMock };
});

const DIR = "空目录";

function folder(path: string) {
	return Object.assign(new TFolder(), { path, children: [] });
}

async function fakeDeps(
	opts: { listFiles?: string[]; listFolders?: string[] } = {},
) {
	const listFiles = opts.listFiles ?? [`${DIR}/可见.md`];
	const listFolders = opts.listFolders ?? [];
	const baseEntries: Snapshot["entries"] = {
		[DIR]: { state: "active", kind: KIND_DIR, file_id: "dir-1" } as Entry,
	};
	const remoteEntries: Snapshot["entries"] = {
		[DIR]: { state: "deleted", kind: KIND_DIR } as Entry,
	};
	let base: Snapshot = {
		schema_version: 2,
		device_id: "dev-1",
		vault_id: "42",
		base_revision: "1",
		base_root_hash: await treeRoot(baseEntries, PATH_MODE_PLAIN),
		entries: baseEntries,
	};
	const head = {
		revision: 2n,
		rootHash: await treeRoot(remoteEntries, PATH_MODE_PLAIN),
		unchanged: false,
		syncIntervalMs: 0n,
		maxFileSizeBytes: 30n * 1024n * 1024n,
		localDebounceMs: 0n,
		pathEncryptionVersion: 0,
	};
	const dirFolder = folder(DIR);
	let dirExists = true;
	const rmdir = vi.fn(async () => {
		dirExists = false;
	});
	const list = vi.fn(async () => ({
		files: dirExists ? listFiles : [],
		folders: dirExists ? listFolders : [],
	}));
	const saveBase = vi.fn(async (snap: Snapshot) => {
		base = snap;
	});
	const commitSnapshot = vi.fn(async () => ({ revision: 2n, rootHash: head.rootHash, changed: true }));
	return {
		rmdir,
		list,
		commitSnapshot,
		deps: {
			app: {
				vault: {
					configDir: ".obsidian",
					adapter: {
						readBinary: vi.fn(async () => new Uint8Array()),
						writeBinary: vi.fn(async () => {}),
						stat: vi.fn(async () => null),
						read: vi.fn(async () => ""),
						exists: vi.fn(async (path: string) => path === DIR && dirExists),
						list,
						mkdir: vi.fn(async () => {}),
						rmdir,
					},
					getFiles: () => [],
					getAllLoadedFiles: () => (dirExists ? [dirFolder] : []),
					getFileByPath: () => null,
					getAbstractFileByPath: (path: string) => (path === DIR && dirExists ? dirFolder : null),
					trash: vi.fn(async () => {}),
				},
				workspace: { getLeavesOfType: () => [] },
			},
			getSettings: () => ({ accessToken: "t", vaultId: "42", deviceId: "dev-1" }),
			baseStore: {
				getBase: () => base as Snapshot | null,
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
					entries: remoteEntries,
				})),
				hasBlobs: vi.fn(async () => new Set<string>()),
				putBlob: vi.fn(async () => {}),
				getBlob: vi.fn(async () => new Uint8Array()),
				commitSnapshot,
			} as unknown as SnapshotRemote,
			caseInsensitive: false,
			onStatus: vi.fn(),
		},
	};
}

const tick = () => new Promise((r) => setTimeout(r, 5));
async function waitForIdle(session: ReconcileSession): Promise<void> {
	for (let i = 0; i < 400 && session.isRunning(); i++) await tick();
}

describe("目录删除被跳过上报", () => {
	it("rmdir 因非空被跳过 → 上报一次 DirRemoveSkippedError，context 带计数且不含路径", async () => {
		reportErrorMock.mockClear();
		const { deps, rmdir } = await fakeDeps();
		const session = new ReconcileSession(deps as never);
		session.requestRun({ forceAudit: true });
		await waitForIdle(session);
		session.dispose();

		expect(rmdir).not.toHaveBeenCalled(); // 非空 → 跳过，不删本地
		const calls = reportErrorMock.mock.calls.filter(([, err]) => err instanceof DirRemoveSkippedError);
		expect(calls).toHaveLength(1);
		const [phase, err, extra] = calls[0] as [string, DirRemoveSkippedError, Record<string, unknown>];
		expect(phase).toBe("sync");
		expect(err.nonEmptyCount).toBe(1);
		expect(err.failedCount).toBe(0);
		expect(err.message).not.toContain(DIR);
		expect(extra).toMatchObject({
			dirSkipCount: 1,
			dirSkipNonEmptyCount: 1,
			dirSkipFailedCount: 0,
		});
	});

	it("只含隐藏文件的目录：远端删除时连同隐藏内容一并移除，不上报、下一轮不再 put", async () => {
		reportErrorMock.mockClear();
		const { deps, rmdir, commitSnapshot } = await fakeDeps({ listFiles: [`${DIR}/.nomedia`] });
		const session = new ReconcileSession(deps as never);
		session.requestRun({ forceAudit: true });
		await waitForIdle(session);

		expect(rmdir).toHaveBeenCalledTimes(1);
		expect(rmdir).toHaveBeenCalledWith(DIR, true);
		const reports = reportErrorMock.mock.calls.filter(([, err]) => err instanceof DirRemoveSkippedError);
		expect(reports).toHaveLength(0);
		const putsOf = (call: unknown[]): number => {
			const req = call[0] as { puts?: unknown[] };
			return req.puts?.length ?? 0;
		};
		for (const call of commitSnapshot.mock.calls) expect(putsOf(call)).toBe(0);

		// 本地目录已不在：再跑一轮也不会把目录 put 回远端
		session.requestRun({ forceAudit: true });
		await waitForIdle(session);
		session.dispose();
		for (const call of commitSnapshot.mock.calls) expect(putsOf(call)).toBe(0);
	});
});
