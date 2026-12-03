// 同步历史变更树：把一次同步的变更路径构造成目录树，供同步历史弹窗第二栏展示。
// 纯函数、不依赖 DOM/网络，便于单测。

import { EntryKind, SyncChangeAction } from "./gen/proto/sync/sync.ext_pb";

/** ChangeTreeInput 建树所需的最小字段（展示路径应已解密） */
export interface ChangeTreeInput {
	path: string;
	action: SyncChangeAction;
	kind: EntryKind;
}

export interface TreeNode<T extends ChangeTreeInput = ChangeTreeInput> {
	name: string;
	path: string;
	isDir: boolean;
	/** 该路径本身对应的变更（目录也可以有变更，如新建/删除空目录） */
	change?: T;
	children: TreeNode<T>[];
}

/** buildChangeTree 按 / 分段建树；目录在前、再按 zh-CN 排序；同路径的文件变更与子节点可共存 */
export function buildChangeTree<T extends ChangeTreeInput>(changes: T[]): TreeNode<T>[] {
	const roots: TreeNode<T>[] = [];
	const byPath = new Map<string, TreeNode<T>>();

	for (const change of changes) {
		const segments = change.path.split("/").filter((s) => s !== "");
		if (segments.length === 0) continue;
		let level = roots;
		let prefix = "";
		for (let i = 0; i < segments.length; i++) {
			const name = segments[i];
			prefix = prefix === "" ? name : `${prefix}/${name}`;
			const isLeaf = i === segments.length - 1;
			let node = byPath.get(prefix);
			if (!node) {
				node = { name, path: prefix, isDir: !isLeaf, children: [] };
				byPath.set(prefix, node);
				level.push(node);
			}
			if (!isLeaf) node.isDir = true;
			if (isLeaf) {
				node.change = change;
				if (change.kind === EntryKind.DIR) node.isDir = true;
			}
			level = node.children;
		}
	}
	sortLevel(roots);
	return roots;
}

/** sortChangeTree 递归排序（目录优先，再按 zh-CN） */
export function sortChangeTree<T extends ChangeTreeInput>(nodes: TreeNode<T>[]): void {
	sortLevel(nodes);
}

function sortLevel<T extends ChangeTreeInput>(nodes: TreeNode<T>[]): void {
	nodes.sort((a, b) => {
		if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
		return a.name.localeCompare(b.name, "zh-CN");
	});
	for (const node of nodes) sortLevel(node.children);
}

/** changeActionLabel 变更动作徽标 */
export function changeActionLabel(action: SyncChangeAction): { text: string; cls: string } {
	switch (action) {
		case SyncChangeAction.ADD:
			return { text: "新增", cls: "is-add" };
		case SyncChangeAction.MODIFY:
			return { text: "修改", cls: "is-modify" };
		case SyncChangeAction.DELETE:
			return { text: "删除", cls: "is-delete" };
		default:
			return { text: "变更", cls: "is-modify" };
	}
}
