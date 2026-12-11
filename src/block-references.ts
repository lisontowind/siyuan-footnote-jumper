import {fetchSyncPost} from "siyuan";
import {blockText, buildDocumentSnapshot, documentContentSignature, DocumentSnapshot, FootnoteTransaction, footnoteTransactionHTML} from "./document";
import {visitInline} from "./inline";

const blockIdPattern = /^\d{14}-[a-z0-9]{7}$/;

export interface BlockReference {
    key: string;
    rootId: string;
    blockId: string;
    index: number;
    targetId: string;
    mode: "s" | "d";
    anchor: string;
    source: HTMLElement;
    excerpt: string;
    missing: boolean;
}

export interface BlockReferenceTarget {
    id: string;
    path: string;
    text: string;
}

export interface BlockReferenceEdit {
    targetId: string;
    mode: BlockReference["mode"];
    anchor: string;
}

function nativeBlockReferences(block: HTMLElement) {
    const refs: HTMLElement[] = [];
    visitInline(block, () => {}, (ref) => refs.push(ref));
    return refs;
}

function definitionTargets(snapshot: DocumentSnapshot) {
    const targets = new Set<string>();
    for (const note of snapshot.notes) {
        if (note.blockId) targets.add(note.blockId);
        if (note.itemId) targets.add(note.itemId);
    }
    return targets;
}

function referencesIn(snapshot: DocumentSnapshot, sourceId?: string) {
    const footnotes = definitionTargets(snapshot);
    const refs: BlockReference[] = [];
    for (const block of snapshot.blocks) {
        const blockId = block.dataset.nodeId;
        if ((sourceId && blockId !== sourceId) || snapshot.footnoteSourceIds.has(blockId)) continue;
        const native = nativeBlockReferences(block);
        if (!native.length) continue;
        const excerpt = blockText(block).replace(/[\u200b\u2060]/g, "").replace(/\s+/g, " ").trim();
        native.forEach((ref, index) => {
            const targetId = ref.dataset.id || "";
            if (footnotes.has(targetId)) return;
            refs.push({rootId: snapshot.rootId, key: `${blockId}:${index}`, blockId, index, targetId,
                mode: ref.dataset.subtype === "d" ? "d" : "s", anchor: ref.textContent.replace(/^\u2060/, ""),
                source: block, excerpt, missing: false});
        });
    }
    return refs;
}

export function findBlockReference(block: HTMLElement, reference: BlockReference) {
    if (!block) return undefined;
    const ref = nativeBlockReferences(block)[reference.index];
    if ((ref?.dataset.id || "") === reference.targetId && ref?.textContent.replace(/^\u2060/, "") === reference.anchor) return ref;
}

