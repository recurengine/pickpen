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
