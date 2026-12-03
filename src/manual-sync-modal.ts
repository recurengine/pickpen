// 手动同步提交信息弹框：仅在关闭自动同步时由同步按钮打开。
// 提交信息可留空；弹框本身不发网络请求，提交回调交给 syncNow。

import { App, ButtonComponent, Modal, Platform, TextAreaComponent } from "obsidian";

import { MAX_COMMIT_MESSAGE_CHARS, normalizeCommitMessage } from "./sync/commit-message";

const COUNTER_WARNING_THRESHOLD = 20;
const TEXTAREA_MAX_HEIGHT = 180;

export class ManualSyncModal extends Modal {
	private input!: TextAreaComponent;
	private counterEl!: HTMLElement;

	constructor(
		app: App,
		private readonly onSubmit: (message: string) => void,
	) {
		super(app);
		this.modalEl.classList.add("pickpen-manual-sync-modal");
	}

	onOpen(): void {
		this.titleEl.setText("手动同步");
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("p", {
			cls: "pickpen-manual-sync-desc",
			text: "自动同步已关闭。点击「同步」后将扫描并同步本地全部改动，提交信息可留空。",
		});

		const field = contentEl.createDiv({ cls: "pickpen-manual-sync-field" });
		const labelRow = field.createDiv({ cls: "pickpen-manual-sync-label-row" });
		labelRow.createSpan({ cls: "pickpen-manual-sync-label", text: "提交信息（选填）" });
		this.counterEl = labelRow.createSpan({
			cls: "pickpen-manual-sync-counter",
			text: `0/${MAX_COMMIT_MESSAGE_CHARS}`,
		});

		this.input = new TextAreaComponent(field);
		this.input.inputEl.rows = 3;
		this.input.inputEl.addClass("pickpen-manual-sync-input");
		this.input.setPlaceholder("描述本次同步的改动…");
		this.input.inputEl.maxLength = MAX_COMMIT_MESSAGE_CHARS;
		this.input.inputEl.setAttribute("aria-label", "提交信息（选填）");
		this.input.onChange(() => {
			this.updateCounter();
			this.autoGrow();
		});
		this.input.inputEl.addEventListener("keydown", (evt) => {
			if (evt.key !== "Enter" || evt.isComposing) return;
			// 移动端无法按 Shift，回车用于换行；桌面端 Enter 提交、Shift+Enter 换行
			if (Platform.isMobile || evt.shiftKey) return;
			evt.preventDefault();
			this.submit();
		});
		if (!Platform.isMobile) {
			field.createDiv({ cls: "pickpen-manual-sync-hint", text: "Enter 提交 · Shift+Enter 换行" });
		}

		const actions = contentEl.createDiv({ cls: "modal-button-container" });
		new ButtonComponent(actions).setButtonText("取消").onClick(() => this.close());
		new ButtonComponent(actions)
			.setButtonText("同步")
			.setCta()
			.onClick(() => this.submit());

		window.setTimeout(() => this.input.inputEl.focus(), 0);
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private updateCounter(): void {
		const length = [...this.input.getValue()].length;
		this.counterEl.setText(`${length}/${MAX_COMMIT_MESSAGE_CHARS}`);
		this.counterEl.classList.toggle(
			"is-warning",
			length >= MAX_COMMIT_MESSAGE_CHARS - COUNTER_WARNING_THRESHOLD,
		);
	}

	// autoGrow 输入框随内容增高，最多 TEXTAREA_MAX_HEIGHT，再多则内部滚动
	private autoGrow(): void {
		const el = this.input.inputEl;
		el.setCssProps({ height: "auto" });
		el.setCssProps({ height: `${Math.min(el.scrollHeight, TEXTAREA_MAX_HEIGHT)}px` });
	}

	private submit(): void {
		const message = normalizeCommitMessage(this.input.getValue());
		this.close();
		this.onSubmit(message);
	}
}
