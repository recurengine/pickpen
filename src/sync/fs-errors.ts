// 文件系统错误分类：桌面端 Node errno 与移动端 Capacitor 文案统一在这里判定。
// 只做错误语义收敛，不依赖 Obsidian API，供 applier/session 等模块共用。

/** 读取错误链上的字符串 errno（Node 的 code、Capacitor 的 code/NOT_FOUND 等）。 */
export function fsErrnoOf(err: unknown): string {
	let current: unknown = err;
	for (let depth = 0; depth < 3 && current !== null && typeof current === "object"; depth++) {
		const e = current as { code?: unknown; name?: unknown; cause?: unknown };
		if (typeof e.code === "string" && e.code !== "") return e.code;
		if (e.name === "NotFoundError") return "ENOENT";
		current = e.cause;
	}
	return "";
}

/** 读盘/删除时「路径已不存在」：按本地已删/消失处理，不应当成异常。 */
export function isMissingPathError(err: unknown): boolean {
	const errno = fsErrnoOf(err);
	if (errno === "ENOENT") return true;
	// Capacitor（移动端）的文件系统错误用字符串码区分
	if (errno !== "" && /not[_ ]?found/i.test(errno)) return true;
	const message =
		err instanceof Error
			? err.message
			: typeof (err as { message?: unknown } | null)?.message === "string"
				? ((err as { message: string }).message)
				: "";
	// 桌面端是 ENOENT / No such file；移动端 Capacitor 的文案是 File does not exist
	return /not found|enoent|no such file|does not exist/i.test(message);
}

const BUSY_ERRNOS = new Set(["EPERM", "EACCES", "EBUSY", "ETXTBSY"]);

/** Capacitor/移动端写盘失败常只有纯错误码文案（如 FILE_NOTCREATED），没有 err.code */
const WRITE_ERRNO_MESSAGES = new Set([
	"FILE_NOTCREATED",
	"ENAMETOOLONG",
	"EISDIR",
	"ENOTDIR",
	"EINVAL",
	"EROFS",
	"ENOSPC",
]);

/**
 * 写盘失败的错误码：优先取 err.code/errno；Capacitor 的 FILE_NOTCREATED 等只有 message，
 * 只在 message 恰好是已知纯错误码时返回，避免把普通错误文案误当 errno。
 * 仅用于诊断（上报 fs_errno / 本地日志），不参与 missing/busy 判定。
 */
export function writeErrnoOf(err: unknown): string {
	const errno = fsErrnoOf(err);
	if (errno !== "") return errno;
	const message =
		err instanceof Error
			? err.message
			: typeof (err as { message?: unknown } | null)?.message === "string"
				? (err as { message: string }).message
				: "";
	const trimmed = message.trim();
	return WRITE_ERRNO_MESSAGES.has(trimmed) ? trimmed : "";
}

/** 文件当前不可写/被占用（权限、只读属性、杀软或云同步锁）：可重试、可单文件隔离。 */
export function isBusyPathError(err: unknown): boolean {
	return BUSY_ERRNOS.has(fsErrnoOf(err));
}

/** 给读盘异常补上相对路径，便于上报归因；保留 name/code/cause，避免上层 errno 分类失效。 */
export function withPathContext(err: unknown, path: string): Error {
	const original = err instanceof Error ? err : new Error(String(err));
	const wrapped = new Error(`读取 ${path} 失败：${original.message || original.name}`);
	wrapped.name = original.name || "Error";
	const target = wrapped as Error & { code?: unknown; cause?: unknown };
	const code = (original as { code?: unknown }).code;
	if (code !== undefined) target.code = code;
	target.cause = original;
	return wrapped;
}

/**
 * 本地写入被系统拒绝（如 Windows EPERM）：文件已隔离、整轮不再因它失败。
 * message 只含 errno，不采集用户路径；路径明细只进本地调试日志。
 */
export class LocalWriteBlockedError extends Error {
	readonly errno: string;

	constructor(errno: string) {
		super(`本地文件写入被系统拒绝（${errno || "UNKNOWN"}），已跳过并稍后重试`);
		this.name = "LocalWriteBlockedError";
		this.errno = errno;
	}
}

/** 远端目录删除在本地的跳过计数（按原因聚合，用于上报；不携带路径） */
export interface DirRemoveSkipCounts {
	/** 目录非空（磁盘上还有同步范围外的内容等）被跳过 */
	nonEmpty: number;
	/** 适配器 list/rmdir 抛错被跳过 */
	failed: number;
	errnos: string[];
}

/**
 * 远端目录删除在本地被跳过（目录非空 / 适配器报错）：本地未删成功，下一轮重试。
 * message 只含计数与 errno，不采集用户路径；路径明细只进本地调试日志。
 */
export class DirRemoveSkippedError extends Error {
	readonly nonEmptyCount: number;
	readonly failedCount: number;
	readonly errnos: string[];

	constructor(counts: DirRemoveSkipCounts) {
		const parts: string[] = [];
		if (counts.nonEmpty > 0) parts.push(`目录非空 ${counts.nonEmpty} 个`);
		if (counts.failed > 0) {
			const suffix = counts.errnos.length > 0 ? `（${counts.errnos.join("/")}）` : "";
			parts.push(`适配器失败 ${counts.failed} 个${suffix}`);
		}
		super(`本地目录删除被跳过：${parts.join("，") || "未知原因"}`);
		this.name = "DirRemoveSkippedError";
		this.nonEmptyCount = counts.nonEmpty;
		this.failedCount = counts.failed;
		this.errnos = counts.errnos;
	}
}
