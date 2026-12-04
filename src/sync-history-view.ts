// 同步历史（三栏）：左栏同步记录分页列表；中栏变更文件树；右栏变更内容预览。
// 数据来源为服务端同步历史；内容读取先走历史通道，失败后回退当前 Head 的 active 通道。
// 桌面三栏，移动端三级下钻（记录 → 变更树 → 内容）。

import {
	App,
	ButtonComponent,
	Component,
	MarkdownRenderer,
	MarkdownView,
	Modal,
	Notice,
	Platform,
	setIcon,
	ToggleComponent,
} from "obsidian";

import { openForLocal, vaultKeys } from "./crypto/vault-key-store";
import { debugLog } from "./debug-log";
import { normalize } from "./excludes";
import { EntryKind, SyncChangeAction, type SyncChange, type SyncHistoryRecord } from "./gen/proto/sync/sync.ext_pb";
import { diffTexts } from "./history-diff";
import {
	formatHistorySize,
	formatHistoryTime,
	isBinaryContent,
	renderDiff,
	versionSourceLabel,
} from "./history-view";
import type PickpenPlugin from "./index";
import { isBlobNotReferenced, isUnauthenticated } from "./remote-connect";
import { decodeCommitMessage } from "./sync/commit-message";
import { restoreRejectReason } from "./sync/path";
import { currentLocalPlatform } from "./sync/local-platform";
import { decodeStoredPath } from "./sync/path-codec";
import { ensureParentDirs, toArrayBuffer, writeLocalFile } from "./sync/vault-io";
import { buildChangeTree, changeActionLabel, type TreeNode } from "./sync-history-tree";
import { captureOpenViews, refreshOpenViews } from "./view-sync";

const HISTORY_PAGE_SIZE = 50;
const CHANGE_PAGE_SIZE = 500;
/** 变更数量超过该值时目录默认折叠，避免一次渲染上万节点 */
const COLLAPSE_TREE_AFTER = 500;
const UNDECODABLE_PATH = "（无法解密路径）";

type MobileScreen = "history" | "changes" | "content";

/** installSyncHistoryFeature 注册命令面板入口「查看同步历史」 */
export function installSyncHistoryFeature(plugin: PickpenPlugin): void {
	plugin.addCommand({
		id: "sync-history",
		name: "查看同步历史",
		callback: () => {
			if (!plugin.settings.accessToken || !plugin.settings.vaultId) {
				new Notice("请先登录并绑定仓库");
				return;
			}
			openSyncHistory(plugin.app, plugin);
		},
	});
}

/** openSyncHistory 打开同步历史弹窗（设置面板「同步」区共用） */
export function openSyncHistory(app: App, plugin: PickpenPlugin): void {
	if (!plugin.settings.accessToken || !plugin.settings.vaultId) {
		new Notice("请先登录并绑定仓库");
		return;
	}
	new SyncHistoryModal(app, plugin).open();
}

class SyncHistoryModal extends Modal {
	private readonly plugin: PickpenPlugin;

	private records: SyncHistoryRecord[] = [];
	private pageToken = "";
	private hasMore = false;
	private loading = false;

	private selectedRecord: SyncHistoryRecord | null = null;
	private changes: SyncChange[] = [];
	private changesPageToken = "";
	private changesHasMore = false;
	private changesLoading = false;
	private changesGeneration = 0;
	private tree: TreeNode<SyncChange>[] = [];
	private readonly collapsedPaths = new Set<string>();

	private selectedChange: SyncChange | null = null;
	private selectedContent: Uint8Array | null = null;
	private selectedText: string | null = null;
	private selectedBinary = false;
	private currentText = "";
	private currentLoaded = false;
	private currentBinary = false;
	private currentMissing = false;
	private showDiff = false;
	private selectionGeneration = 0;
	private renderGeneration = 0;
	private markdownComponent: Component | null = null;
	private closed = false;
	private restoring = false;

	private listEl: HTMLElement | null = null;
	private treeEl: HTMLElement | null = null;
	private previewHeadEl: HTMLElement | null = null;
	private previewBodyEl: HTMLElement | null = null;
	private actionsEl: HTMLElement | null = null;
	private diffToggle: ToggleComponent | null = null;
	private copyButton: ButtonComponent | null = null;
	private restoreButton: ButtonComponent | null = null;
	private restoreAllButton: ButtonComponent | null = null;
	private mobileMainEl: HTMLElement | null = null;
	private mobileBackEl: HTMLElement | null = null;
	private screen: MobileScreen = "history";

	constructor(app: App, plugin: PickpenPlugin) {
		super(app);
		this.plugin = plugin;
		this.modalEl.classList.add("pickpen-history-modal", "pickpen-sync-history-modal");
		if (Platform.isMobile) this.modalEl.classList.add("is-mobile");
	}