function parseBlockReferenceTarget(value: string) {
    const text = value.trim();
    if (blockIdPattern.test(text)) return text;
    const link = text.match(/(?:^|\]\()siyuan:\/\/blocks\/(\d{14}-[a-z0-9]{7})(?=$|[?#)])/i);
    return link?.[1];
}

function plainText(html: string) {
    const template = document.createElement("template");
    template.innerHTML = html;
    return Array.from(template.content.childNodes, (node) => node.textContent || "").join("");
}

async function blockInfo(id: string, notebook?: string) {
    const response = await fetchSyncPost("/api/block/getBlockInfo", {id, notebook});
    if (response.code === -1) return undefined;
    if (response.code !== 0 || typeof response.data?.rootID !== "string") throw new Error("暂时无法读取目标块，请重试");
    return response.data as {rootID: string; rootTitle?: string; box?: string};
}

export async function readBlockReferenceText(id: string, notebook?: string) {
    const result = await fetchSyncPost("/api/block/getRefText", {id, notebook});
    if (result.code !== 0 || typeof result.data !== "string") throw new Error("无法读取目标块文字，请重试");
    return plainText(result.data) || id;
}

export async function searchBlockReferenceTargets(query: string, reference: BlockReference, notebook?: string): Promise<BlockReferenceTarget[]> {
    const id = parseBlockReferenceTarget(query);
    if (id) {
        const info = await blockInfo(id, notebook);
        if (!info) return [];
        return [{id, path: info.rootTitle || info.rootID, text: await readBlockReferenceText(id, info.box || notebook)}];
    }
    const response = await fetchSyncPost("/api/search/searchRefBlock", {
        k: query, id: reference.blockId, rootID: reference.rootId, beforeLen: 64, isSquareBrackets: false, isDatabase: false, notebook,
    });
    if (response.code !== 0 || !Array.isArray(response.data?.blocks)) throw new Error("搜索目标块失败，请重试");
    return (response.data.blocks as {id: string; content: string; hPath: string}[])
        .filter((block) => blockIdPattern.test(block.id))
        .map((block) => ({id: block.id, text: plainText(block.content || "") || block.id, path: plainText(block.hPath || "")}));
}

/** Resolve external targets only while the block reference list is in use.
 * Batch the index lookup, then inspect each target document once. */
export async function readBlockReferences(snapshot: DocumentSnapshot, notebook?: string,
    current = () => true, sourceId?: string): Promise<BlockReference[]> {
    const refs = referencesIn(snapshot, sourceId);
    if (!refs.length) return refs;
    const localIds = new Set([snapshot.rootId, ...Array.from(snapshot.container.querySelectorAll<HTMLElement>("[data-node-id]"))
        .filter((node) => !node.closest('[data-type="NodeBlockQueryEmbed"]')).map((node) => node.dataset.nodeId)]);
    const targets = new Set(refs.map((ref) => ref.targetId).filter((id) => blockIdPattern.test(id) && !localIds.has(id)));
    const ids = Array.from(targets);
    const roots = new Map<string, {rootID: string; box?: string}>();
    for (let i = 0; current() && i < ids.length; i += 256) {
        const batch = ids.slice(i, i + 256);
        const result = await fetchSyncPost("/api/query/sql", {
            stmt: `SELECT id, root_id, box FROM blocks WHERE id IN ('${batch.join("','")}') LIMIT 256`,
        });
        if (result.code !== 0 || !Array.isArray(result.data)) continue;
        for (const row of result.data) roots.set(row.id, {rootID: row.root_id, box: row.box});
    }
    const unindexed = ids.filter((id) => !roots.has(id));
    for (let i = 0; current() && i < unindexed.length; i += 6) {
        await Promise.all(unindexed.slice(i, i + 6).map(async (id) => {
            const info = await blockInfo(id, notebook);
            if (info) roots.set(id, info);
        }));
    }
    const documents = Array.from(new Map(Array.from(roots.values(), (info) => [info.rootID, info.box])));
    const excluded = new Set<string>();
    const existing = new Set(localIds);
    for (let i = 0; current() && i < documents.length; i += 6) {
        await Promise.all(documents.slice(i, i + 6).map(async ([rootId, box]) => {
            if (rootId === snapshot.rootId) return;
            const result = await fetchSyncPost("/api/block/getBlockDOM", {id: rootId, notebook: box});
            if (result.code === -1) return;
            if (result.code !== 0 || typeof result.data?.dom !== "string") throw new Error("无法读取块引的目标文档，请重试");
            const document = buildDocumentSnapshot(rootId, result.data.dom);
            for (const id of definitionTargets(document)) excluded.add(id);
            existing.add(rootId);
            for (const node of Array.from(document.container.querySelectorAll<HTMLElement>("[data-node-id]"))) {
                if (targets.has(node.dataset.nodeId) && !node.closest('[data-type="NodeBlockQueryEmbed"]')) existing.add(node.dataset.nodeId);
            }
        }));
    }
    return refs.filter((ref) => !excluded.has(ref.targetId))
        .map((ref) => ({...ref, missing: !existing.has(ref.targetId)}));
}

export function prepareBlockReferenceEdit(selected: BlockReference, current: BlockReference, edit: BlockReferenceEdit,
    dynamicText?: string): Pick<FootnoteTransaction, "forward" | "undo"> {
    if (current?.key !== selected.key || current.targetId !== selected.targetId || current.mode !== selected.mode
        || documentContentSignature(current.source.outerHTML) !== documentContentSignature(selected.source.outerHTML)) {
        throw new Error("正文中的块引已改变，请刷新后重新选择");
    }
    const nextAnchor = edit.mode === "s" ? (edit.anchor === current.anchor ? current.anchor : edit.anchor.trim()) : dynamicText;
    if (edit.mode === "s" && !nextAnchor) throw new Error("请输入静态块引的显示文字");
    const changedTarget = edit.targetId !== current.targetId;
    if (edit.mode === current.mode && !changedTarget && (edit.mode === "d" || nextAnchor === current.anchor)) {
        return {forward: [], undo: []};
    }

    const block = current.source.cloneNode(true) as HTMLElement;
    const ref = findBlockReference(block, current);
    const before = footnoteTransactionHTML(block.outerHTML);
    ref.dataset.id = edit.targetId;
    ref.dataset.subtype = edit.mode;
    if (nextAnchor !== undefined && nextAnchor !== current.anchor) {
        const padded = ref.matches('[data-type~="sup"]') && ref.textContent.startsWith("\u2060");
        ref.textContent = padded ? "\u2060" + nextAnchor : nextAnchor;
        const caret = ref.nextSibling as Text;
        if (padded && caret?.nodeType === 3 && caret.data.startsWith("\u200b") && !/^\[\^?[^\]\s:]+\]$/.test(nextAnchor)) {
            caret.data = caret.data.slice(1);
            ref.textContent = nextAnchor;
        }
    }
    const id = current.blockId;
    return {forward: [{action: "update", id, data: footnoteTransactionHTML(block.outerHTML)}],
        undo: [{action: "update", id, data: before}]};
}

export async function verifyBlockReferenceTarget(id: string, notebook?: string) {
    if (!blockIdPattern.test(id)) throw new Error("请选择有效的目标块");
    const info = await blockInfo(id, notebook);
    if (!info) throw new Error("目标已失效，请重新选择");
    return info;
}
