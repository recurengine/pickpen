// 统一入口的状态渲染：圆点（已同步/同步中/待同步/阻塞/容量已满/未完成配置）与菜单文案。

import type { SetupStage } from "./setup-guide";

export const RIBBON_SYNC_ICON = "refresh-cw";
export const RIBBON_SYNC_TITLE = "Pickpen Sync";

/** 统一入口（Ribbon 图标 / 状态栏项 / 移动端菜单项）的圆点状态 */
export type EntryDotState = "synced" | "syncing" | "pending" | "blocked" | "storage" | "loggedout";

/** 圆点优先级：容量已满 > 未完成配置 > 阻塞 > 同步中 > 待同步 > 已全部同步 */
export function entryDotState(input: {
	storageLimitExceeded: boolean;
	configured: boolean;
	blockedCount: number;
	running: boolean;
	pendingCount: number;
}): EntryDotState {
	if (input.storageLimitExceeded) return "storage";
	if (!input.configured) return "loggedout";
	if (input.blockedCount > 0) return "blocked";
	if (input.running) return "syncing";
	if (input.pendingCount > 0) return "pending";
	return "synced";
}

/**
 * 幂等渲染入口图标。宿主的 setIcon 只移除容器首个子节点再追加新图标，
 * 圆点排在后面时会挡住旧图标的清理，切换图标时出现两个图标并存；
 * 这里先清掉全部旧图标，再把新图标插到圆点之前。
 */
export function updateEntryIcon(
	container: HTMLElement,
	icon: string,
	createIcon: (icon: string) => Element | null,
): void {
	const children = Array.from(container.children);
	const dot = children.find((child) => child.classList.contains("pickpen-entry-dot")) ?? null;
	const icons = children.filter((child) => child !== dot);
	if (icons.length === 1 && icons[0].classList.contains(icon)) return;
	for (const child of icons) child.remove();
	const next = createIcon(icon);
	if (next) container.insertBefore(next, dot);
}

/** 幂等渲染入口圆点：容器记录 data-pickpen-dot 供 CSS 着色（按状态给圆点上色）。 */
export function updateEntryDot(container: HTMLElement, state: EntryDotState): void {
	container.dataset.pickpenDot = state;
	if (container.querySelector(".pickpen-entry-dot")) return;
	const dot = container.createSpan({ cls: "pickpen-entry-dot" });
	dot.setAttribute("aria-hidden", "true");
}

/** 移动端把 Ribbon 动态复制为 menu-item，只能用受控标题定位对应菜单项。 */
export function isSyncRibbonMenuItem(item: Element): boolean {
	return item.querySelector(".menu-item-title")?.textContent?.trim() === RIBBON_SYNC_TITLE;
}

export interface RibbonLabelInput {
	stage: SetupStage | null; // 配置阶段：login/bind 为未完成，null 为已配置
	storageLimitExceeded: boolean;
	pausedReason: string;
	lastError: string;
	blockedCount: number;
	/** 本地已观察到、尚未确认进入远端的路径数（blocked 不计入） */
	pendingCount: number;
	/** 待处理的冲突副本数（存量）：有它时不显示「已全部同步」——那会把待处理的事盖掉 */
	conflictCount: number;
	lastSyncAt: number;
	allSynced: boolean;
	/** 自动同步开关（关闭时提示点击同步，且完成态不再显示「已全部同步」） */
	autoSyncEnabled: boolean;
}

// ribbonLabel 入口菜单顶部状态文案（纯函数）。
// 未配置时同步并未在运行，绝不能显示「已全部同步」；未配置提示优先于暂停/错误，
// 与设置页状态卡片判定一致；存储已满排最前，因为点击 Ribbon 就是先处理容量。
// 「最后同步」是补充信息，最后追加且不参与「有无状态文案」的判定——否则它会顶掉
// 完成态的「已全部同步」，让菜单只剩一个时间戳。
export function ribbonLabel(input: RibbonLabelInput): string {
	const parts: string[] = [];
	if (input.storageLimitExceeded) {
		parts.push("云端存储已满，点击处理");
	} else if (input.stage === "login") {
		parts.push("未登录，点击开始设置");
	} else if (input.stage === "bind") {
		parts.push("未绑定仓库，点击完成设置");
	} else if (input.pausedReason || input.lastError) {
		parts.push(input.pausedReason || "有错误");
	}
	if (input.conflictCount > 0) parts.push(`${input.conflictCount} 个冲突副本待处理`);
	if (input.blockedCount > 0) parts.push(`${input.blockedCount} 个文件未同步`);
	if (input.pendingCount > 0) parts.push(`${input.pendingCount} 项本地改动待同步`);
	if (input.stage === null && !input.autoSyncEnabled) parts.push("自动同步已关闭，点击同步");
	if (input.stage === null && input.autoSyncEnabled && input.allSynced && parts.length === 0) parts.push("已全部同步");
	if (input.lastSyncAt) {
		parts.push(`最后同步 ${new Date(input.lastSyncAt).toLocaleTimeString("zh-CN", { hour12: false })}`);
	}
	return parts.join(" ｜ ");
}
