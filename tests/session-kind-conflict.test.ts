// 文件/目录 kind 冲突：本地是文件、远端是目录（或反向）时，写子路径/覆盖目录会抛
// FILE_NOTCREATED / 读目录失败，必须阻塞并让 recover 跳过。
import { describe, expect, it, vi } from "vitest";
import { TFile } from "obsidian";

import { sha256Hex } from "../src/sync/content-hash";
import { LocalSnapshotBuilder } from "../src/sync/local-snapshot";
import { PATH_MODE_PLAIN, treeRoot } from "../src/sync/path-codec";
import { ReconcileSession, type SyncStatus } from "../src/sync/session";
import type { BaseStore } from "../src/sync/base-store";
import type { PendingStore } from "../src/sync/pending-store";
import type { SnapshotRemote } from "../src/sync/remote";
import type { Entry, PendingLog, Snapshot } from "../src/sync/types";

const enc = new TextEncoder();
const active = (hash: string, size = "1"): Entry => ({ state: "active", content_hash: hash, size });
const activeDir = (fileId = "dir-1"): Entry => ({ state: "active", kind: 2, file_id: fileId });
const file = (path: string) => Object.assign(new TFile(), { path });

function fakeDeps(overrides: {
	manifestEntries: Snapshot["entries"];
	headRoot: string;
	pending?: PendingLog | null;
	localFiles?: Array<{ path: string; stat: { mtime: number; size: number } }>;
	content?: Uint8Array;
	caseInsensitive?: boolean;
	unchanged?: boolean;
}) {
	const base: Snapshot = {
		schema_version: 2,
		device_id: "dev-1",
		vault_id: "42",
		base_revision: "1",
		base_root_hash: "r1",
		entries: {},
	};
	let pending = overrides.pending ?? null;
	const files = overrides.localFiles ?? [];
	const allLocal = files.map((f) => file(f.path));
	const content = overrides.content ?? enc.encode("x");
	const writeBinary = vi.fn(async () => {});
	const head = {
		revision: 1n,
		rootHash: overrides.headRoot,
		unchanged: overrides.unchanged ?? false,
		syncIntervalMs: 0n,
		maxFileSizeBytes: 30n * 1024n * 1024n,
		localDebounceMs: 0n,
		pathEncryptionVersion: 0,
	};
	const saveBase = vi.fn(async () => {});
	const clear = vi.fn(async () => {
		pending = null;
	});
	const commitSnapshot = vi.fn(async () => ({
		revision: 2n,
		rootHash: overrides.headRoot,
		changed: true,
	}));
	return {
		saveBase,
		writeBinary,
		clear,
		commitSnapshot,
		deps: {
			app: {
				vault: {
					configDir: ".obsidian",
					adapter: {
						readBinary: vi.fn(async () => content),
						writeBinary,
						stat: vi.fn(async () => null),
						read: vi.fn(async () => ""),
						exists: vi.fn(async () => false),
						mkdir: vi.fn(async () => {}),
						rmdir: vi.fn(async () => {}),
					},
					getFiles: () => files,
					getAllLoadedFiles: () => allLocal,
					getFileByPath: () => null,
					getAbstractFileByPath: () => null,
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
				getPending: () => pending,
				writePrepared: vi.fn(async () => {}),
				markCommitted: vi.fn(async () => {}),
				markApplying: vi.fn(async () => {}),
				clear,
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
					entries: overrides.manifestEntries,
				})),
				hasBlobs: vi.fn(async () => new Set<string>()),
				putBlob: vi.fn(async () => {}),
				getBlob: vi.fn(async () => content),
				commitSnapshot,
			} as unknown as SnapshotRemote,
			caseInsensitive: overrides.caseInsensitive ?? true,
			onStatus: vi.fn(),
		},
	};
}

const tick = () => new Promise((r) => setTimeout(r, 5));
async function waitForIdle(session: ReconcileSession): Promise<void> {
	for (let i = 0; i < 200 && session.isRunning(); i++) await tick();
}
function lastStatus(deps: { onStatus: unknown }): SyncStatus {
	const onStatus = deps.onStatus as ReturnType<typeof vi.fn>;
	return onStatus.mock.calls[onStatus.mock.calls.length - 1]?.[0] as SyncStatus;
}

describe("文件/目录 kind 冲突", () => {
	it("远端目录 X/child + 本地文件 X：不写盘、不提交，状态标 file_dir_conflict", async () => {
		const content = enc.encode("x");
		const hash = await sha256Hex(content);
		const entries: Snapshot["entries"] = {
			X: activeDir(),
			"X/child.md": active(hash, String(content.length)),
		};
		const headRoot = await treeRoot(entries, PATH_MODE_PLAIN);
		const { deps, writeBinary, commitSnapshot } = fakeDeps({
			manifestEntries: entries,
			headRoot,
			localFiles: [{ path: "X", stat: { mtime: 1, size: content.length } }],
			content,
		});
		const session = new ReconcileSession(deps as never);
		session.requestRun({ forceAudit: true });
		await waitForIdle(session);
		session.dispose();

		expect(writeBinary).not.toHaveBeenCalled();
		expect(commitSnapshot).not.toHaveBeenCalled();
		const status = lastStatus(deps);
		expect(status.lastError).toBe("");
		expect(status.blockedDetails).toEqual(
			expect.arrayContaining([
				{ path: "X", reason: "file_dir_conflict" },
				{ path: "X/child.md", reason: "file_dir_conflict" },
			]),
		);
	});

	it("毒 pending 写入本地文件 X 的子路径：跳过、清 pending、Base 标 unverified", async () => {
		const content = enc.encode("x");
		const hash = await sha256Hex(content);
		const entries: Snapshot["entries"] = {
			X: activeDir(),
			"X/child.md": active(hash, String(content.length)),
		};
		const headRoot = await treeRoot(entries, PATH_MODE_PLAIN);
		const pending: PendingLog = {
			schema_version: 2,
			vault_id: "42",
			base_revision: "1",
			base_root_hash: "r1",
			target_root_hash: headRoot,
			phase: "applying",
			target_revision: "1",
			apply_actions: [
				{ kind: "write", path: "X/child.md", content_hash: hash, size: String(content.length) },
			],
			created_at: "2026-12-03T00:00:00Z",
			path_mode: 0,
		};
		const { deps, writeBinary, saveBase, clear } = fakeDeps({
			manifestEntries: entries,
			headRoot,
			pending,
			localFiles: [{ path: "X", stat: { mtime: 1, size: content.length } }],
			content,
			unchanged: true,
		});
		const session = new ReconcileSession(deps as never);
		session.requestRun({ forceAudit: true });
		await waitForIdle(session);
		session.dispose();

		expect(writeBinary).not.toHaveBeenCalled();
		expect(clear).toHaveBeenCalled();
		expect(saveBase).toHaveBeenCalled();
		const opts = (saveBase.mock.calls[0] as unknown[])[1] as { unverified: (p: string) => boolean };
		expect(opts.unverified("X/child.md")).toBe(true);
		expect(lastStatus(deps).lastError).toBe("");
	});
});
