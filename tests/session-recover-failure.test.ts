// recover 普通失败（FILE_NOTCREATED 等未分类错误）：保留 pending、状态可见、60s 退避；
// 手动同步可绕过退避立即重试。
import { describe, expect, it, vi } from "vitest";
import { App } from "obsidian";
import { sha256Hex } from "../src/sync/content-hash";
import { LocalSnapshotBuilder } from "../src/sync/local-snapshot";
import { ReconcileSession } from "../src/sync/session";
import type { BaseStore } from "../src/sync/base-store";
import type { PendingStore } from "../src/sync/pending-store";
import type { SnapshotRemote } from "../src/sync/remote";
import type { PendingLog } from "../src/sync/types";

const enc = new TextEncoder();

function fakeDeps(content: Uint8Array, pending: PendingLog) {
	let pendingState: PendingLog | null = pending;
	const writeBinary = vi.fn(async (path: string) => {
		if (path === "core.json") throw new Error("FILE_NOTCREATED");
	});
	const saveBase = vi.fn(async () => {});
	const clear = vi.fn(async () => {
		pendingState = null;
	});
	const commitSnapshot = vi.fn(async () => ({ revision: 2n, rootHash: "r1", changed: true }));
	const head = {
		revision: 1n,
		rootHash: "r1",
		unchanged: false,
		syncIntervalMs: 0n,
		maxFileSizeBytes: 30n * 1024n * 1024n,
		localDebounceMs: 0n,
		pathEncryptionVersion: 0,
	};
	return {
		writeBinary,
		saveBase,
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
					getFiles: () => [],
					getAllLoadedFiles: () => [],
					getFileByPath: () => null,
					getAbstractFileByPath: () => null,
					trash: vi.fn(async () => {}),
				},
				workspace: { getLeavesOfType: () => [] },
			} as unknown as App,
			getSettings: () => ({ accessToken: "t", vaultId: "42", deviceId: "dev-1" }),
			baseStore: {
				getBase: () => null,
				saveBase,
				reset: vi.fn(),
				flush: vi.fn(async () => {}),
			} as unknown as BaseStore,
			pendingStore: {
				getPending: () => pendingState,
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
					entries: {},
				})),
				hasBlobs: vi.fn(async () => new Set<string>()),
				putBlob: vi.fn(async () => {}),
				getBlob: vi.fn(async () => content),
				commitSnapshot,
			} as unknown as SnapshotRemote,
			caseInsensitive: false,
			onStatus: vi.fn(),
		},
	};
}

const tick = () => new Promise((r) => setTimeout(r, 5));
async function waitForIdle(session: ReconcileSession): Promise<void> {
	for (let i = 0; i < 200 && session.isRunning(); i++) await tick();
}
function lastStatus(deps: { onStatus: unknown }) {
	const onStatus = deps.onStatus as ReturnType<typeof vi.fn>;
	return onStatus.mock.calls[onStatus.mock.calls.length - 1]?.[0] as { lastError: string };
}

describe("recover 普通失败", () => {
	it("保留 pending、状态可见、退避内后台不重试、手动可绕过", async () => {
		const content = enc.encode("core");
		const hash = await sha256Hex(content);
		const pending: PendingLog = {
			schema_version: 2,
			vault_id: "42",
			base_revision: "1",
			base_root_hash: "r1",
			target_root_hash: "r1",
			phase: "applying",
			target_revision: "1",
			apply_actions: [
				{ kind: "write", path: "core.json", content_hash: hash, size: String(content.length) },
			],
			created_at: new Date().toISOString(),
			path_mode: 0,
		};
		const { deps, writeBinary, saveBase, clear } = fakeDeps(content, pending);
		const session = new ReconcileSession(deps as never);

		session.requestRun({ forceAudit: true });
		await waitForIdle(session);
		expect(writeBinary).toHaveBeenCalledTimes(1);
		expect(clear).not.toHaveBeenCalled();
		expect(saveBase).not.toHaveBeenCalled();
		expect(lastStatus(deps).lastError).not.toBe("");

		// 退避窗口内的后台轮次不再碰写盘
		session.requestRun({ forceAudit: true });
		await waitForIdle(session);
		expect(writeBinary).toHaveBeenCalledTimes(1);

		// 手动同步绕过退避，立即重试（仍失败，计数 +1）
		session.requestRun({ forceAudit: true, interactive: true });
		await waitForIdle(session);
		expect(writeBinary).toHaveBeenCalledTimes(2);

		session.dispose();
	});
});
