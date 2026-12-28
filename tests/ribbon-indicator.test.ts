import { describe, expect, it } from "vitest";

import {
	entryDotState,
	isSyncRibbonMenuItem,
	ribbonLabel,
	updateEntryDot,
	updateEntryIcon,
	type RibbonLabelInput,
} from "../src/ribbon-indicator";

const labelInput = (patch: Partial<RibbonLabelInput> = {}): RibbonLabelInput => ({
	stage: null,
	storageLimitExceeded: false,
	pausedReason: "",
	lastError: "",
	blockedCount: 0,
	conflictCount: 0,
	pendingCount: 0,
	lastSyncAt: 0,
	allSynced: true,
	autoSyncEnabled: true,
	...patch,
});

describe("ribbonLabel 冲突副本提示", () => {
	it("有冲突副本时报数，且不再显示「已全部同步」以免盖掉待处理项", () => {
		expect(ribbonLabel(labelInput({ conflictCount: 2 }))).toBe("2 个冲突副本待处理");
	});
	it("与未同步文件并存时两个都报，顺序为先副本后未同步", () => {
		expect(ribbonLabel(labelInput({ conflictCount: 1, blockedCount: 2 }))).toBe(
			"1 个冲突副本待处理 ｜ 2 个文件未同步",
		);
	});
	it("无冲突副本时维持原样（完成态仍显示已全部同步）", () => {
		expect(ribbonLabel(labelInput({}))).toBe("已全部同步");
	});
});

describe("ribbonLabel 本地待同步提示", () => {
	it("有本地改动尚未到远端时报数，且不再显示「已全部同步」", () => {
		expect(ribbonLabel(labelInput({ pendingCount: 3 }))).toBe("3 项本地改动待同步");
	});
	it("与未同步文件并存时两个都报，顺序为先未同步后待同步", () => {
		expect(ribbonLabel(labelInput({ blockedCount: 1, pendingCount: 2 }))).toBe(
			"1 个文件未同步 ｜ 2 项本地改动待同步",
		);
	});
});

describe("ribbonLabel 自动同步关闭", () => {
	it("完成态不再显示「已全部同步」，改为提示点击同步", () => {
		expect(ribbonLabel(labelInput({ autoSyncEnabled: false }))).toBe(
			"自动同步已关闭，点击同步",
		);
	});
	it("有本地改动时同时报待同步", () => {
		expect(ribbonLabel(labelInput({ autoSyncEnabled: false, pendingCount: 2 }))).toBe(
			"2 项本地改动待同步 ｜ 自动同步已关闭，点击同步",
		);
	});
});

class FakeBadge {
	removed = false;
	attributes = new Map<string, string>();
	setAttribute(name: string, value: string): void {
		this.attributes.set(name, value);
	}
	remove(): void {
		this.removed = true;
	}
}

describe("Ribbon 菜单项匹配", () => {
	it("只匹配 Obsidian 动态生成的 Pickpen Sync 菜单项", () => {
		const item = (title: string) => ({
			querySelector: () => ({ textContent: title }),
		}) as unknown as Element;
		expect(isSyncRibbonMenuItem(item(" Pickpen Sync "))).toBe(true);
		expect(isSyncRibbonMenuItem(item("Pickpen Sync设置"))).toBe(false);
	});
});

describe("Ribbon 文案", () => {
	it("未登录时提示开始设置，绝不显示「已全部同步」", () => {
		const label = ribbonLabel(labelInput({ stage: "login", allSynced: true }));
		expect(label).toBe("未登录，点击开始设置");
		expect(label).not.toContain("已全部同步");
	});

	it("已登录未绑定时提示完成设置", () => {
		expect(ribbonLabel(labelInput({ stage: "bind" }))).toContain("未绑定仓库，点击完成设置");
	});

	it("已配置且无异常时显示已全部同步", () => {
		expect(ribbonLabel(labelInput())).toBe("已全部同步");
	});

	it("保留最后同步时间与未同步数量", () => {
		const label = ribbonLabel(labelInput({ lastSyncAt: Date.parse("2026-09-11T08:30:00"), blockedCount: 2 }));
		expect(label).toContain("最后同步");
		expect(label).toContain("2 个文件未同步");
	});

	it("已全部同步时同时显示最后同步时间（时间不顶掉完成态）", () => {
		const label = ribbonLabel(labelInput({ lastSyncAt: Date.parse("2026-09-11T08:30:00") }));
		expect(label).toContain("已全部同步");
		expect(label).toContain("最后同步");
	});

	it("暂停原因优先于完成态", () => {
		const label = ribbonLabel(labelInput({ pausedReason: "令牌失效，请重新登录" }));
		expect(label).toContain("令牌失效，请重新登录");
		expect(label).not.toContain("已全部同步");
	});

	it("存储已满优先提示处理，与点击行为一致", () => {
		const label = ribbonLabel(labelInput({ stage: "login", storageLimitExceeded: true }));
		expect(label).toContain("云端存储已满，点击处理");
		expect(label).not.toContain("未登录");
	});

	it("无任何状态时返回空串", () => {
		expect(ribbonLabel(labelInput({ allSynced: false }))).toBe("");
	});
});

const dotInput = (patch: Partial<Parameters<typeof entryDotState>[0]> = {}) => ({
	storageLimitExceeded: false,
	configured: true,
	blockedCount: 0,
	running: false,
	pendingCount: 0,
	...patch,
});