	async onOpen(): Promise<void> {
		// 加密仓库：路径、提交信息与内容都需要内容密钥；未解锁先弹解锁窗
		if (vaultKeys.isEncrypted() && vaultKeys.isLocked()) {
			const ok = await this.plugin.ensureVaultUnlocked(true);
			if (!ok) {
				this.contentEl.empty();
				this.contentEl.createDiv({
					cls: "pickpen-vault-message is-error",
					text: "需要解锁仓库后才能查看同步历史",
				});
				return;
			}
		}
		this.contentEl.empty();
		if (Platform.isMobile) {
			this.renderMobileShell();
		} else {
			this.renderDesktopShell();
		}
		await this.loadHistories(true);
	}

	onClose(): void {
		this.closed = true;
		this.changesGeneration++;
		this.selectionGeneration++;
		this.renderGeneration++;
		this.disposeMarkdown();
		this.records = [];
		this.changes = [];
		this.selectedRecord = null;
		this.selectedChange = null;
		this.mobileBackEl = null;
		this.contentEl.empty();
	}

	// ===== 桌面布局 =====

	private renderDesktopShell(): void {
		const { contentEl } = this;
		const header = contentEl.createDiv({ cls: "pickpen-history-header" });
		header.createEl("h3", { text: "同步历史" });
		new ButtonComponent(header)
			.setButtonText("刷新")
			.onClick(() => {
				if (this.restoring) return;
				this.records = [];
				this.pageToken = "";
				this.selectedRecord = null;
				this.changes = [];
				this.tree = [];
				this.selectedChange = null;
				this.resetPreview();
				this.updateRestoreAllButton();
				void this.loadHistories(true);
			});
		const split = contentEl.createDiv({ cls: "pickpen-history-split pickpen-sync-history-split" });
		const listPane = split.createDiv({ cls: "pickpen-history-list-pane" });
		this.listEl = listPane.createDiv({ cls: "pickpen-history-list" });
		const changesPane = split.createDiv({ cls: "pickpen-sync-history-changes-pane" });
		this.renderChangesActionsRow(changesPane);
		const treeScroll = changesPane.createDiv({ cls: "pickpen-sync-history-tree-scroll" });
		this.treeEl = treeScroll.createDiv({ cls: "pickpen-sync-tree" });
		const previewPane = split.createDiv({ cls: "pickpen-history-pane" });
		this.previewHeadEl = previewPane.createDiv({ cls: "pickpen-history-preview-head" });
		this.actionsEl = previewPane.createDiv({ cls: "pickpen-history-restore pickpen-history-desktop-actions" });
		this.previewBodyEl = previewPane.createDiv({
			cls: "pickpen-history-preview-body markdown-preview-view",
		});
		this.treeEl.createDiv({ cls: "pickpen-vault-message", text: "选择左侧同步记录查看变更" });
		this.previewHeadEl.createDiv({ cls: "pickpen-vault-message", text: "选择右侧变更文件查看内容" });
	}

	// ===== 移动端布局（三级下钻） =====

	private renderMobileShell(): void {
		this.setTitle("同步历史");
		const header = this.titleEl.parentElement;
		header?.addClass("pickpen-history-mobile-header");
		if (header) this.mountMobileBackButton(header);
		this.contentEl.addClass("pickpen-history-mobile-content");
		this.mobileMainEl = this.contentEl.createDiv({ cls: "pickpen-history-mobile-main" });
		this.renderMobileHistoryScreen();
	}

	// mountMobileBackButton 标题左侧的返回图标：列表页隐藏，变更树/内容页显示
	private mountMobileBackButton(header: HTMLElement): void {
		const back = header.createEl("button", {
			cls: "pickpen-sync-history-back",
			attr: { "aria-label": "返回" },
		});
		header.insertBefore(back, this.titleEl);
		setIcon(back, "chevron-left");
		back.addEventListener("click", () => this.mobileBack());
		this.mobileBackEl = back;
		this.updateMobileBackButton();
	}

	// mobileBack 移动端返回：内容 → 变更树 → 同步记录
	private mobileBack(): void {
		if (this.restoring) return;
		if (this.screen === "content") this.renderMobileChangesScreen();
		else if (this.screen === "changes") this.renderMobileHistoryScreen();
	}

	private updateMobileBackButton(): void {
		this.mobileBackEl?.classList.toggle("is-hidden", this.screen === "history");
	}

	// renderChangesActionsRow 桌面端第二栏顶部操作：恢复本次同步的全部文件
	// （移动端收纳在记录摘要行右侧，见 renderMobileChangesScreen）
	private renderChangesActionsRow(container: HTMLElement): void {
		const row = container.createDiv({ cls: "pickpen-sync-history-changes-actions" });
		this.restoreAllButton = new ButtonComponent(row)
			.setButtonText("恢复所有文件")
			.setDisabled(true)
			.onClick(() => void this.requestRestoreAll());
		this.updateRestoreAllButton();
	}

