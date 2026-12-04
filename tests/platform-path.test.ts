// 平台可落地性：协议路径合法 ≠ 当前系统能创建同名文件。
// Windows: `字课05"腠理".md` 写盘抛 ENOENT；Android: `? : * " < > |`、控制字符、
// 单段超过 255 字节会抛 FILE_NOTCREATED（真机实测）。尾点/空格、保留名在 Android 可写。
import { describe, expect, it } from "vitest";
import { detectCaseConflicts, isLocalPathLandable } from "../src/sync/path";

const WINDOWS_INVALID = [
	'ima/字课/字课05"腠理".md',
	"a<b.md",
	"a>b.md",
	"a:b.md",
	"a|b.md",
	"a?b.md",
	"a*b.md",
	"a\u0001b.md",
	"a\u001fb.md",
	"a\\b.md",
	"dir./x.md",
	"dir /x.md",
	"a.md.",
	"a.md ",
	"CON",
	"con.md",
	"nul",
	"PRN.txt",
	"AUX",
	"COM1",
	"com9.md",
	"LPT1.tar.gz",
	"dir/COM1/x.md",
	"CONIN$",
	"CONOUT$",
	`${"a".repeat(256)}.md`,
	`${"😀".repeat(127)}.md`, // UTF-16 长度 254 + ".md" = 257 > 255
];

const ANDROID_INVALID = [
	"a<b.md",
	"a>b.md",
	"a:b.md",
	"a|b.md",
	"a?b.md",
	"a*b.md",
	'a"b.md',
	"a\\b.md",
	"a\u0001b.md",
	"a\u001fb.md",
	"a\u007fb.md",
	`${"中".repeat(85)}.md`, // 255 + 3 = 258 字节
	`${"😀".repeat(64)}.md`, // 256 + 3 = 259 字节
	"",
	"a//b",
];

const ANDROID_VALID = [
	"字课05“腠理”.md",
	"a b.md",
	"a.b.c",
	"dir/正常名称.md",
	"CON",
	"con.md",
	"NUL",
	"COM1",
	"a.md.",
	"a.md ",
	`${"中".repeat(84)}.md`, // 252 + 3 = 255 字节
	`${"😀".repeat(63)}.md`, // 252 + 3 = 255 字节
	"AI短篇小说创作/[v1.0]AI短篇小说创作全流程 ｜ 『小说创作』 · 自动化工作流体.md",
];

describe("isLocalPathLandable", () => {
	it("Windows：非法字符、保留名、段尾点/空格、超长段均不可落地", () => {
		for (const path of WINDOWS_INVALID) {
			expect(
				isLocalPathLandable(path, "windows"),
				`isLocalPathLandable(${JSON.stringify(path)}, windows)`,
			).toBe(false);
		}
	});

	it("Windows：合法名称可落地（全角引号、普通空格、多级目录）", () => {
		for (const path of [
			"字课05“腠理”.md",
			"a b.md",
			"a.b.c",
			"dir/正常名称.md",
			"CONSOLE.md",
			"COM10.md",
			"LPT0.md",
			`${"a".repeat(251)}.md`,
			`${"😀".repeat(126)}.md`, // UTF-16 长度 252 + ".md" = 255
		]) {
			expect(
				isLocalPathLandable(path, "windows"),
				`isLocalPathLandable(${JSON.stringify(path)}, windows)`,
			).toBe(true);
		}
	});

	it("Android：实测禁用字符/控制字符/超长段不可落地", () => {
		for (const path of ANDROID_INVALID) {
			expect(
				isLocalPathLandable(path, "android"),
				`isLocalPathLandable(${JSON.stringify(path)}, android)`,
			).toBe(false);
		}
	});

	it("Android：尾点/空格、保留名、全角符号、255 字节段可落地", () => {
		for (const path of ANDROID_VALID) {
			expect(
				isLocalPathLandable(path, "android"),
				`isLocalPathLandable(${JSON.stringify(path)}, android)`,
			).toBe(true);
		}
	});

	it("POSIX：不做额外限制", () => {
		for (const path of [...WINDOWS_INVALID, ...ANDROID_INVALID].filter((p) => p !== "")) {
			expect(
				isLocalPathLandable(path, "posix"),
				`isLocalPathLandable(${JSON.stringify(path)}, posix)`,
			).toBe(true);
		}
	});

	it("防御：空路径/空段在 Windows 上不可落地", () => {
		expect(isLocalPathLandable("", "windows")).toBe(false);
		expect(isLocalPathLandable("a//b", "windows")).toBe(false);
	});
});

describe("detectCaseConflicts 补充", () => {
	it("同一路径重复出现不算冲突", () => {
		expect(detectCaseConflicts(["ima/x.md", "ima/x.md", "IMA/x.md"], true).sort()).toEqual([
			"IMA/x.md",
			"ima/x.md",
		]);
	});

	it("NFC/NFD 大小写变体同样命中", () => {
		const conflicts = detectCaseConflicts(["Café.md", "café.md"], true);
		expect(conflicts.length).toBe(2);
	});

	it("NFC/NFD 同一路径同大小写不算冲突", () => {
		expect(detectCaseConflicts(["Café.md", "Café.md"], true)).toEqual([]);
	});

	it("大小写敏感平台不报告", () => {
		expect(detectCaseConflicts(["ima", "IMA"], false)).toEqual([]);
	});
});