describe("统一入口圆点状态", () => {
	it("优先级：容量已满 > 未完成配置 > 阻塞 > 同步中 > 待同步 > 已全部同步", () => {
		expect(entryDotState(dotInput({ storageLimitExceeded: true, blockedCount: 1, running: true, pendingCount: 2 }))).toBe("storage");
		expect(entryDotState(dotInput({ configured: false, blockedCount: 1, running: true, pendingCount: 2 }))).toBe("loggedout");
		expect(entryDotState(dotInput({ blockedCount: 1, running: true, pendingCount: 2 }))).toBe("blocked");
		expect(entryDotState(dotInput({ running: true, pendingCount: 2 }))).toBe("syncing");
		expect(entryDotState(dotInput({ pendingCount: 2 }))).toBe("pending");
		expect(entryDotState(dotInput())).toBe("synced");
	});
});

class FakeEntry {
	dataset: Record<string, string> = {};
	dots: FakeBadge[] = [];
	querySelector(): FakeBadge | null {
		return this.dots.find((dot) => !dot.removed) ?? null;
	}
	createSpan(): FakeBadge {
		const dot = new FakeBadge();
		this.dots.push(dot);
		return dot;
	}
}

describe("入口圆点渲染", () => {
	it("重复刷新同一状态只创建一个圆点，并记录 data-pickpen-dot", () => {
		const entry = new FakeEntry();
		updateEntryDot(entry as unknown as HTMLElement, "pending");
		updateEntryDot(entry as unknown as HTMLElement, "pending");
		expect(entry.dots).toHaveLength(1);
		expect(entry.dots[0].attributes.get("aria-hidden")).toBe("true");
		expect(entry.dataset.pickpenDot).toBe("pending");
	});

	it("状态变化复用同一圆点节点并更新容器标记", () => {
		const entry = new FakeEntry();
		updateEntryDot(entry as unknown as HTMLElement, "syncing");
		updateEntryDot(entry as unknown as HTMLElement, "storage");
		expect(entry.dots).toHaveLength(1);
		expect(entry.dataset.pickpenDot).toBe("storage");
	});
});

class FakeNode {
	dataset: Record<string, string> = {};
	attributes = new Map<string, string>();
	classes: Set<string>;
	children: FakeNode[] = [];
	parent: FakeNode | null = null;
	constructor(...classes: string[]) {
		this.classes = new Set(classes);
	}
	get classList(): { contains: (name: string) => boolean } {
		return { contains: (name: string) => this.classes.has(name) };
	}
	setAttribute(name: string, value: string): void {
		this.attributes.set(name, value);
	}
	remove(): void {
		if (!this.parent) return;
		this.parent.children = this.parent.children.filter((child) => child !== this);
		this.parent = null;
	}
	insertBefore(node: FakeNode, ref: FakeNode | null): void {
		node.remove();
		const index = ref ? this.children.indexOf(ref) : -1;
		if (index < 0) this.children.push(node);
		else this.children.splice(index, 0, node);
		node.parent = this;
	}
	appendChild(node: FakeNode): void {
		this.insertBefore(node, null);
	}
	querySelector(selector: string): FakeNode | null {
		const cls = selector.startsWith(".") ? selector.slice(1) : selector;
		return this.children.find((child) => child.classes.has(cls)) ?? null;
	}
	createSpan(opts?: { cls?: string }): FakeNode {
		const span = new FakeNode(...(opts?.cls ? opts.cls.split(" ") : []));
		this.appendChild(span);
		return span;
	}
}

describe("入口图标渲染", () => {
	const renderIcon = (id: string) => new FakeNode("svg-icon", id) as unknown as Element;
	const classListOf = (node: FakeNode) => [...node.classes];

	it("同步中切换图标时清掉旧图标，圆点保持在图标之后", () => {
		const entry = new FakeNode();
		entry.appendChild(new FakeNode("svg-icon", "pickpen-logo"));
		updateEntryDot(entry as unknown as HTMLElement, "synced");
		updateEntryIcon(entry as unknown as HTMLElement, "refresh-cw", renderIcon);
		expect(entry.children.map(classListOf)).toEqual([
			["svg-icon", "refresh-cw"],
			["pickpen-entry-dot"],
		]);
		updateEntryIcon(entry as unknown as HTMLElement, "pickpen-logo", renderIcon);
		expect(entry.children.map(classListOf)).toEqual([
			["svg-icon", "pickpen-logo"],
			["pickpen-entry-dot"],
		]);
	});

	it("图标未变化时不重建节点", () => {
		const entry = new FakeNode();
		const existing = new FakeNode("svg-icon", "pickpen-logo");
		entry.appendChild(existing);
		updateEntryIcon(entry as unknown as HTMLElement, "pickpen-logo", renderIcon);
		expect(entry.children).toHaveLength(1);
		expect(entry.children[0]).toBe(existing);
	});

	it("圆点排在首个子节点时也能正确切换（旧图标不残留）", () => {
		const entry = new FakeNode();
		entry.appendChild(new FakeNode("pickpen-entry-dot"));
		entry.appendChild(new FakeNode("svg-icon", "pickpen-logo"));
		updateEntryIcon(entry as unknown as HTMLElement, "refresh-cw", renderIcon);
		const icons = entry.children.filter((child) => !child.classes.has("pickpen-entry-dot"));
		expect(icons).toHaveLength(1);
		expect(icons[0].classes.has("refresh-cw")).toBe(true);
		expect(entry.children[entry.children.length - 1].classes.has("pickpen-entry-dot")).toBe(true);
	});
});