	private renderMobileHistoryScreen(): void {
		if (!this.mobileMainEl) return;
		this.screen = "history";
		this.mobileMainEl.empty();
		this.mobileMainEl.removeClass("is-detail");
		this.updateMobileBackButton();
		this.listEl = this.mobileMainEl.createDiv({ cls: "pickpen-history-list is-mobile" });
		this.renderHistoryList();
	}

	private renderMobileChangesScreen(): void {
		if (!this.mobileMainEl) return;
		this.screen = "changes";
		this.mobileMainEl.empty();
		this.mobileMainEl.addClass("is-detail");
		this.updateMobileBackButton();
		const actions = this.mobileMainEl.createDiv({ cls: "pickpen-history-mobile-actions" });
		if (this.selectedRecord) {
			const head = actions.createDiv({ cls: "pickpen-sync-history-summary" });
			head.createSpan({ text: formatHistoryTime(this.selectedRecord.createdAt) });
			const source = versionSourceLabel(this.selectedRecord.source);
			head.createSpan({ cls: `pickpen-history-badge ${source.cls}`, text: source.text });
		}
		// 「恢复所有文件」收纳在记录摘要行右侧，不再单独占一行
		this.restoreAllButton = new ButtonComponent(actions)
			.setButtonText("恢复所有文件")
			.setDisabled(true)
			.onClick(() => void this.requestRestoreAll());
		this.restoreAllButton.buttonEl.addClass("pickpen-sync-history-restore-all");
		this.updateRestoreAllButton();
		this.treeEl = this.mobileMainEl.createDiv({ cls: "pickpen-sync-tree is-mobile" });
		this.renderTree();
	}

	private renderMobileContentScreen(change: SyncChange): void {
		if (!this.mobileMainEl) return;
		this.screen = "content";
		this.mobileMainEl.empty();
		this.mobileMainEl.addClass("is-detail");
		this.updateMobileBackButton();
		this.actionsEl = this.mobileMainEl.createDiv({ cls: "pickpen-history-restore is-mobile" });
		this.previewHeadEl = this.mobileMainEl.createDiv({
			cls: "pickpen-history-preview-head is-mobile",
		});
		this.previewBodyEl = this.mobileMainEl.createDiv({
			cls: "pickpen-history-preview-body is-mobile markdown-preview-view",
		});
		this.renderPreviewHead(change);
		this.renderActions(change);
	}

	// ===== 同步记录列表 =====

	private async loadHistories(first: boolean): Promise<void> {
		if (this.loading || this.closed) return;
		this.loading = true;
		if (first && this.records.length === 0) {
			if (this.listEl) this.renderLoading(this.listEl, "正在加载同步历史…");
		}
		try {
			const resp = await this.plugin.remote.listSyncHistory(
				HISTORY_PAGE_SIZE,
				first ? "" : this.pageToken,
			);
			if (this.closed) return;
			for (const record of resp.records) {
				if (!record.message || !record.messageEncrypted) continue;
				try {
					record.message = await decodeCommitMessage(record.message, true);
				} catch {
					record.message = "（无法解密提交信息）";
				}
			}
			if (first) this.records = [];
			this.records.push(...resp.records);
			this.pageToken = resp.nextPageToken;
			this.hasMore = resp.hasMore;
			this.renderHistoryList();
		} catch (err) {
			if (this.closed) return;
			if (!this.listEl) return;
			if (first) this.listEl.empty();
			if (isUnauthenticated(err)) {
				this.listEl.createDiv({ cls: "pickpen-vault-message is-error", text: "登录已失效，请重新登录" });
				return;
			}
			const e = err as { rawMessage?: string };
			const error = this.listEl.createDiv({ cls: "pickpen-history-load-error" });
			error.createDiv({
				cls: "pickpen-vault-message is-error",
				text: `同步历史加载失败：${e.rawMessage ?? String(err)}`,
			});
			new ButtonComponent(error).setButtonText("重试").onClick(() => void this.loadHistories(first));
		} finally {
			this.loading = false;
		}
	}

	private renderHistoryList(): void {
		if (!this.listEl) return;
		this.listEl.empty();
		if (this.records.length === 0) {
			this.listEl.createDiv({ cls: "pickpen-vault-message", text: "暂无同步记录" });
			return;
		}
		for (const record of this.records) {
			const selected = record === this.selectedRecord;
			const item = this.listEl.createDiv({
				cls: `pickpen-history-item${Platform.isMobile ? " pickpen-history-mobile-item" : ""}${
					selected ? " is-selected" : ""
				}`,
			});
			const meta = item.createDiv({ cls: "pickpen-history-item-meta" });
			meta.createDiv({ cls: "pickpen-history-item-time", text: formatHistoryTime(record.createdAt) });
			const source = versionSourceLabel(record.source);
			meta.createDiv({ cls: `pickpen-history-badge ${source.cls}`, text: source.text });
			if (record.message) {
				item.createDiv({ cls: "pickpen-sync-history-message", text: record.message });
			}
			item.addEventListener("click", () => void this.selectRecord(record));
		}
		if (this.hasMore) {
			const more = this.listEl.createDiv({ cls: "pickpen-history-load-more" });
			const button = new ButtonComponent(more)
				.setButtonText("加载更多")
				.onClick((evt) => {
					const btn = evt.currentTarget as HTMLElement;
					btn.setAttribute("disabled", "");
					button.setButtonText("加载中…");
					void this.loadHistories(false).finally(() => {
						btn.removeAttribute("disabled");
						button.setButtonText("加载更多");
					});
				});
		}
	}

