// 提交信息编解码：加密仓库用仓库内容密钥加密后以 base64 随提交上传，服务端只保存密文；
// 未加密仓库保持明文。解密失败由展示层降级为占位文案。

import { openForLocal, sealForRemote, vaultKeys } from "../crypto/vault-key-store";
import { base64ToBytes, bytesToBase64 } from "./utils";

export const MAX_COMMIT_MESSAGE_CHARS = 200;

/** trim 后按码点截断到上限（避免截断代理对） */
export function normalizeCommitMessage(raw: string): string {
	const trimmed = raw.trim();
	return [...trimmed].slice(0, MAX_COMMIT_MESSAGE_CHARS).join("");
}

export interface EncodedCommitMessage {
	message: string;
	encrypted: boolean;
}

/** 空消息不加密；未加密仓库原样明文；加密仓库 seal 后 base64 */
export async function encodeCommitMessage(raw: string): Promise<EncodedCommitMessage> {
	const message = normalizeCommitMessage(raw);
	if (message === "") return { message: "", encrypted: false };
	if (!vaultKeys.isEncrypted()) return { message, encrypted: false };
	const sealed = await sealForRemote(new TextEncoder().encode(message));
	return { message: bytesToBase64(sealed.bytes), encrypted: true };
}

/** 解密历史/同步记录里的提交信息；密文严格解密，失败抛出由调用方显示占位 */
export async function decodeCommitMessage(message: string, encrypted: boolean): Promise<string> {
	if (message === "" || !encrypted) return message;
	const plain = await openForLocal(base64ToBytes(message));
	return new TextDecoder("utf-8").decode(plain);
}
