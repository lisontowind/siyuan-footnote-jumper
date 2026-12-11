import {Dialog} from "siyuan";
import type {BlockReference, BlockReferenceEdit, BlockReferenceTarget} from "./block-references";

interface EditorActions {
    search(query: string): Promise<BlockReferenceTarget[]>;
    save(edit: BlockReferenceEdit): Promise<void>;
    closed(): void;
}

export function openBlockReferenceEditor(reference: BlockReference, actions: EditorActions) {
    let request = 0;
    let closed = false;
    let saving = false;
    let target: BlockReferenceTarget;
    const dialog = new Dialog({
        title: "编辑块引",
        content: `<form class="siyuan-block-reference-editor" data-reference-editor>
            <label><span>显示方式</span><select class="b3-select" data-mode>
                <option value="s">静态 · 自定义文字</option>
                <option value="d">动态 · 跟随目标块</option>
            </select></label>
            <label data-anchor-field><span>显示文字</span><input type="text" class="b3-text-field" data-anchor></label>
            <div class="siyuan-block-reference-editor__target">
                <strong>目标块</strong>
                <span data-target></span>
                <button type="button" class="b3-button b3-button--outline" data-reset hidden>恢复原目标</button>
            </div>
            <div class="siyuan-block-reference-editor__search">
                <input type="search" class="b3-text-field" data-query aria-label="搜索目标块或粘贴块链接" placeholder="关键词、块链接或块 ID" autocomplete="off">
                <button type="button" class="b3-button b3-button--outline" data-search>搜索</button>
            </div>
            <div data-search-status role="status"></div>
            <div class="siyuan-block-reference-editor__results" data-results aria-label="候选目标块"></div>
            <div data-save-status role="status"></div>
            <div class="siyuan-block-reference-editor__actions">
                <button type="button" class="b3-button b3-button--cancel" data-cancel>取消</button>
                <button type="submit" class="b3-button" data-save>保存</button>
            </div>
        </form>`,
        width: "min(480px, 95vw)",
        destroyCallback: () => {closed = true; request++; actions.closed();},
    });
    const form = dialog.element.querySelector<HTMLFormElement>("[data-reference-editor]");
    const mode = form.querySelector<HTMLSelectElement>("[data-mode]");
    const anchor = form.querySelector<HTMLInputElement>("[data-anchor]");
    const query = form.querySelector<HTMLInputElement>("[data-query]");
    const searchButton = form.querySelector<HTMLButtonElement>("[data-search]");
    const status = form.querySelector<HTMLElement>("[data-search-status]");
    const saveStatus = form.querySelector<HTMLElement>("[data-save-status]");
    const results = form.querySelector<HTMLElement>("[data-results]");
    const reset = form.querySelector<HTMLButtonElement>("[data-reset]");
    const saveButton = form.querySelector<HTMLButtonElement>("[data-save]");
    const cancel = form.querySelector<HTMLButtonElement>("[data-cancel]");

    const render = () => {
        const isStatic = mode.value === "s";
        form.querySelector<HTMLElement>("[data-anchor-field]").hidden = !isStatic;
        anchor.disabled = saving || !isStatic;
        form.querySelector<HTMLElement>("[data-target]").textContent = target
            ? [target.text, target.path].filter(Boolean).join(" · ")
            : reference.missing ? "原目标已失效" : reference.targetId;
        reset.hidden = !target;
        for (const field of [mode, query, searchButton, reset, cancel]) field.disabled = saving;
        for (const button of Array.from(results.querySelectorAll("button"))) {
            button.disabled = saving;
            button.setAttribute("aria-pressed", String(button.dataset.targetId === target?.id));
        }
        const changed = Boolean(target && target.id !== reference.targetId) || mode.value !== reference.mode
            || (isStatic && anchor.value !== reference.anchor);
        saveButton.disabled = saving || !changed || (isStatic && !anchor.value.trim())
            || (mode.value === "d" && reference.missing && !target);
    };

    const search = async () => {
        const value = query.value.trim();
        if (!value || saving) return;
        const id = ++request;
        status.textContent = "正在搜索目标块…";
        results.replaceChildren();
        try {
            const matches = await actions.search(value);
            if (closed || id !== request) return;
            status.textContent = matches.length ? "" : "未找到目标块";
            for (const match of matches) {
                const button = document.createElement("button");
                button.type = "button";
                button.dataset.targetId = match.id;
                const text = document.createElement("strong"), path = document.createElement("small");
                text.textContent = match.text;
                path.textContent = match.path;
                button.append(text, path);
                button.addEventListener("click", () => {target = match; saveStatus.textContent = ""; render();});
                results.append(button);
            }
            render();
        } catch (error) {
            if (!closed && id === request) status.textContent = error instanceof Error ? error.message : "搜索目标块失败";
        }
    };

    mode.value = reference.mode;
    anchor.value = reference.anchor;
    mode.addEventListener("change", render);
    anchor.addEventListener("input", render);
    query.addEventListener("input", () => {request++; status.textContent = ""; results.replaceChildren();});
    query.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        if (!event.isComposing && event.keyCode !== 229) void search();
    });
    searchButton.addEventListener("click", () => void search());
    reset.addEventListener("click", () => {target = undefined; saveStatus.textContent = ""; render();});
    cancel.addEventListener("click", () => dialog.destroy());
    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (saveButton.disabled) return;
        saving = true;
        saveStatus.textContent = "";
        render();
        try {
            await actions.save({mode: mode.value as BlockReference["mode"], anchor: anchor.value, targetId: target?.id || reference.targetId});
            if (!closed) dialog.destroy();
        } catch (error) {
            if (!closed) saveStatus.textContent = error instanceof Error ? error.message : "保存块引失败，请重试";
        } finally {
            saving = false;
            if (!closed) render();
        }
    });
    render();
    return dialog;
}