	private async selectRecord(record: SyncHistoryRecord): Promise<void> {
		if (this.changesLoading || this.restoring) return;
		this.selectedRecord = record;
		this.changes = [];
		this.changesPageToken = "";
		this.changesHasMore = false;
		this.tree = [];
		this.selectedChange = null;
		this.changesGeneration++;
		this.resetPreview();
		this.renderHistoryList();
		if (Platform.isMobile) {
			this.renderMobileChangesScreen();
		} else {
			if (this.treeEl) this.renderLoading(this.treeEl, "正在加载变更文件…");
			this.updateRestoreAllButton();
		}
		await this.loadChanges(true);
	}

	// ===== 变更树 =====

	private async loadChanges(first: boolean): Promise<void> {
		const record = this.selectedRecord;
		if (!record || this.changesLoading || this.closed) return;
		this.changesLoading = true;
		this.updateRestoreAllButton();
		const generation = this.changesGeneration;
		if (first && this.treeEl) this.renderLoading(this.treeEl, "正在加载变更文件…");
		try {
			const resp = await this.plugin.remote.listSyncChanges(
				record.id,
				CHANGE_PAGE_SIZE,
				first ? "" : this.changesPageToken,
			);
			if (this.closed || generation !== this.changesGeneration || this.selectedRecord !== record) return;
			await this.decodeChangePaths(resp.changes);
			if (this.closed || generation !== this.changesGeneration || this.selectedRecord !== record) return;
			if (first) this.changes = [];
			this.changes.push(...resp.changes);
			this.changesPageToken = resp.nextPageToken;
			this.changesHasMore = resp.hasMore;
			this.rebuildTree(first);
			this.renderTree();
		} catch (err) {
			if (this.closed || !this.treeEl) return;
			this.treeEl.empty();
			if (isUnauthenticated(err)) {
				this.treeEl.createDiv({ cls: "pickpen-vault-message is-error", text: "登录已失效，请重新登录" });
				return;
			}
			const e = err as { rawMessage?: string };
			const error = this.treeEl.createDiv({ cls: "pickpen-history-load-error" });
			error.createDiv({
				cls: "pickpen-vault-message is-error",
				text: `变更加载失败：${e.rawMessage ?? String(err)}`,
			});
			new ButtonComponent(error).setButtonText("重试").onClick(() => void this.loadChanges(first));
		} finally {
			this.changesLoading = false;
			if (generation === this.changesGeneration) this.updateRestoreAllButton();
		}
	}

	private async decodeChangePaths(changes: SyncChange[]): Promise<void> {
		for (const change of changes) {
			try {
				change.path = await decodeStoredPath(change.path, change.encPath, change.pathEncrypted);
			} catch {
				change.path = UNDECODABLE_PATH;
			}
		}
	}

	private rebuildTree(first: boolean): void {
		this.tree = buildChangeTree(this.changes);
		if (!first) return;
		this.collapsedPaths.clear();
		// 首页已超过阈值或还有更多变更时先折叠，避免边加载边渲染成百上千节点
		if (this.changes.length > COLLAPSE_TREE_AFTER || this.changesHasMore) {
			for (const node of this.tree) this.collectDirPaths(node, this.collapsedPaths);
		}
	}

	private collectDirPaths(node: TreeNode<SyncChange>, out: Set<string>): void {
		if (!node.isDir) return;
		out.add(node.path);
		for (const child of node.children) this.collectDirPaths(child, out);
	}

	private renderTree(): void {
		if (!this.treeEl) return;
		this.treeEl.empty();
		if (this.changes.length === 0) {
			this.treeEl.createDiv({ cls: "pickpen-vault-message", text: "本次同步没有文件变更" });
			return;
		}
		for (const node of this.tree) this.renderTreeNode(node, 0);
		if (this.changesHasMore) {
			const more = this.treeEl.createDiv({ cls: "pickpen-history-load-more" });
			const button = new ButtonComponent(more)
				.setButtonText("加载更多变更")
				.onClick((evt) => {
					const btn = evt.currentTarget as HTMLElement;
					btn.setAttribute("disabled", "");
					button.setButtonText("加载中…");
					void this.loadChanges(false).finally(() => {
						btn.removeAttribute("disabled");
						button.setButtonText("加载更多变更");
					});
				});
		}
	}

