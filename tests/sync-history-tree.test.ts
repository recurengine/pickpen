import { describe, expect, it } from "vitest";

import { EntryKind, SyncChangeAction } from "../src/gen/proto/sync/sync.ext_pb";
import { buildChangeTree, changeActionLabel } from "../src/sync-history-tree";

function change(path: string, action: SyncChangeAction, kind: EntryKind = EntryKind.FILE) {
	return { path, action, kind };
}

describe("buildChangeTree", () => {
	it("按路径建树，目录优先且 zh-CN 排序", () => {
		const tree = buildChangeTree([
			change("docs/b.md", SyncChangeAction.MODIFY),
			change("docs/a.md", SyncChangeAction.ADD),
			change("img/c.png", SyncChangeAction.DELETE),
			change("empty", SyncChangeAction.ADD, EntryKind.DIR),
		]);

		expect(tree.map((node) => node.name)).toEqual(["docs", "empty", "img"]);
		const docs = tree[0];
		expect(docs.isDir).toBe(true);
		expect(docs.children.map((node) => node.name)).toEqual(["a.md", "b.md"]);
		expect(docs.children[0].change?.action).toBe(SyncChangeAction.ADD);
		expect(tree[1].isDir).toBe(true);
		expect(tree[1].change?.kind).toBe(EntryKind.DIR);
	});

	it("目录自身变更与子节点共存", () => {
		const tree = buildChangeTree([
			change("foo", SyncChangeAction.DELETE, EntryKind.DIR),
			change("foo/bar.md", SyncChangeAction.DELETE),
		]);
		expect(tree).toHaveLength(1);
		expect(tree[0].isDir).toBe(true);
		expect(tree[0].change?.action).toBe(SyncChangeAction.DELETE);
		expect(tree[0].children.map((node) => node.name)).toEqual(["bar.md"]);
	});

	it("忽略空路径", () => {
		expect(buildChangeTree([change("", SyncChangeAction.ADD)])).toEqual([]);
	});
});

describe("changeActionLabel", () => {
	it("映射动作文案与样式", () => {
		expect(changeActionLabel(SyncChangeAction.ADD)).toEqual({ text: "新增", cls: "is-add" });
		expect(changeActionLabel(SyncChangeAction.MODIFY)).toEqual({ text: "修改", cls: "is-modify" });
		expect(changeActionLabel(SyncChangeAction.DELETE)).toEqual({ text: "删除", cls: "is-delete" });
	});
});
