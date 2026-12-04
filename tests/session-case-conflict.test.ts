// 大小写冲突：移动端按大小写不敏感处理，远端/本地仅大小写不同的路径必须阻塞，
// 不能写盘（部分存储会抛 FILE_NOTCREATED，部分会静默合并）。
import { describe, expect, it, vi } from "vitest";
import { TFolder, TFile } from "obsidian";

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

function folder(path: string) {
	return Object.assign(new TFolder(), { path, children: [] });
}
function file(path: string) {
	return Object.assign(new TFile(), { path });
}

function fakeDeps(overrides: {
	manifestEntries: Snapshot["entries"];
	headRoot: string;
	pending?: PendingLog | null;
	localFiles?: Array<{ path: string; stat: { mtime: number; size: number } }>;
	allLocal?: Array<TFile | TFolder>;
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
	const allLocal = overrides.allLocal ?? files.map((f) => file(f.path));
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

describe("大小写冲突", () => {
	it("远端 IMA/x.md + 本地 ima/x.md：不写盘、不提交，状态标 case_conflict", async () => {
		const content = enc.encode("same");
		const hash = await sha256Hex(content);
		const entries = { "IMA/x.md": active(hash, String(content.length)) };
		const headRoot = await treeRoot(entries, PATH_MODE_PLAIN);
		const { deps, writeBinary, commitSnapshot } = fakeDeps({
			manifestEntries: entries,
			headRoot,
			localFiles: [{ path: "ima/x.md", stat: { mtime: 1, size: content.length } }],
			allLocal: [folder("ima"), file("ima/x.md")],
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
				{ path: "ima/x.md", reason: "case_conflict" },
				{ path: "IMA/x.md", reason: "case_conflict" },
			]),
		);
	});

	it("毒 pending 写入大小写变体：跳过、清 pending、Base 标 unverified", async () => {
		const content = enc.encode("same");
		const hash = await sha256Hex(content);
		const entries = { "IMA/x.md": active(hash, String(content.length)) };
		const headRoot = await treeRoot(entries, PATH_MODE_PLAIN);
		const pending: PendingLog = {
			schema_version: 2,
			vault_id: "42",
			base_revision: "1",
			base_root_hash: "r1",
			target_root_hash: headRoot,
			phase: "applying",
			target_revision: "1",
			apply_actions: [{ kind: "write", path: "IMA/x.md", content_hash: hash, size: String(content.length) }],
			created_at: "2026-12-03T00:00:00Z",
			path_mode: 0,
		};
		const { deps, writeBinary, saveBase, clear } = fakeDeps({
			manifestEntries: entries,
			headRoot,
			pending,
			localFiles: [{ path: "ima/x.md", stat: { mtime: 1, size: content.length } }],
			allLocal: [folder("ima"), file("ima/x.md")],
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
		expect(opts.unverified("IMA/x.md")).toBe(true);
		expect(lastStatus(deps).lastError).toBe("");
	});
});
