// 本地文件系统平台判定：集中给路径可落地性、恢复入口与冲突检测使用。
// iOS/桌面 POSIX 不做额外文件名限制；Android 走共享存储/移动端适配器的规则。

import { Platform } from "obsidian";

import type { LocalPlatform } from "./path";

/** 纯函数便于单测：不直接读全局 Platform */
export function localPlatformOf(isWin: boolean, isAndroid: boolean): LocalPlatform {
	if (isWin) return "windows";
	if (isAndroid) return "android";
	return "posix";
}

export function currentLocalPlatform(): LocalPlatform {
	return localPlatformOf(Platform.isWin, Platform.isAndroidApp);
}

/**
 * 文件系统是否按大小写不敏感解析路径（重名判定、大小写冲突检测用）。
 * Windows NTFS 与 macOS APFS（默认）桌面端、以及移动端都不区分大小写；Linux 桌面通常区分。
 * 纯函数便于单测：不直接读全局 Platform。
 */
export function caseInsensitiveOf(isMobileApp: boolean, isWin: boolean, isMacOS: boolean): boolean {
	return isMobileApp || isWin || isMacOS;
}

/** 当前运行环境的大小写敏感性（桌面 Windows/macOS 与移动端为 true） */
export function currentCaseInsensitiveFs(): boolean {
	return caseInsensitiveOf(Platform.isMobileApp, Platform.isWin, Platform.isMacOS);
}
