import {nativeReferenceText, readMarkers, visitInline} from "./inline";

export const SUPPLEMENTAL_FOOTNOTE = "custom-footnote-supplemental";

export interface StoredDefinition {
    id: string;
    content: string;
    blockId: string;
    candidates?: DefinitionCandidate[];
    listId?: string;
    itemId?: string;
    listEvidenceBlockId?: string;
    supplemental?: boolean;
}

export type DefinitionCandidate = Omit<StoredDefinition, "candidates">;

// Keep every candidate so loading, renaming or deleting one definition cannot
// silently hide another definition with the same label.
export function indexDefinitions(candidates: DefinitionCandidate[]) {
    const grouped = new Map<string, Map<string, DefinitionCandidate>>();
    for (const candidate of candidates) {
        if (!grouped.has(candidate.id)) {
            grouped.set(candidate.id, new Map());
        }
        grouped.get(candidate.id)!.set(candidate.blockId, candidate);
    }
    const definitions = new Map<string, StoredDefinition>();
    for (const [id, group] of grouped) {
        const entries = Array.from(group.values()).sort((a, b) => a.blockId.localeCompare(b.blockId));
        definitions.set(id, entries.length > 1 ? {...entries[0], candidates: entries} : entries[0]);
    }
    return definitions;
}

interface DefinitionRow {
    id: string;
    content: string;
    ial?: string;
}

export function parseDefinition(text: string) {
    const match = text.replace(/\u00a0/g, " ").trim().match(/^\[\^([^\]\s:]+)\]:\s*([\s\S]*)$/);
    return match ? {id: match[1], content: match[2].trim() || "空脚注"} : undefined;
}

export function isFootnoteHeading(block: HTMLElement) {
    return block.dataset.type === "NodeHeading"
        && /^(脚注|腳註|footnotes?)$/i.test((block.querySelector('[contenteditable="true"]') || block).textContent.trim());
}

/** A terminal list also needs evidence that it is a footnote section. */
export function readOrderedDefinitions(root: HTMLElement | DocumentFragment, rootId?: string): DefinitionCandidate[] {
    const all = Array.from(root.querySelectorAll<HTMLElement>("[data-node-id]"))
        .filter((block) => !block.closest('[data-type="NodeBlockQueryEmbed"]'));
    const scopeId = rootId || all.find((block) => block.dataset.type === "NodeDocument")?.dataset.nodeId;
    const top = all.filter((block) => {
        const parent = block.parentElement?.closest<HTMLElement>("[data-node-id]");
        return block.dataset.nodeId !== scopeId && (!parent || parent.dataset.nodeId === scopeId);
    });
    let list: HTMLElement, preceding: HTMLElement;
    for (let i = top.length - 1; i >= 0; i--) {
        const block = top[i];
        if (list && block.getAttribute(SUPPLEMENTAL_FOOTNOTE) === "true") continue;
        if (block.dataset.type === "NodeParagraph") {
            const editable = block.querySelector('[contenteditable="true"]') || block;
            if (!editable.textContent.replace(/\u200b/g, "").trim() && !editable.querySelector("img, audio, video, iframe, svg")) continue;
        }
        if (list) {preceding = block; break;}
        if (block.dataset.type !== "NodeList" || block.dataset.subtype !== "o") return [];
        list = block;
    }
    if (!list) return [];
    const items = (Array.from(list.children) as HTMLElement[]).filter((child) => child.dataset.type === "NodeListItem");
    const first = Number(items[0]?.dataset.marker?.match(/^(\d+)[.)]$/)?.[1] || "1");
    const notes: DefinitionCandidate[] = [];
    let marked = false;
    items.forEach((item, i) => {
        const block = (Array.from(item.children) as HTMLElement[]).find((child) => child.dataset.type === "NodeParagraph");
        if (!block?.dataset.nodeId) return;
        const content = (block.querySelector('[contenteditable="true"]') || block).textContent.replace(/\u00a0/g, " ").trim();
        marked ||= Boolean(block.getAttribute("custom-footnote-label"));
        notes.push({id: String(first + i), content: content || "空脚注", blockId: block.dataset.nodeId,
            listId: list.dataset.nodeId, itemId: item.dataset.nodeId});
    });
    if (!notes.length || marked) return notes;
    const withEvidence = (block: HTMLElement) => notes.map((note) => ({...note, listEvidenceBlockId: block.dataset.nodeId}));
    if (preceding && isFootnoteHeading(preceding)) return withEvidence(preceding);

    // Old imported lists may have neither a heading nor saved labels. Accept
    // caret footnotes in the body, leaving ordinary [number] block refs alone.
    const labels = new Set(notes.map((note) => note.id));
    const targets = new Set(notes.map((note) => note.blockId));
    for (const note of notes) if (note.itemId) targets.add(note.itemId);
    for (const block of all) {
        if (["NodeParagraph", "NodeHeading", "NodeTable"].indexOf(block.dataset.type) < 0 || list.contains(block)) continue;
        let referenced = false;
        visitInline(block, (nodes) => {
            referenced ||= readMarkers(nodes).some((marker) => labels.has(marker[1]));
        }, (ref) => {
            referenced ||= targets.has(ref.dataset.id) && /^\[\^\d+\]$/.test(nativeReferenceText(ref));
        });
        if (referenced) return withEvidence(block);
    }
    return [];
}

// An explicit LIMIT avoids SiYuan's configured search limit. Page by unique block ID
// so documents with many footnotes do not need one unbounded response.
export async function readDocumentDefinitions(
    rootId: string,
    query: (stmt: string) => Promise<DefinitionRow[]>,
    readTail?: () => Promise<DefinitionCandidate[]>,
) {
    const candidates: DefinitionCandidate[] = [];
    const quote = (value: string) => value.replace(/'/g, "''");
    const pageSize = 256;
    let cursor = "";
    while (true) {
        const rows = await query(`SELECT id, content, ial FROM blocks WHERE root_id = '${quote(rootId)}'`
            + " AND type IN ('p', 'h') AND content LIKE '%[^%]:%'"
            + ` AND id > '${quote(cursor)}' ORDER BY id LIMIT ${pageSize}`);
        for (const row of rows) {
            const definition = parseDefinition(row.content);
            if (definition) {
                const supplemental = row.ial?.includes(`${SUPPLEMENTAL_FOOTNOTE}="true"`);
                candidates.push(supplemental ? {...definition, blockId: row.id, supplemental} : {...definition, blockId: row.id});
            }
        }
        if (rows.length < pageSize) {
            if (readTail && candidates.every((candidate) => candidate.supplemental)) candidates.push(...await readTail());
            return indexDefinitions(candidates);
        }
        const nextCursor = rows[rows.length - 1].id;
        if (nextCursor <= cursor) {
            throw new Error("Footnote query did not advance");
        }
        cursor = nextCursor;
    }
}