	private renderTreeNode(node: TreeNode<SyncChange>, depth: number): void {
		if (!this.treeEl) return;
		const collapsed = this.collapsedPaths.has(node.path);
		const selected = !!node.change && node.change === this.selectedChange;
		const row = this.treeEl.createDiv({
			cls: `pickpen-sync-tree-row${node.isDir ? " is-dir" : ""}${selected ? " is-selected" : ""}${
				node.change?.action === SyncChangeAction.DELETE ? " is-deleted" : ""
			}`,
		});
		row.style.paddingLeft = `${6 + depth * 14}px`;
		if (node.isDir) {
			row.createSpan({ cls: "pickpen-sync-tree-twisty", text: collapsed ? "▸" : "▾" });
		} else {
			row.createSpan({ cls: "pickpen-sync-tree-spacer" });
		}
		row.createSpan({ cls: "pickpen-sync-tree-name", text: node.name });
		if (node.change) {
			const label = changeActionLabel(node.change.action);
			row.createSpan({ cls: `pickpen-change-badge ${label.cls}`, text: label.text });
			if (!node.isDir) row.createSpan({ cls: "pickpen-sync-tree-size", text: formatHistorySize(node.change.size) });
		} else if (node.isDir) {
			row.createSpan({ cls: "pickpen-sync-tree-count", text: `${node.children.length}` });
		}
		row.addEventListener("click", () => {
			if (node.isDir) {
				if (collapsed) this.collapsedPaths.delete(node.path);
				else this.collapsedPaths.add(node.path);
				this.renderTree();
				return;
			}
			if (node.change) void this.selectChange(node.change);
		});
		if (node.isDir && !collapsed) {
			for (const child of node.children) this.renderTreeNode(child, depth + 1);
		}
	}

	// ===== 内容预览 =====

	private async selectChange(change: SyncChange): Promise<void> {
		if (this.restoring || this.selectedChange === change) return;
		this.selectionGeneration++;
		const generation = this.selectionGeneration;
		this.disposeMarkdown();
		this.resetPreviewState();
		this.selectedChange = change;
		this.renderTree();
		if (Platform.isMobile) {
			this.renderMobileContentScreen(change);
		} else {
			if (this.previewHeadEl) this.renderPreviewHead(change);
			if (this.actionsEl) this.renderActions(change);
		}
		if (!this.previewBodyEl) return;
		this.previewBodyEl.empty();
		if (!change.contentHash || change.kind === EntryKind.DIR) {
			this.previewBodyEl.createDiv({ cls: "pickpen-vault-message", text: "该变更无内容（目录）" });
			return;
		}
		this.renderLoading(this.previewBodyEl, "正在加载变更内容…");
		let content: Uint8Array;
		try {
			content = await this.loadChangeContent(change);
		} catch (err) {
			if (!this.isCurrentSelection(change, generation) || !this.previewBodyEl) return;
			this.previewBodyEl.empty();
			this.previewBodyEl.createDiv({
				cls: "pickpen-vault-message is-error",
				text: this.previewErrorText(err),
			});
			return;
		}
		if (!this.isCurrentSelection(change, generation) || !this.previewBodyEl) return;
		this.selectedContent = content;
		this.selectedBinary = isBinaryContent(content);
		if (!this.selectedBinary) this.selectedText = new TextDecoder("utf-8").decode(content);
		this.updateActions(false);
		await this.renderSelectedContent();
	}

	private async loadChangeContent(change: SyncChange): Promise<Uint8Array> {
		const remote = this.plugin.remote;
		const hash = change.contentHash;
		if (change.fileId) {
			try {
				const bytes = await remote.getBlob(hash, 0n, "", change.fileId);
				return await openForLocal(bytes, true);
			} catch (err) {
				if (!isBlobNotReferenced(err)) throw err;
			}
		}
		// 变更内容仍是当前内容（或 rename 删除行）时走 active 通道
		const head = await remote.getHead();
		if (!head) throw new Error("无法获取当前仓库状态");
		const bytes = await remote.getBlob(hash, head.revision, head.rootHash);
		return await openForLocal(bytes, true);
	}

	private renderPreviewHead(change: SyncChange): void {
		if (!this.previewHeadEl) return;
		this.previewHeadEl.empty();
		this.previewHeadEl.createSpan({ text: change.path });
		const label = changeActionLabel(change.action);
		this.previewHeadEl.createSpan({ cls: `pickpen-change-badge ${label.cls}`, text: label.text });
		this.previewHeadEl.createSpan({ text: formatHistorySize(change.size) });
		if (this.selectedRecord) {
			this.previewHeadEl.createSpan({ text: formatHistoryTime(this.selectedRecord.createdAt) });
		}
	}

