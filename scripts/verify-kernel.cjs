// Optional integration check against a real, isolated SiYuan kernel.
// FOOTNOTE_KERNEL overrides the locally installed executable. No user notebook is opened.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const https = require("node:https");
const net = require("node:net");
const {spawn} = require("node:child_process");
const {randomBytes} = require("node:crypto");
const assert = require("node:assert/strict");
const ts = require("typescript");
const {parseHTML} = require("linkedom");
const {document, window} = parseHTML("<html><body></body></html>");
const workspace = path.resolve(__dirname, "..");
const cache = {};
let referenceAPI;
function load(name) {
    if (cache[name]) return cache[name];
    const exports = cache[name] = {};
    const source = ts.transpileModule(fs.readFileSync(path.join(workspace, "src", name + ".ts"), "utf8"), {
        compilerOptions: {target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS},
    }).outputText;
    vm.runInNewContext(source, {exports, require: name => name === "siyuan" ? {fetchSyncPost: (...args) => referenceAPI(...args)}
        : load(name.replace("./", "")), document,
        Node: window.Node, HTMLElement: window.HTMLElement});
    return exports;
}
const model = load("document");
const nodeID = () => new Date().toISOString().replace(/\D/g, "").slice(0, 14) + "-" + randomBytes(4).toString("hex").slice(0, 7);
const paragraph = (id, text, type = "NodeParagraph") => `<div data-node-id="${id}" data-type="${type}" class="${type === "NodeHeading" ? "h3" : "p"}"${type === "NodeHeading" ? ' data-subtype="h3"' : ""}><div contenteditable="true">${text}</div></div>`;
const ref = (id, label) => `<span data-type="block-ref" data-subtype="s" data-id="${id}">${label}</span>`;
function canonical(dom) {
    const root = document.createElement("div"); root.innerHTML = dom;
    const visit = node => {
        if (node.nodeType === 3) return node.textContent;
        if (node.classList.contains("protyle-attr") || node.classList.contains("protyle-action")) return;
        return [node.tagName, Array.from(node.attributes).filter(attr => !["updated", "data-node-index"].includes(attr.name))
            .map(attr => [attr.name, attr.value]).sort((a, b) => a[0].localeCompare(b[0])),
            Array.from(node.childNodes, visit).filter(value => value !== undefined)];
    };
    return Array.from(root.childNodes, visit);
}
(async () => {
    const artifacts = path.join(workspace, "dist", "kernel-check");
    fs.mkdirSync(artifacts, {recursive: true});
    const dir = fs.mkdtempSync(path.join(artifacts, "run-"));
    const home = path.join(dir, "home"), data = path.join(dir, "workspace");
    fs.mkdirSync(home); fs.mkdirSync(data);
    const port = await new Promise(resolve => {const server = net.createServer(); server.listen(0, "127.0.0.1", () => {
        const port = server.address().port; server.close(() => resolve(port));
    });});
    let logs = "";
    const kernel = spawn(process.env.FOOTNOTE_KERNEL || "C:\\Program Files\\SiYuan\\resources\\kernel\\SiYuan-Kernel.exe",
        ["--workspace", data, "--home-dir", home, "serve", "--port", String(port), "--safe-mode"], {windowsHide: true});
    const requestAPI = (name, body = {}, raw = false) => new Promise((resolve, reject) => {
        const request = https.request(`https://127.0.0.1:${port}/api/${name}`, {
            method: "POST", rejectUnauthorized: false, headers: {"Content-Type": "application/json"},
        }, response => {
            let text = ""; response.on("data", data => text += data);
            response.on("end", () => {try {const value = JSON.parse(text);
                if (raw) {resolve(value); return;}
                if (value.code !== 0 && value.data?.reason === "indexUnavailable") {
                    const error = new Error(`${name}: ${text}`); error.reason = "indexUnavailable"; throw error;
                }
                assert.equal(value.code, 0, `${name}: ${text}`); resolve(value.data);
            } catch (error) {reject(error);}});
        });
        request.on("error", reject); request.end(JSON.stringify(body));
    });
    const api = async (name, body = {}) => {
        // A newly created notebook may acknowledge creation before its metadata
        // index is ready. Retry only the explicit precondition failure.
        for (let attempt = 0; ; attempt++) {
            try {return await requestAPI(name, body);}
            catch (error) {
                if (error.reason !== "indexUnavailable" || attempt >= 49) throw error;
                await new Promise(resolve => setTimeout(resolve, 200));
            }
        }
    };
    try {
        await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(Error("Kernel startup timeout: " + logs)), 30000);
            const output = data => {logs += data; if (logs.includes("kernel booted")) {clearTimeout(timeout); resolve();}};
            kernel.stdout.on("data", output); kernel.stderr.on("data", output);
            kernel.once("error", error => {clearTimeout(timeout); reject(error);});
            kernel.once("exit", code => {clearTimeout(timeout); reject(Error(`Kernel exited ${code}: ${logs}`));});
        });
        const notebook = (await api("notebook/createNotebook", {name: "footnote-regression"})).notebook.id;
        const submit = (forward, undo) => api("transactions", {reqId: Date.now(), session: "footnote-regression",
            app: "footnote-regression", transactions: [{doOperations: forward, undoOperations: undo}]});
        const read = async id => (await api("block/getBlockDOM", {id})).dom;
        const cycle = async (id, options, prepare, initiallyMissing = false) => {
            const before = await read(id), snapshot = model.buildDocumentSnapshot(id, before);
            const tx = prepare ? prepare(snapshot) : model.prepareNormalization(snapshot, options, nodeID);
            assert.ok(tx.forward.length);
            await submit(tx.forward, tx.undo);
            const after = await read(id);
            const assertTargets = async (dom, allowMissing = false) => {
                const root = document.createElement("div"); root.innerHTML = dom;
                for (const anchor of root.querySelectorAll('[data-type~="block-ref"]')) {
                    if (allowMissing && !anchor.dataset.id) continue;
                    assert.ok(anchor.dataset.id, "kernel must retain each native anchor target");
                    assert.ok((await api("block/getBlockDOM", {id: anchor.dataset.id})).dom, "native anchor resolves");
                }
            };
            await assertTargets(after);
            const undone = await api("transactions/undo", {rootID: id, app: "footnote-regression", session: "footnote-regression"});
            if (undone.failed) fs.writeFileSync(path.join(dir, "failed.json"), JSON.stringify({before, tx, after, undone}, null, 2));
            assert.ok(!undone.failed && undone.doOperations.length, JSON.stringify(undone));
            const restored = await read(id);
            assert.deepEqual(canonical(restored), canonical(before), "native undo restores original content, block IDs and hierarchy");
            await assertTargets(restored, initiallyMissing);
            const redone = await api("transactions/redo", {rootID: id, app: "footnote-regression", session: "footnote-regression"});
            assert.ok(!redone.failed && redone.doOperations.length);
            const replayed = await read(id);
            assert.deepEqual(canonical(replayed), canonical(after), "native redo restores the conversion");
            await assertTargets(replayed);
            return after;
        };
        const insertionCycle = async (id, body, options) => {
            const root = document.createElement("div"); root.innerHTML = await read(id);
            const source = root.querySelector(`[data-node-id="${body}"]`);
            const editable = source.querySelector('[contenteditable="true"]');
            editable.append(document.createTextNode(" /jz"));
            const end = editable.textContent.length;
            await submit([{action: "update", id: body, data: source.outerHTML}]);
            await cycle(id, undefined, snapshot => model.prepareInsertion(snapshot, body, end - 3, end, "/jz", nodeID, options));
        };
        for (const layout of ["plain", "nested", "definitions-only", "definition-first"]) {
            const id = await api("filetree/createDocWithMd", {notebook, path: "/" + layout, markdown: "测试"});
            const body = nodeID(), a = nodeID(), b = nodeID(), quote = nodeID();
            const content = paragraph(body, `正文 ${ref(a, "[^A]")} [^B]`);
            const definitionA = paragraph(a, "[^A]: <strong>A 内容</strong>", layout === "nested" ? "NodeHeading" : "NodeParagraph");
            const definitionB = paragraph(b, `[^B]: B 内容 ${ref(a, "见 A")}`);
            let html = content + definitionA + definitionB;
            if (layout === "nested") html = content + `<div data-node-id="${quote}" data-type="NodeBlockquote" class="bq">${definitionA}${definitionB}</div>`;
            if (layout === "definitions-only") html = definitionA + definitionB;
            if (layout === "definition-first") html = definitionA + content + definitionB;
            const old = document.createElement("div"); old.innerHTML = await read(id);
            const root = document.createElement("div"); root.innerHTML = html;
            await submit([...Array.from(old.children, element => ({action: "delete", id: element.dataset.nodeId})),
                ...Array.from(root.children, (element, index) => ({action: "insert", id: element.dataset.nodeId,
                    data: element.outerHTML, parentID: id, previousID: root.children[index - 1]?.dataset.nodeId}))]);
            await submit(Array.from(root.querySelectorAll('[data-type="NodeParagraph"], [data-type="NodeHeading"]'))
                .filter(element => element.querySelector('[data-type~="block-ref"]'))
                .map(element => ({action: "update", id: element.dataset.nodeId, data: element.outerHTML})));
            await cycle(id, {format: "block", renumber: true, definitionFormat: "list"});
            if (layout === "plain") {
                const damaged = document.createElement("div"); damaged.innerHTML = await read(id);
                const source = damaged.querySelector(`[data-node-id="${body}"]`);
                const anchor = source.querySelector('[data-type~="block-ref"]');
                const expected = anchor.dataset.id;
                anchor.dataset.id = ""; anchor.dataset.subtype = "";
                await submit([{action: "update", id: body, data: source.outerHTML}]);
                const tx = model.prepareNormalization(model.buildDocumentSnapshot(id, await read(id)),
                    {format: "keep", renumber: false, definitionFormat: "list"}, nodeID);
                await submit(tx.forward, tx.undo);
                const repaired = document.createElement("div"); repaired.innerHTML = await read(id);
                assert.equal(repaired.querySelector('[data-type~="block-ref"]').dataset.id, expected);
                console.log("Kernel empty-target recovery passed");
                await insertionCycle(id, body);
            }
            await cycle(id, {format: "block", renumber: true, definitionFormat: "literal"});
            if (layout === "plain") await insertionCycle(id, body);
            console.log(`Kernel conversion/undo/redo passed: ${layout}`);
        }
        console.log("Kernel insertion/undo/redo passed: literal and list");
        for (const legacy of [false, true]) {
            const id = await api("filetree/createDocWithMd", {notebook, path: legacy ? "/legacy-footnote-list" : "/ordinary-list",
                markdown: `正文 /jz\n\n${legacy ? "## Footnotes\n\n" : ""}1. 第一项\n2. 第二项`});
            const before = model.buildDocumentSnapshot(id, await read(id));
            const list = before.topLevel.find(block => block.dataset.type === "NodeList");
            const listId = list.dataset.nodeId, body = before.blocks[0].dataset.nodeId;
            assert.equal(before.notes.length, legacy ? 2 : 0);
            if (!legacy) {
                assert.equal(model.prepareNormalization(before, {format: "text", renumber: true, definitionFormat: "literal"}, nodeID)
                    .forward.length, 0, "ordinary list alone has no normalization operations");
            }
            const converted = await cycle(id, undefined, snapshot => {
                const tx = model.prepareInsertion(snapshot, body, 3, 6, "/jz", nodeID,
                    {preferences: model.DEFAULT_PREFERENCES, content: "新脚注"});
                assert.equal(tx.label, legacy ? "3" : "1");
                assert.equal(tx.forward.some(op => op.parentID === listId), legacy);
                return tx;
            });
            const after = model.buildDocumentSnapshot(id, converted);
            assert.equal(after.notes.length, legacy ? 3 : 1);
            if (!legacy) {
                const preserved = after.topLevel.find(block => block.dataset.nodeId === listId);
                assert.deepEqual(canonical(preserved.outerHTML), canonical(list.outerHTML));
                assert.notEqual(after.notes[0].listId, listId);
            }
            console.log(`Kernel list recognition and insertion/undo/redo passed: ${legacy ? "legacy heading" : "ordinary list"}`);
        }
        for (const [label, withList] of [["Text-A", false], ["3", true], ["7", true], ["Note-A", true]]) {
            const id = await api("filetree/createDocWithMd", {notebook, path: `/repair-${label}`,
                markdown: withList ? "正文\n\n## 脚注\n\n1. 第一项\n2. 第二项" : "正文"});
            const original = model.buildDocumentSnapshot(id, await read(id));
            const body = original.blocks[0].dataset.nodeId;
            const broken = label === "Text-A";
            await submit([{action: "update", id: body, data: paragraph(body, `正文 [^${label}]${broken ? " " + ref("", `[^${label}]`) : ""}`)}]);
            const before = model.buildDocumentSnapshot(id, await read(id));
            assert.equal(before.notes.find(note => note.label === label).missing, true);
            let definitionId;
            const after = await cycle(id, undefined, snapshot => {
                const tx = model.prepareMissingDefinition(snapshot, label, nodeID);
                definitionId = tx.definitionId;
                if (!broken) assert.ok(tx.forward.every(op => op.action === "insert"), "text repair leaves existing blocks alone");
                return tx;
            }, broken);
            const repaired = model.buildDocumentSnapshot(id, after);
            const note = repaired.notes.find(note => note.label === label);
            assert.equal(note.blockId, definitionId);
            assert.equal(note.references.length, broken ? 2 : 1);
            assert.equal(repaired.notes.length, withList ? 3 : 1);
            if (withList && label !== "3") {
                const definitions = load("definitions");
                let index;
                for (let attempt = 0; attempt < 20; attempt++) {
                    index = await definitions.readDocumentDefinitions(id, stmt => api("query/sql", {stmt}),
                        async () => definitions.readOrderedDefinitions(repaired.container, id));
                    if (index.has(label)) break;
                    await new Promise(resolve => setTimeout(resolve, 200));
                }
                assert.deepEqual(Array.from(index.keys()).sort(), ["1", "2", label]);
            }
            console.log(`Kernel missing definition repair and undo/redo passed: ${label}`);
        }
        for (const format of ["block", "text"]) {
            const id = await api("filetree/createDocWithMd", {notebook, path: `/picker-${format}`, markdown: "正文 /jz"});
            const snapshot = model.buildDocumentSnapshot(id, await read(id)), body = snapshot.blocks[0].dataset.nodeId;
            const preferences = {...model.DEFAULT_PREFERENCES, format};
            const content = '<b>普通文本</b> & 说明\n第二行';
            await cycle(id, undefined, current => model.prepareInsertion(current, body, 3, 6, "/jz", nodeID, {preferences, content}));
            let current = model.buildDocumentSnapshot(id, await read(id));
            assert.equal(current.definitionFormat, format === "block" ? "list" : "literal");
            assert.equal(current.notes.length, 1); assert.equal(current.references[0].kind, format);
            assert.equal(current.notes[0].content, content);
            const existingId = current.notes[0].blockId;
            await insertionCycle(id, body, {preferences, existingId, content: '复用时不能覆盖'});
            current = model.buildDocumentSnapshot(id, await read(id));
            assert.equal(current.notes.length, 1); assert.equal(current.references.length, 2);
            assert.equal(current.notes[0].content, content);
            await insertionCycle(id, body, {preferences, content: '新追加的说明'});
            const appended = model.buildDocumentSnapshot(id, await read(id));
            assert.equal(appended.notes.length, 2);
            assert.equal(appended.notes[1].content, '新追加的说明');
            console.log(`Kernel picker creation/reuse/append/undo/redo passed: ${format}`);
        }
        for (const format of ["block", "text", "keep"]) for (const blockLabel of ["caret", "brackets"]) {
            const id = await api("filetree/createDocWithMd", {notebook, path: `/styles-${format}-${blockLabel}`, markdown: "测试"});
            const body = nodeID(), definition = nodeID();
            const old = document.createElement("div"); old.innerHTML = await read(id);
            const styled = paragraph(body, '<span data-type="strong text" style="color: red">前 [^12] 后</span> '
                + `<span data-type="block-ref em" data-subtype="s" data-id="${definition}">[12]</span>`);
            await submit([...Array.from(old.children, element => ({action: "delete", id: element.dataset.nodeId})),
                {action: "insert", id: definition, parentID: id, data: paragraph(definition, "[^12]: 内容")},
                {action: "insert", id: body, parentID: id, nextID: definition, data: styled}]);
            const options = {format, blockLabel, renumber: true, superscript: true, definitionFormat: "list"};
            const after = await cycle(id, options);
            const snapshot = model.buildDocumentSnapshot(id, after);
            assert.equal(snapshot.definitionFormat, format === "block" ? "list" : "literal");
            assert.equal(snapshot.references.length, 2);
            assert.equal(snapshot.notes.some(note => note.missing), false);
            const source = snapshot.blocks.find(block => block.dataset.nodeId === body);
            const markers = Array.from(source.querySelectorAll('[data-type~="sup"]'));
            assert.equal(markers.length, 2);
            assert.equal(markers[0].matches('[data-type~="strong"]'), true);
            assert.equal(markers[0].style.color, "red");
            assert.equal(markers[1].matches('[data-type~="em"]'), true);
            assert.equal(snapshot.references.filter(r => r.kind === "block").length, format === "block" ? 2 : format === "keep" ? 1 : 0);
            assert.equal(snapshot.staleReferenceCount, 0, "native caret padding does not make the number stale");
            if (format !== "keep") assert.deepEqual(Array.from(model.auditFootnoteFormat(snapshot, {...options,
                definitionFormat: snapshot.definitionFormat})), [], "format audit agrees with persisted markers");
            for (const marker of markers) assert.equal(marker.textContent.replace(/^\u2060(?=\[)/, ""),
                marker.matches('[data-type~="block-ref"]') && blockLabel === "brackets" ? "[1]" : "[^1]");
            await cycle(id, {format: format === "text" ? "block" : "text", renumber: false,
                definitionFormat: format === "text" ? "list" : "literal"});
            console.log(`Kernel native styles/targets/undo/redo passed: ${format}, ${blockLabel}`);
        }

        referenceAPI = (url, body) => requestAPI(url.replace("/api/", ""), body, true);
        const references = load("block-references");
        const sourceDoc = await api("filetree/createDocWithMd", {notebook, path: "/ordinary-refs", markdown: "占位"});
        const targetDoc = await api("filetree/createDocWithMd", {notebook, path: "/ordinary-targets", markdown: "占位"});
        const source = nodeID(), local = nodeID(), external = nodeID(), note = nodeID();
        const insert = (id, parentID, text) => ({action: "insert", id, parentID, data: paragraph(id, text)});
        await submit([insert(local, sourceDoc, "块引原目标"), insert(external, targetDoc, "本次块引的新目标与正文"),
            insert(note, targetDoc, "[^1]: 跨文档脚注")]);
        await submit([insert(source, sourceDoc, ref(local, "重复") + " 正文 " + ref(local, "重复")
            + " " + ref(note, "自定义脚注文字"))]);
        const readRefs = async () => references.readBlockReferences(model.buildDocumentSnapshot(sourceDoc, await read(sourceDoc)));
        const found = await readRefs();
        assert.equal(found.length, 2);
        const selection = found[1];
        let keywordMatch;
        for (let attempt = 0; attempt < 30 && !keywordMatch; attempt++) {
            const searchResults = await references.searchBlockReferenceTargets("本次块引的新目标", selection, notebook);
            keywordMatch = searchResults.find((item) => item.id === external && item.path);
            if (!keywordMatch) await new Promise((resolve) => setTimeout(resolve, 200));
        }
        assert.ok(keywordMatch, "new target becomes visible to the full-text search index");
        const pasted = await references.searchBlockReferenceTargets(`siyuan://blocks/${external}`, selection, notebook);
        assert.equal(pasted[0]?.id, external);
        const dynamicText = await references.readBlockReferenceText(external);
        assert.match(dynamicText, /本次块引的新目标/);
        const edit = references.prepareBlockReferenceEdit(selection, selection, {targetId: external, mode: "d", anchor: ""}, dynamicText);
        await submit(edit.forward, edit.undo);
        const afterEdit = await readRefs();
        assert.deepEqual(Array.from(afterEdit, (item) => [item.targetId, item.mode]), [[local, "s"], [external, "d"]]);
        await submit(edit.undo, edit.forward);
        assert.deepEqual(Array.from(await readRefs(), (item) => [item.targetId, item.mode]), [[local, "s"], [local, "s"]]);
        await submit(edit.forward, edit.undo);
        assert.equal((await readRefs())[1].targetId, external);
        await submit([{action: "delete", id: local}]);
        const broken = await readRefs();
        assert.equal(broken[0].missing, true);
        const repair = references.prepareBlockReferenceEdit(broken[0], broken[0], {targetId: external, mode: "s", anchor: broken[0].anchor});
        await submit(repair.forward, repair.undo);
        assert.equal((await readRefs())[0].missing, false);
        console.log("Kernel ordinary references passed: cross-document exclusion, keyword and link lookup, single-occurrence change, undo, redo and broken-target repair.");
    } catch (error) {
        fs.writeFileSync(path.join(dir, "kernel.log"), logs); throw error;
    } finally {kernel.kill();}
})().catch(error => {console.error(error); process.exitCode = 1;});