	private renderActions(change: SyncChange): void {
		if (!this.actionsEl) return;
		this.actionsEl.empty();
		const diffSetting = this.actionsEl.createDiv({ cls: "pickpen-history-diff-setting" });
		diffSetting.createSpan({ text: "显示差异" });
		this.diffToggle = new ToggleComponent(diffSetting)
			.setValue(false)
			.setDisabled(true)
			.onChange((value) => {
				this.showDiff = value;
				void this.renderSelectedContent();
			});
		this.copyButton = new ButtonComponent(this.actionsEl)
			.setButtonText("复制")
			.setDisabled(true)
			.onClick(() => void this.copySelectedText());
		this.restoreButton = new ButtonComponent(this.actionsEl)
			.setButtonText("恢复此文件")
			.setDisabled(true)
			.onClick(() => void this.requestRestoreChange(change));
		if (!change.contentHash || change.kind === EntryKind.DIR) this.updateActions(false);
	}

	private resetPreview(): void {
		this.resetPreviewState();
		this.disposeMarkdown();
		if (this.previewHeadEl) {
			this.previewHeadEl.empty();
			this.previewHeadEl.createDiv({ cls: "pickpen-vault-message", text: "选择右侧变更文件查看内容" });
		}
		if (this.actionsEl) this.actionsEl.empty();
		if (this.previewBodyEl) this.previewBodyEl.empty();
	}

	private resetPreviewState(): void {
		this.selectedContent = null;
		this.selectedText = null;
		this.selectedBinary = false;
		this.currentText = "";
		this.currentLoaded = false;
		this.currentBinary = false;
		this.currentMissing = false;
		this.showDiff = false;
		this.diffToggle = null;
		this.copyButton = null;
		this.restoreButton = null;
	}

	private isCurrentSelection(change: SyncChange, generation: number): boolean {
		return !this.closed && this.selectedChange === change && this.selectionGeneration === generation;
	}

	private async renderSelectedContent(): Promise<void> {
		const change = this.selectedChange;
		if (!change || this.selectedContent === null || !this.previewBodyEl) return;
		const generation = ++this.renderGeneration;
		this.disposeMarkdown();
		this.previewBodyEl.empty();
		// 重绘预览头：差异开关切换会重新渲染，「当前文件已删除」等提示不会重复叠加
		if (this.previewHeadEl) this.renderPreviewHead(change);
		if (this.selectedBinary || this.selectedText === null) {
			this.previewBodyEl.createDiv({ cls: "pickpen-vault-message", text: "二进制内容，无法预览" });
			return;
		}
		if (!this.showDiff) {
			const target = createDiv({ cls: ["markdown-preview-sizer", "markdown-preview-section"] });
			const component = new Component();
			component.load();
			try {
				await MarkdownRenderer.render(this.app, this.selectedText, target, change.path, component);
			} catch (err) {
				component.unload();
				if (!this.isCurrentRender(change, generation) || !this.previewBodyEl) return;
				this.previewBodyEl.createDiv({
					cls: "pickpen-vault-message is-error",
					text: `Markdown 渲染失败：${String(err)}`,
				});
				return;
			}
			if (!this.isCurrentRender(change, generation) || this.showDiff || !this.previewBodyEl) {
				component.unload();
				return;
			}
			this.markdownComponent = component;
			this.previewBodyEl.appendChild(target);
			return;
		}

		if (!(await this.loadCurrentTextForDiff(change, generation))) return;
		if (this.currentBinary) {
			this.previewBodyEl.createDiv({ cls: "pickpen-vault-message", text: "当前文件为二进制内容，无法对比" });
			return;
		}
		if (this.currentMissing && this.previewHeadEl) {
			this.previewHeadEl.createSpan({ text: "当前文件已删除，变更内容相对空文件显示为新增" });
		}
		renderDiff(this.previewBodyEl, diffTexts(this.selectedText, this.currentText));
	}

	private async loadCurrentTextForDiff(change: SyncChange, generation: number): Promise<boolean> {
		if (this.currentLoaded) return this.isCurrentRender(change, generation);
		if (!this.previewBodyEl) return false;
		this.renderLoading(this.previewBodyEl, "正在生成差异…");
		const abs = this.app.vault.getAbstractFileByPath(change.path);
		if (!abs) {
			this.currentMissing = true;
			this.currentLoaded = true;
			this.previewBodyEl.empty();
			return this.isCurrentRender(change, generation);
		}
		try {
			const current = new Uint8Array(await this.app.vault.adapter.readBinary(change.path));
			if (!this.isCurrentRender(change, generation) || !this.previewBodyEl) return false;
			this.currentBinary = isBinaryContent(current);
			if (!this.currentBinary) this.currentText = new TextDecoder("utf-8").decode(current);
			this.currentLoaded = true;
			this.previewBodyEl.empty();
			return true;
		} catch (err) {
			if (!this.isCurrentRender(change, generation) || !this.previewBodyEl) return false;
			this.previewBodyEl.empty();
			this.previewBodyEl.createDiv({
				cls: "pickpen-vault-message is-error",
				text: `读取当前文件失败：${String(err)}`,
			});
			return false;
		}
	}

	private isCurrentRender(change: SyncChange, generation: number): boolean {
		return !this.closed && this.selectedChange === change && this.renderGeneration === generation;
	}

	private updateActions(busy: boolean): void {
		const hasContent = this.selectedContent !== null;
		const textReady = hasContent && !this.selectedBinary;
		this.diffToggle?.setDisabled(busy || !textReady);
		this.copyButton?.setDisabled(busy || !textReady);
		this.restoreButton?.setDisabled(busy || !hasContent);
	}

	private async copySelectedText(): Promise<void> {
		if (this.selectedText === null) return;
		try {
			await navigator.clipboard.writeText(this.selectedText);
			new Notice("已复制变更内容");
		} catch (err) {
			debugLog.error("[pickpen] 复制同步变更内容失败", err);
			new Notice("复制失败，请重试");
		}
	}

	// ===== 恢复 =====

	private updateRestoreAllButton(): void {
		const hasRestorable = this.changes.some((change) => this.isRestorableFile(change));
		this.restoreAllButton?.setDisabled(
			this.restoring || this.changesLoading || !this.selectedRecord || !hasRestorable,
		);
	}

	private isRestorableFile(change: SyncChange): boolean {
		return (
			change.kind === EntryKind.FILE &&
			!!change.contentHash &&
			change.path !== UNDECODABLE_PATH &&
			restoreRejectReason(change.path, currentLocalPlatform()) === null
		);
	}

	// requestRestoreChange 第三栏「恢复此文件」：把当前预览内容写回该路径。
	// 删除项按删除前内容重新创建；其余覆盖当前文件。
	private async requestRestoreChange(change: SyncChange): Promise<void> {
		if (this.restoring || this.selectedContent === null || this.selectedChange !== change) return;
		const reject = restoreRejectReason(change.path, currentLocalPlatform());
		if (reject === "external") {
			new Notice("库外文件不参与同步，不能恢复");
			return;
		}
		if (reject === "platform") {
			new Notice("该文件名含当前系统不支持的字符，请在其他设备上恢复");
			return;
		}
		const ok = await confirmRestoreAction(this.app, "恢复此文件", this.singleRestoreDescription(change));
		if (!ok || this.closed || this.selectedContent === null || this.selectedChange !== change) return;
		const content = this.selectedContent;
		this.restoring = true;
		this.updateActions(true);
		this.updateRestoreAllButton();
		try {
			await this.writeRestoredFile(change.path, content);
			await this.refreshOpenViewsForPath(change.path, content);
			this.plugin.session.requestRun({ dirtyPaths: new Set([change.path]) });
			new Notice(`已恢复「${change.path}」${this.syncSuffix()}`);
		} catch (err) {
			debugLog.error("[pickpen] 恢复同步历史文件失败", err);
			new Notice("恢复写盘失败，请重试");
		} finally {
			this.restoring = false;
			this.updateActions(false);
			this.updateRestoreAllButton();
		}
	}

	private singleRestoreDescription(change: SyncChange): string {
		if (change.action === SyncChangeAction.DELETE) {
			return `将把本次同步删除前的内容写回「${change.path}」（如文件不存在会重新创建）。`;
		}
		if (change.action === SyncChangeAction.ADD) {
			return `将把本次同步后的内容写入「${change.path}」（如已存在则覆盖）。`;
		}
		return `将用本次同步后的内容覆盖「${change.path}」。`;
	}

	// requestRestoreAll 第二栏「恢复所有文件」：先补齐分页变更，再逐个写回。
	private async requestRestoreAll(): Promise<void> {
		const record = this.selectedRecord;
		if (!record || this.restoring || this.changesLoading) return;
		this.restoring = true;
		this.updateRestoreAllButton();
		if (this.actionsEl) this.updateActions(true);
		const loadingNotice = new Notice("正在加载全部变更…", 0);
		let loadingHidden = false;
		const hideLoading = (): void => {
			if (loadingHidden) return;
			loadingHidden = true;
			loadingNotice.hide();
		};
		try {
			const all = await this.loadAllChangesForRestore(record);
			hideLoading();
			if (this.closed || this.selectedRecord !== record) return;
			const restorable = all.filter((change) => this.isRestorableFile(change));
			const unreadable = all.filter(
				(change) => change.kind === EntryKind.FILE && !!change.contentHash && !this.isRestorableFile(change),
			).length;
			if (restorable.length === 0) {
				new Notice("本次同步没有可恢复的文件");
				return;
			}
			const deleted = restorable.filter((change) => change.action === SyncChangeAction.DELETE).length;
			const parts = [`将恢复本次同步的 ${restorable.length} 个文件到本地并覆盖当前内容`];
			if (deleted > 0) parts.push(`其中 ${deleted} 个已删除文件会被重新创建`);
			if (unreadable > 0) parts.push(`另有 ${unreadable} 个文件因路径不兼容跳过`);
			if (restorable.length > 200) parts.push("文件较多，可能需要几分钟");
			const ok = await confirmRestoreAction(this.app, "恢复所有文件", `${parts.join("；")}。`);
			if (!ok || this.closed) return;
			await this.restoreAllChanges(restorable);
		} catch (err) {
			if (this.closed) return;
			if (isUnauthenticated(err)) {
				new Notice("登录已失效，请重新登录");
				return;
			}
			new Notice(`恢复失败：${this.restoreErrorText(err)}`);
		} finally {
			hideLoading();
			this.restoring = false;
			this.updateRestoreAllButton();
			if (this.actionsEl) this.updateActions(false);
		}
	}

	private async loadAllChangesForRestore(record: SyncHistoryRecord): Promise<SyncChange[]> {
		const all = [...this.changes];
		let token = this.changesPageToken;
		let hasMore = this.changesHasMore;
		while (hasMore && token) {
			const resp = await this.plugin.remote.listSyncChanges(record.id, CHANGE_PAGE_SIZE, token);
			await this.decodeChangePaths(resp.changes);
			all.push(...resp.changes);
			token = resp.nextPageToken;
			hasMore = resp.hasMore;
		}
		return all;
	}

	private async restoreAllChanges(changes: SyncChange[]): Promise<void> {
		const openPaths = this.openMarkdownPaths();
		const progress = new Notice(`正在恢复 0/${changes.length}…`, 0);
		const restored = new Set<string>();
		let failed = 0;
		try {
			for (let i = 0; i < changes.length; i++) {
				if (this.closed) break;
				const change = changes[i];
				try {
					const content = await this.loadChangeContent(change);
					await this.writeRestoredFile(change.path, content);
					if (openPaths.has(normalize(change.path))) {
						await this.refreshOpenViewsForPath(change.path, content);
					}
					restored.add(change.path);
				} catch (err) {
					debugLog.error("[pickpen] 恢复同步历史文件失败", change.path, err);
					failed++;
				}
				progress.setMessage(`正在恢复 ${i + 1}/${changes.length}…`);
			}
		} finally {
			progress.hide();
		}
		if (restored.size > 0) {
			this.plugin.session.requestRun({ dirtyPaths: restored });
		}
		const parts = [`已恢复 ${restored.size} 个文件`];
		if (failed > 0) parts.push(`${failed} 个失败`);
		new Notice(parts.join("，") + this.syncSuffix());
	}

	private async writeRestoredFile(path: string, content: Uint8Array): Promise<void> {
		if (this.app.vault.getAbstractFileByPath(path)) {
			await writeLocalFile(this.app, path, content);
		} else {
			await ensureParentDirs(this.app, path);
			await this.app.vault.createBinary(path, toArrayBuffer(content));
		}
	}

	private async refreshOpenViewsForPath(path: string, content: Uint8Array): Promise<void> {
		const states = await captureOpenViews(this.app, path);
		await refreshOpenViews(this.app, states, content, true);
	}

	private openMarkdownPaths(): Set<string> {
		const paths = new Set<string>();
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			if (leaf.view instanceof MarkdownView && leaf.view.file) {
				paths.add(normalize(leaf.view.file.path));
			}
		}
		return paths;
	}

	private syncSuffix(): string {
		return this.plugin.settings.autoSync ? "，正在同步…" : "；自动同步已关闭，将在下次手动同步时上传";
	}

	private restoreErrorText(err: unknown): string {
		if (isBlobNotReferenced(err)) return "该内容已超过保留期或不可读取";
		const e = err as { rawMessage?: string };
		return e.rawMessage ?? String(err);
	}

	private disposeMarkdown(): void {
		if (!this.markdownComponent) return;
		this.markdownComponent.unload();
		this.markdownComponent = null;
	}

	private previewErrorText(err: unknown): string {
		if (isBlobNotReferenced(err)) return "该变更内容已超过保留期或不可读取";
		const e = err as { rawMessage?: string };
		return e.rawMessage ?? String(err);
	}

	private renderLoading(container: HTMLElement, text: string): void {
		container.empty();
		const loading = container.createDiv({ cls: "pickpen-history-loading" });
		loading.createDiv({ cls: "pickpen-history-spinner", attr: { "aria-hidden": "true" } });
		loading.createSpan({ text });
	}
}

/** confirmRestoreAction 恢复确认弹窗；确认返回 true，取消/Esc 返回 false */
function confirmRestoreAction(app: App, title: string, message: string): Promise<boolean> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (ok: boolean): void => {
			if (settled) return;
			settled = true;
			resolve(ok);
		};
		const modal = new Modal(app);
		modal.onOpen = () => {
			modal.titleEl.setText(title);
			modal.contentEl.createEl("p", { text: message, cls: "pickpen-vault-message" });
			const actions = modal.contentEl.createDiv({ cls: "modal-button-container" });
			new ButtonComponent(actions).setButtonText("取消").onClick(() => {
				finish(false);
				modal.close();
			});
			new ButtonComponent(actions)
				.setButtonText("恢复")
				.setDestructive()
				.setCta()
				.onClick(() => {
					finish(true);
					modal.close();
				});
		};
		modal.onClose = () => {
			modal.contentEl.empty();
			finish(false);
		};
		modal.open();
	});
}
