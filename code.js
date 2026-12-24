"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
const DEFAULT_W = 440;
const DEFAULT_H = 640;
const MIN_W = 360;
const MIN_H = 360; // shorter than the results layout, which scrolls below ~500px
const UI_SIZE_KEY = "uiSize_v2";
// Show the plugin window
figma.showUI(__html__, { width: DEFAULT_W, height: DEFAULT_H, title: "Systemic Auditor" });
// Restore last window size (if available)
(() => __awaiter(void 0, void 0, void 0, function* () {
    let saved = yield figma.clientStorage.getAsync(UI_SIZE_KEY);
    if (!saved) {
        // Up to v10 the window resized itself to fit the list and that height was saved (up to 1800px).
        // Only the width was ever the user's choice, so keep that and start from the default height.
        const old = yield figma.clientStorage.getAsync("uiSize");
        if (old && typeof old.width === "number")
            saved = { width: old.width, height: DEFAULT_H };
    }
    if (saved && typeof saved.width === "number" && typeof saved.height === "number") {
        const width = Math.max(MIN_W, Math.round(saved.width));
        const height = Math.max(MIN_H, Math.round(saved.height));
        figma.ui.resize(width, height);
    }
}))();
const SCANNER_OPTIONS_STORAGE_KEY = "systemic_scanner_options_v1";
function stringifyMessage(value) {
    if (typeof value === "string")
        return value;
    if (value instanceof Error && value.message)
        return value.message;
    if (value == null)
        return "";
    const seen = new WeakSet();
    try {
        return JSON.stringify(value, (_key, val) => {
            if (val && typeof val === "object") {
                if (seen.has(val))
                    return "[Circular]";
                seen.add(val);
            }
            return val;
        });
    }
    catch (_a) {
        return String(value);
    }
}
function createVariableSource(type) {
    return {
        type, library: new Map(), loaded: false, loading: false, lastAttempt: 0, importErrors: 0,
        libraryPromise: null, local: null, localPromise: null,
    };
}
const colorVariables = createVariableSource("COLOR");
const numberVariables = createVariableSource("FLOAT");
const LOCAL_VARS_CACHE_TTL_MS = 5000;
let libraryCollectionsCount = 0;
function loadLibraryVariables(varsApi_1, source_1) {
    return __awaiter(this, arguments, void 0, function* (varsApi, source, force = false) {
        if (!figma.teamLibrary || typeof figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync !== "function") {
            return [];
        }
        if (!varsApi || typeof varsApi.importVariableByKeyAsync !== "function") {
            return [];
        }
        // A load is already running: share it instead of importing the same variables twice.
        if (source.libraryPromise)
            return source.libraryPromise;
        const now = Date.now();
        if (!force && source.loaded) {
            return Array.from(source.library.values());
        }
        if (!force && source.library.size === 0 && now - source.lastAttempt < 5000) {
            return [];
        }
        source.lastAttempt = now;
        source.libraryPromise = (() => __awaiter(this, void 0, void 0, function* () {
            try {
                return yield importLibraryVariables(varsApi, source);
            }
            finally {
                source.libraryPromise = null;
            }
        }))();
        return source.libraryPromise;
    });
}
// Imported in parallel: one at a time, 40 variables took 7.5 s in a real file; together, 0.4 s.
// In batches, so a library with thousands of variables doesn't start thousands of requests at once.
const LIBRARY_IMPORT_BATCH = 40;
function importLibraryVariables(varsApi, source) {
    return __awaiter(this, void 0, void 0, function* () {
        source.loading = true;
        try {
            const collections = yield figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync();
            libraryCollectionsCount = collections.length;
            const lists = yield Promise.all(collections.map((c) => figma.teamLibrary.getVariablesInLibraryCollectionAsync(c.key).catch(() => {
                source.importErrors += 1;
                return [];
            })));
            const keys = [];
            for (const list of lists) {
                for (const variable of list) {
                    if (variable.resolvedType !== source.type)
                        continue;
                    if (source.library.has(variable.key))
                        continue;
                    // Scopes are only known after importing, but a font size is never a gap or a radius.
                    if (source.type === "FLOAT" && !nameFitsNumberUse(variable.name, "GAP") && !nameFitsNumberUse(variable.name, "CORNER_RADIUS"))
                        continue;
                    keys.push(variable.key);
                }
            }
            for (let i = 0; i < keys.length; i += LIBRARY_IMPORT_BATCH) {
                const batch = keys.slice(i, i + LIBRARY_IMPORT_BATCH);
                const imported = yield Promise.all(batch.map((key) => importLibraryVariable(varsApi, source, key)));
                // Stored in the library's own order, whichever request finished first.
                imported.forEach((variable, n) => {
                    if (variable)
                        source.library.set(batch[n], variable);
                });
            }
        }
        finally {
            source.loaded = source.library.size > 0;
            source.loading = false;
        }
        return Array.from(source.library.values());
    });
}
function importLibraryVariable(varsApi, source, key) {
    return __awaiter(this, void 0, void 0, function* () {
        try {
            const imported = yield varsApi.importVariableByKeyAsync(key);
            if (!imported)
                return null;
            try {
                return (yield varsApi.getVariableByIdAsync(imported.id)) || imported;
            }
            catch (_a) {
                return imported;
            }
        }
        catch (_b) {
            source.importErrors += 1;
            return null;
        }
    });
}
let autofixCancelRequested = false;
let scanCancelRequested = false;
// Ignore-list: stored on each node itself (travels with the file, visible to teammates),
// not in clientStorage (which is per-device). Keyed "<ISSUE_TYPE>", one pluginData entry per type.
function ignoreDataKey(issueType) {
    return `systemic:ignore:${issueType}`;
}
function isIssueIgnored(node, issueType) {
    try {
        return node.getPluginData(ignoreDataKey(issueType)) === "1";
    }
    catch (_a) {
        return false;
    }
}
// Variable id + mode id -> resolved color. Cleared at the start of every scan.
const variableColorCache = new Map();
let autofixRunning = false;
const TOKEN_ISSUE_TYPES = ["HARDCODED_SPACING", "HARDCODED_RADIUS", "UNSTYLED_EFFECT"];
const ISSUE_TYPES = ["ROGUE_FILL", "ROGUE_STROKE", "UNSTYLED_TEXT", "DETACHED_INSTANCE", ...TOKEN_ISSUE_TYPES];
function isTokenIssueType(value) {
    return TOKEN_ISSUE_TYPES.indexOf(value) >= 0;
}
function isIssueType(value) {
    return ISSUE_TYPES.indexOf(value) >= 0;
}
let lastAuditOptions = null;
let lastAuditSelectionIds = [];
let lastAuditPageId = ""; // set when the whole page was scanned, so layers added since are part of it too
function isMixed(value) {
    return value === figma.mixed;
}
function findAllNodes(root) {
    return "findAll" in root ? root.findAll(() => true) : [];
}
function getNodePath(node) {
    const parts = [];
    let current = node;
    while (current && current.type !== "PAGE" && current.type !== "DOCUMENT") {
        parts.unshift(current.name || current.type);
        current = current.parent;
    }
    if (parts.length > 4)
        return "… / " + parts.slice(-4).join(" / ");
    return parts.join(" / ");
}
function hasChildren(node) {
    return "children" in node;
}
// Kits put a documentation banner or notes straight on a section, next to the real screens
// (Material 3's "Header" instance, for example). Those aren't product UI.
const DOC_LAYER_NAME = /^(header|documentation|docs?|notes?|annotations?|description|readme|cover|legend|instructions?)\b/i;
function isDocumentationLayer(node) {
    if (!node.parent || node.parent.type !== "SECTION")
        return false;
    if (node.type === "COMPONENT" || node.type === "COMPONENT_SET")
        return false;
    return DOC_LAYER_NAME.test(node.name || "");
}
// skip() is only consulted below the selection: a layer the user selected directly is always scanned.
function collectNodes(start, scanChildren, skip) {
    const out = [];
    const visit = (n) => {
        out.push(n);
        if (scanChildren && hasChildren(n)) {
            for (const child of n.children) {
                if (skip && skip(child))
                    continue;
                visit(child);
            }
        }
    };
    for (const n of start)
        visit(n);
    return out;
}
// Slots (Figma's slots feature) carry detachedInfo but are intentional component architecture, not
// a detached instance. Compared as a string: older clients' typings don't know the "SLOT" type.
function isSlotNode(node) {
    return node.type === "SLOT";
}
function isDetachedInstanceLike(node) {
    if (isSlotNode(node))
        return false;
    return node.detachedInfo != null;
}
function canCheckDetachedInfo(node) {
    return node.detachedInfo !== undefined;
}
const detachedSourceCache = new Map();
function detachedSourceKey(info) {
    return info.type === "local" ? `local:${info.componentId}` : `lib:${info.componentKey}`;
}
// The component a frame was detached from, and whether it can still be reached from this file.
// A library that isn't published or enabled here makes importComponentByKeyAsync throw; the label
// is then left empty and runAudit names the group from its frames instead.
function getDetachedSource(info) {
    return __awaiter(this, void 0, void 0, function* () {
        const key = detachedSourceKey(info);
        const cached = detachedSourceCache.get(key);
        if (cached)
            return cached;
        let source = { key, label: "", available: false };
        try {
            const comp = info.type === "local"
                ? yield figma.getNodeByIdAsync(info.componentId)
                : yield figma.importComponentByKeyAsync(info.componentKey);
            if (comp && "name" in comp) {
                const inSet = comp.type === "COMPONENT" && comp.parent && comp.parent.type === "COMPONENT_SET";
                const label = (inSet && comp.parent ? comp.parent.name : "") || comp.name || "Component";
                source = { key, label, available: comp.type === "COMPONENT" || comp.type === "COMPONENT_SET" };
            }
        }
        catch (_a) {
            // unreachable source: keep available:false
        }
        detachedSourceCache.set(key, source);
        return source;
    });
}
// "Card 01", "Card 02", "Card" → "Card": the most common frame name with a trailing number removed.
function commonFrameName(names) {
    const counts = new Map();
    let best = "";
    let bestCount = 0;
    for (const raw of names) {
        const base = (raw || "").replace(/[\s_-]*\d+$/, "").trim() || raw || "Frame";
        const n = (counts.get(base) || 0) + 1;
        counts.set(base, n);
        if (n > bestCount) {
            best = base;
            bestCount = n;
        }
    }
    return best || "Frame";
}
function createInstanceFromDetachedInfo(info) {
    return __awaiter(this, void 0, void 0, function* () {
        try {
            if (info.type === "local") {
                const comp = yield figma.getNodeByIdAsync(info.componentId);
                if (!comp)
                    return null;
                if (comp.type === "COMPONENT") {
                    return comp.createInstance();
                }
                if (comp.type === "COMPONENT_SET") {
                    return comp.defaultVariant.createInstance();
                }
                return null;
            }
            if (info.type === "library") {
                const comp = yield figma.importComponentByKeyAsync(info.componentKey);
                if (!comp)
                    return null;
                return comp.createInstance();
            }
        }
        catch (_a) {
            return null;
        }
        return null;
    });
}
function buildNodePath(node, root) {
    const parts = [];
    let current = node;
    while (current && current.id !== root.id && current.type !== "PAGE" && current.type !== "DOCUMENT") {
        let indexSuffix = "";
        if (current.parent && "children" in current.parent) {
            const siblings = current.parent.children;
            const idx = siblings.indexOf(current);
            if (idx >= 0)
                indexSuffix = `#${idx}`;
        }
        parts.unshift(`${current.name || "unnamed"}${indexSuffix}`);
        current = current.parent;
    }
    return parts.join(" > ");
}
// Order matters when writing back: sizing/constraints before the auto-layout block, which
// (for the root) is separated by the resize call.
const LAYOUT_PRE_PROPS = [
    ["layoutAlign", "truthy"],
    ["layoutGrow", "number"],
    ["layoutSizingHorizontal", "truthy"],
    ["layoutSizingVertical", "truthy"],
    ["constraints", "truthy"],
];
const LAYOUT_POST_PROPS = [
    ["layoutMode", "truthy"],
    ["primaryAxisAlignItems", "truthy"],
    ["counterAxisAlignItems", "truthy"],
    ["primaryAxisSizingMode", "truthy"],
    ["counterAxisSizingMode", "truthy"],
    ["itemSpacing", "number"],
    ["paddingLeft", "number"],
    ["paddingRight", "number"],
    ["paddingTop", "number"],
    ["paddingBottom", "number"],
    ["layoutWrap", "truthy"],
];
const VISUAL_PROPS = [
    ["fills", "paints"],
    ["strokes", "paints"],
    ["effects", "paints"],
    ["visible", "boolean"],
    ["opacity", "number"],
    ["cornerRadius", "number"],
    ["topLeftRadius", "number"],
    ["topRightRadius", "number"],
    ["bottomLeftRadius", "number"],
    ["bottomRightRadius", "number"],
];
function captureProps(node, override, specs) {
    const src = node;
    const dst = override;
    for (const [key] of specs) {
        if (!(key in node))
            continue;
        // cornerRadius is figma.mixed when the corners differ; the per-corner props carry that case.
        if (key === "cornerRadius" && isMixed(src[key]))
            continue;
        dst[key] = src[key];
    }
}
// Whether writing `stored` would change nothing you can see. Colors are compared rounded, since
// a typed hex and a variable's value differ in the last decimals. Paints or effects that carry
// their own variables only count as the same when those are the same too.
function isSameValue(current, stored) {
    if (typeof stored !== "object" || stored === null)
        return current === stored;
    const plain = (value, withVariables) => JSON.stringify(value, (key, v) => key === "boundVariables" && !withVariables ? undefined : typeof v === "number" ? Math.round(v * 1000) / 1000 : v);
    const hasVariables = /"boundVariables":\{"/.test(plain(stored, true) || "");
    return plain(current, hasVariables) === plain(stored, hasVariables);
}
function applyProps(node, override, specs) {
    const target = node;
    const stored = override;
    for (const [key, kind] of specs) {
        if (!(key in node))
            continue;
        const value = stored[key];
        const valid = kind === "number" ? typeof value === "number" : kind === "boolean" ? typeof value === "boolean" : !!value;
        if (!valid)
            continue;
        // Writing a value the component already has would only disconnect its variable or style.
        if (isSameValue(target[key], value))
            continue;
        try {
            target[key] = kind === "paints" ? value.slice() : value;
        }
        catch (_a) {
            /* ignore */
        }
    }
}
// Fills/strokes/effects/corner-radius/visible/opacity: shared between the root node and every
// descendant, so a detached relink also restores an instance's own paint/effect/radius tweaks,
// not just its layout and text. All synchronous — no font loading or async API involved.
function captureVisualOverride(node, override) {
    captureProps(node, override, VISUAL_PROPS);
}
function applyVisualOverride(node, override) {
    applyProps(node, override, VISUAL_PROPS);
}
function resizeNode(node, width, height) {
    const r = node;
    if (typeof r.resizeWithoutConstraints === "function")
        r.resizeWithoutConstraints(width, height);
    else if (typeof r.resize === "function")
        r.resize(width, height);
}
function collectInstanceOverrides(root) {
    return __awaiter(this, void 0, void 0, function* () {
        const map = new Map();
        const rootOverride = {};
        captureProps(root, rootOverride, LAYOUT_PRE_PROPS);
        if ("width" in root)
            rootOverride.width = root.width;
        if ("height" in root)
            rootOverride.height = root.height;
        captureProps(root, rootOverride, LAYOUT_POST_PROPS);
        captureVisualOverride(root, rootOverride);
        if (Object.keys(rootOverride).length > 0) {
            map.set("__root__", rootOverride);
        }
        const nodes = findAllNodes(root);
        for (const node of nodes) {
            const path = buildNodePath(node, root);
            if (!path)
                continue;
            const override = {};
            if (node.type === "TEXT") {
                const textNode = node;
                override.text = textNode.characters;
                override.textAlignHorizontal = textNode.textAlignHorizontal;
                override.textAlignVertical = textNode.textAlignVertical;
                override.textAutoResize = textNode.textAutoResize;
            }
            if (node.type === "INSTANCE") {
                // Best-effort: a nested instance (unrelated to the outer detach) may have been swapped to
                // a different component. mainComponent is write-only under dynamic-page — read via the async getter.
                try {
                    const main = yield node.getMainComponentAsync();
                    if (main)
                        override.mainComponentId = main.id;
                }
                catch (_a) {
                    /* ignore */
                }
            }
            captureProps(node, override, LAYOUT_PRE_PROPS);
            captureProps(node, override, LAYOUT_POST_PROPS);
            captureVisualOverride(node, override);
            if (Object.keys(override).length > 0) {
                map.set(path, override);
            }
        }
        return map;
    });
}
function loadTextNodeFonts(node) {
    return __awaiter(this, void 0, void 0, function* () {
        try {
            if (node.fontName !== figma.mixed) {
                yield figma.loadFontAsync(node.fontName);
                return;
            }
            const fontNames = node.getRangeAllFontNames(0, node.characters.length);
            for (const fontName of fontNames) {
                yield figma.loadFontAsync(fontName);
            }
        }
        catch (_a) {
            // ignore font load errors; we'll skip applying text if loading fails
        }
    });
}
function applyInstanceOverridesToInstance(instance, overrides) {
    return __awaiter(this, void 0, void 0, function* () {
        if (!overrides.size)
            return;
        const rootOverride = overrides.get("__root__");
        if (rootOverride) {
            applyProps(instance, rootOverride, LAYOUT_PRE_PROPS);
            if (typeof rootOverride.width === "number" && typeof rootOverride.height === "number") {
                try {
                    resizeNode(instance, rootOverride.width, rootOverride.height);
                }
                catch (_a) {
                    // ignore resize errors on auto-layout instances
                }
            }
            applyProps(instance, rootOverride, LAYOUT_POST_PROPS);
            applyVisualOverride(instance, rootOverride);
        }
        const nodes = findAllNodes(instance);
        for (const node of nodes) {
            const path = buildNodePath(node, instance);
            if (!path || !overrides.has(path))
                continue;
            const override = overrides.get(path);
            if (!override)
                continue;
            if (node.type === "TEXT") {
                const textNode = node;
                if (typeof override.text === "string" && textNode.characters !== override.text) {
                    yield loadTextNodeFonts(textNode);
                    try {
                        textNode.characters = override.text;
                    }
                    catch (_b) {
                        // ignore if fonts failed to load or text is read-only
                    }
                }
                if (override.textAlignHorizontal) {
                    try {
                        textNode.textAlignHorizontal = override.textAlignHorizontal;
                    }
                    catch ( /* ignore */_c) { /* ignore */ }
                }
                if (override.textAlignVertical) {
                    try {
                        textNode.textAlignVertical = override.textAlignVertical;
                    }
                    catch ( /* ignore */_d) { /* ignore */ }
                }
                if (override.textAutoResize) {
                    try {
                        textNode.textAutoResize = override.textAutoResize;
                    }
                    catch ( /* ignore */_f) { /* ignore */ }
                }
            }
            applyProps(node, override, LAYOUT_PRE_PROPS);
            applyProps(node, override, LAYOUT_POST_PROPS);
            applyVisualOverride(node, override);
            if (node.type === "INSTANCE" && override.mainComponentId) {
                // Best-effort nested instance-swap replay: only touch it if the fresh instance's
                // corresponding node actually resolved to a different component than before.
                try {
                    const inst = node;
                    const current = yield inst.getMainComponentAsync();
                    if (!current || current.id !== override.mainComponentId) {
                        const target = yield figma.getNodeByIdAsync(override.mainComponentId);
                        if (target && target.type === "COMPONENT") {
                            inst.swapComponent(target);
                        }
                    }
                }
                catch (_g) {
                    /* ignore — not critical, layout/text/paint overrides above already applied */
                }
            }
        }
    });
}
// lists: the instances of each component, shared by the fixes of one run.
function applyAutofixItem(item_1) {
    return __awaiter(this, arguments, void 0, function* (item, lists = new Map()) {
        const id = String(item.id || "");
        if (!id)
            return { ok: false, error: "Missing node id." };
        const node = yield figma.getNodeByIdAsync(id);
        if (!node || !("id" in node))
            return { ok: false, error: "Node not found." };
        return keepingInstanceValues(node, item.issueType, lists, () => applyFix(node, item));
    });
}
function applyFix(node, item) {
    return __awaiter(this, void 0, void 0, function* () {
        var _a, _b, _c, _d;
        if (item.issueType === "DETACHED_INSTANCE" || item.kind === "detached") {
            const info = (_a = node.detachedInfo) !== null && _a !== void 0 ? _a : null;
            if (!info)
                return { ok: false, error: "Node is not detached." };
            const overrides = yield collectInstanceOverrides(node);
            const instance = yield createInstanceFromDetachedInfo(info);
            if (!instance)
                return { ok: false, error: "Component not found or unavailable." };
            try {
                const parent = node.parent;
                if (parent && "insertChild" in parent) {
                    const idx = parent.children.indexOf(node);
                    parent.insertChild(Math.max(0, idx), instance);
                }
                else {
                    figma.currentPage.appendChild(instance);
                }
                instance.name = node.name;
                instance.x = node.x;
                instance.y = node.y;
                const original = node;
                if ("rotation" in instance)
                    instance.rotation = original.rotation || 0;
                if ("opacity" in instance)
                    instance.opacity = (_b = original.opacity) !== null && _b !== void 0 ? _b : 1;
                if ("visible" in instance)
                    instance.visible = (_c = original.visible) !== null && _c !== void 0 ? _c : true;
                if ("locked" in instance)
                    instance.locked = (_d = original.locked) !== null && _d !== void 0 ? _d : false;
                if (typeof original.width === "number" && typeof original.height === "number") {
                    resizeNode(instance, original.width, original.height);
                }
                yield applyInstanceOverridesToInstance(instance, overrides);
            }
            catch (e) {
                // Roll back: never leave a second instance next to the untouched original.
                try {
                    instance.remove();
                }
                catch (_f) {
                    /* already removed */
                }
                return { ok: false, error: stringifyMessage(e) || "Relink failed." };
            }
            node.remove();
            return { ok: true };
        }
        if (isTokenIssueType(item.issueType)) {
            return applyTokenBindings(node, item.issueType, item.bindings || []);
        }
        if (item.issueType === "UNSTYLED_TEXT" || item.kind === "text") {
            if (node.type !== "TEXT")
                return { ok: false, error: "Unsupported node." };
            let candidateId = item.candidateId || "";
            if (!candidateId) {
                if (isMixedTextProps(node)) {
                    return { ok: false, error: "Mixed text styles." };
                }
                const { recommendedId } = yield findTextCandidates(node);
                candidateId = recommendedId || "";
                if (!candidateId)
                    return { ok: false, error: "No high-confidence match." };
            }
            if (!candidateId || !candidateId.startsWith("textstyle:")) {
                return { ok: false, error: "Text style not found." };
            }
            const styleId = candidateId.replace("textstyle:", "");
            const style = yield figma.getStyleByIdAsync(styleId);
            if (!style || style.type !== "TEXT")
                return { ok: false, error: "Text style not found." };
            yield figma.loadFontAsync(style.fontName);
            yield node.setTextStyleIdAsync(styleId);
            return { ok: true };
        }
        let candidateId = item.candidateId || "";
        const kind = item.kind === "stroke" ? "strokes" : "fills";
        if (!candidateId) {
            const color = getSolidPaintColor(node, kind);
            if (!color)
                return { ok: false, error: "No paint to match." };
            const { recommendedId } = yield findColorCandidates(color, node, kind);
            candidateId = recommendedId || "";
        }
        if (!candidateId)
            return { ok: false, error: "No high-confidence match." };
        if (candidateId.startsWith("style:")) {
            const styleId = candidateId.replace("style:", "");
            // documentAccess is "dynamic-page": the sync fillStyleId/strokeStyleId setters throw.
            const styleHolder = node;
            if (kind === "fills" && styleHolder.setFillStyleIdAsync) {
                yield styleHolder.setFillStyleIdAsync(styleId);
            }
            else if (kind === "strokes" && styleHolder.setStrokeStyleIdAsync) {
                yield styleHolder.setStrokeStyleIdAsync(styleId);
            }
            else {
                return { ok: false, error: "Unsupported node." };
            }
            return { ok: true };
        }
        const variable = yield figma.variables.getVariableByIdAsync(candidateId);
        if (!variable)
            return { ok: false, error: "Variable not found." };
        const paintHolder = node;
        const paints = paintHolder[kind];
        if (!paints || paints === figma.mixed || !Array.isArray(paints) || paints.length === 0) {
            return { ok: false, error: "No paint to bind." };
        }
        const next = paints.slice();
        const idx = next.findIndex((p) => p && p.type === "SOLID" && p.visible !== false);
        const paintIndex = idx >= 0 ? idx : 0;
        const paint = next[paintIndex];
        if (!paint || paint.type !== "SOLID")
            return { ok: false, error: "Unsupported paint type." };
        next[paintIndex] = figma.variables.setBoundVariableForPaint(paint, "color", variable);
        paintHolder[kind] = next;
        return { ok: true };
    });
}
let textStyleCache = null;
function collectTextStyleIdsFromPage(page) {
    return __awaiter(this, void 0, void 0, function* () {
        const ids = new Set();
        const stack = [...page.children];
        while (stack.length) {
            const node = stack.pop();
            if (!node)
                continue;
            if (node.type === "TEXT") {
                const textNode = node;
                const styleId = textNode.textStyleId;
                if (typeof styleId === "string" && styleId) {
                    ids.add(styleId);
                }
                else if (isMixed(styleId) && textNode.characters && textNode.characters.length > 0) {
                    const segments = textNode.getStyledTextSegments(["fontName"]);
                    for (const seg of segments) {
                        const segStyleId = textNode.getRangeTextStyleId(seg.start, seg.end);
                        if (typeof segStyleId === "string" && segStyleId)
                            ids.add(segStyleId);
                    }
                }
            }
            if (hasChildren(node)) {
                for (const child of node.children)
                    stack.push(child);
            }
        }
        return ids;
    });
}
function getTextStylesForMatching() {
    return __awaiter(this, void 0, void 0, function* () {
        const page = figma.currentPage;
        if (textStyleCache && textStyleCache.pageId === page.id) {
            return textStyleCache.styles;
        }
        const locals = yield figma.getLocalTextStylesAsync();
        const styleById = new Map();
        for (const style of locals)
            styleById.set(style.id, style);
        const ids = yield collectTextStyleIdsFromPage(page);
        for (const id of ids) {
            if (styleById.has(id))
                continue;
            try {
                const style = yield figma.getStyleByIdAsync(id);
                if (style && style.type === "TEXT") {
                    styleById.set(style.id, style);
                }
            }
            catch (_a) {
                // ignore missing styles (e.g., removed library)
            }
        }
        const styles = Array.from(styleById.values());
        textStyleCache = { pageId: page.id, styles };
        return styles;
    });
}
// Any truthy entry in a boundVariables map (color, opacity, gradient-stop fields, ...) counts.
function hasTruthyBinding(bindings) {
    if (!bindings || typeof bindings !== "object")
        return false;
    const map = bindings;
    return Object.keys(map).some((k) => !!map[k]);
}
function hasBoundPaintVariable(node, kind) {
    const holder = node;
    // Node-level bindings
    const bv = holder.boundVariables;
    if (bv && bv[kind])
        return true;
    // Paint-level bindings
    if (kind in node) {
        const paints = holder[kind];
        if (!isMixed(paints) && Array.isArray(paints)) {
            for (const paint of paints) {
                const p = paint;
                if (hasTruthyBinding(p === null || p === void 0 ? void 0 : p.boundVariables))
                    return true;
                const stops = p === null || p === void 0 ? void 0 : p.gradientStops;
                if (Array.isArray(stops)) {
                    for (const stop of stops) {
                        if (hasTruthyBinding(stop === null || stop === void 0 ? void 0 : stop.boundVariables))
                            return true;
                    }
                }
            }
        }
    }
    return false;
}
// Figma draws this dashed violet border around every component set by default. It's editor chrome
// that never ships, so it isn't a hardcoded stroke. Matched on the color, not the dash, so a set
// whose border was restyled to anything else is still audited.
const COMPONENT_SET_BORDER = { r: 151 / 255, g: 71 / 255, b: 255 / 255 };
function isComponentSetChromeStroke(node, visibleStrokes) {
    if (node.type !== "COMPONENT_SET")
        return false;
    const near = (a, b) => Math.abs(a - b) < 0.01;
    return visibleStrokes.every((p) => {
        var _a;
        return p.type === "SOLID" &&
            near(p.color.r, COMPONENT_SET_BORDER.r) &&
            near(p.color.g, COMPONENT_SET_BORDER.g) &&
            near(p.color.b, COMPONENT_SET_BORDER.b) &&
            ((_a = p.opacity) !== null && _a !== void 0 ? _a : 1) > 0.99;
    });
}
// Variables can't store gradients, so a paint list that is only gradients (plus images) has
// nothing to bind to: that's a limit of tokens, not drift. Reported as an informational count.
function isGradientOnlyPaint(node, kind) {
    const paints = node[kind];
    if (!paints || isMixed(paints) || !Array.isArray(paints))
        return false;
    const visible = paints.filter((p) => { var _a; return ((_a = p.visible) !== null && _a !== void 0 ? _a : true) === true && p.type !== "IMAGE"; });
    return visible.length > 0 && visible.every((p) => p.type.indexOf("GRADIENT") === 0);
}
// A gradient that would have been a rogue paint if variables could hold it: counted, not flagged.
function isUntokenizedGradient(node, kind) {
    if (isCanvasOrganizer(node) || !isGradientOnlyPaint(node, kind))
        return false;
    if (hasBoundPaintVariable(node, kind))
        return false;
    const holder = node;
    const styleId = kind === "fills" ? holder.fillStyleId : holder.strokeStyleId;
    return !styleId || isMixed(styleId);
}
// Sections organize the canvas; their own fill and stroke are not product UI. Their children are
// still collected and audited normally.
function isCanvasOrganizer(node) {
    return node.type === "SECTION";
}
function hasRogueFill(node) {
    if (!("fills" in node))
        return false;
    if (isCanvasOrganizer(node))
        return false;
    const paintHolder = node;
    const fills = paintHolder.fills;
    if (isMixed(fills) || !Array.isArray(fills) || fills.length === 0)
        return false;
    const fillStyleId = paintHolder.fillStyleId;
    const visibleFills = fills.filter((p) => { var _a; return ((_a = p.visible) !== null && _a !== void 0 ? _a : true) === true; });
    if (visibleFills.length === 0)
        return false;
    // If all visible fills are IMAGE, consider OK
    const hasNonImageVisibleFill = visibleFills.some((p) => p.type !== "IMAGE");
    if (!hasNonImageVisibleFill)
        return false;
    if (isGradientOnlyPaint(node, "fills"))
        return false;
    // Variable-bound paints are OK
    if (hasBoundPaintVariable(node, "fills"))
        return false;
    return !fillStyleId || fillStyleId === "" || isMixed(fillStyleId);
}
function hasRogueStroke(node) {
    if (!("strokes" in node))
        return false;
    if (isCanvasOrganizer(node))
        return false;
    const paintHolder = node;
    const strokes = paintHolder.strokes;
    if (isMixed(strokes) || !Array.isArray(strokes) || strokes.length === 0)
        return false;
    const strokeStyleId = paintHolder.strokeStyleId;
    const visibleStrokes = strokes.filter((p) => { var _a; return ((_a = p.visible) !== null && _a !== void 0 ? _a : true) === true; });
    if (visibleStrokes.length === 0)
        return false;
    // If all visible strokes are IMAGE, consider OK
    const hasNonImageVisibleStroke = visibleStrokes.some((p) => p.type !== "IMAGE");
    if (!hasNonImageVisibleStroke)
        return false;
    if (isComponentSetChromeStroke(node, visibleStrokes))
        return false;
    if (isGradientOnlyPaint(node, "strokes"))
        return false;
    // Variable-bound paints are OK
    if (hasBoundPaintVariable(node, "strokes"))
        return false;
    return !strokeStyleId || strokeStyleId === "" || isMixed(strokeStyleId);
}
// ---------- Hardcoded spacing, radius and effects ----------
const TOKEN_KIND_TYPES = {
    spacing: "HARDCODED_SPACING",
    radius: "HARDCODED_RADIUS",
    effect: "UNSTYLED_EFFECT",
};
// Options saved before these checks existed don't mention them: on unless explicitly off.
function isTokenCheckOn(options, type) {
    if (type === "HARDCODED_SPACING")
        return options.checkSpacing !== false;
    if (type === "HARDCODED_RADIUS")
        return options.checkRadius !== false;
    return options.checkEffects !== false;
}
const PADDING_FIELDS = ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"];
const RADIUS_FIELDS = ["topLeftRadius", "topRightRadius", "bottomRightRadius", "bottomLeftRadius"];
// The gaps that have an effect: "Auto" spacing (space between) ignores the number, and so does a
// frame with a single child. New auto-layout frames start with a gap of 10, so that would be noise.
function activeGapFields(layout) {
    if (layout.layoutMode === "GRID") {
        const fields = [];
        if (Number(layout.gridRowCount || 0) > 1)
            fields.push("gridRowGap");
        if (Number(layout.gridColumnCount || 0) > 1)
            fields.push("gridColumnGap");
        return fields;
    }
    const inFlow = (layout.children || []).filter((c) => c.layoutPositioning !== "ABSOLUTE").length;
    if (inFlow < 2)
        return [];
    const fields = [];
    if (layout.primaryAxisAlignItems !== "SPACE_BETWEEN")
        fields.push("itemSpacing");
    if (layout.layoutWrap === "WRAP" && layout.counterAxisAlignContent !== "SPACE_BETWEEN")
        fields.push("counterAxisSpacing");
    return fields;
}
// Fields of a check that hold a number typed by hand. 0 is the default, not a decision, and a
// negative gap is an overlap, so only positive values count.
function hardcodedNumbers(node, type) {
    const out = {};
    // The frame around a set of variants organizes the canvas; it never ships.
    if (isCanvasOrganizer(node) || node.type === "COMPONENT_SET")
        return out;
    const layout = node;
    let fields = [];
    if (type === "HARDCODED_SPACING" && layout.layoutMode && layout.layoutMode !== "NONE") {
        fields = [...activeGapFields(layout), ...PADDING_FIELDS];
    }
    else if (type === "HARDCODED_RADIUS" && "topLeftRadius" in node) {
        fields = RADIUS_FIELDS;
    }
    const bound = layout.boundVariables || {};
    for (const field of fields) {
        const value = layout[field];
        if (typeof value === "number" && value > 0 && !bound[field])
            out[field] = value;
    }
    return out;
}
function visibleEffects(node) {
    const effects = node.effects;
    return Array.isArray(effects) ? effects.filter((e) => e && e.visible !== false) : [];
}
function hasUnstyledEffect(node) {
    if (isCanvasOrganizer(node) || node.type === "COMPONENT_SET")
        return false;
    const effects = visibleEffects(node);
    if (!effects.length || node.effectStyleId)
        return false;
    // Same rule as paints: values bound to variables are tokenized.
    return !effects.some((e) => hasTruthyBinding(e.boundVariables));
}
// Whether the check has anything to look at on this layer, bound or not (it counts as audited).
function usesTokenProperty(node, type) {
    if (isCanvasOrganizer(node) || node.type === "COMPONENT_SET")
        return false;
    const layout = node;
    if (type === "HARDCODED_SPACING")
        return !!layout.layoutMode && layout.layoutMode !== "NONE";
    if (type === "HARDCODED_RADIUS")
        return RADIUS_FIELDS.some((f) => Number(layout[f] || 0) > 0);
    return visibleEffects(node).length > 0;
}
// CSS-style pills (9999px) arrive from imports as huge radii like 33554400: that's "Full", not a number to read.
const FULL_VALUE = 9999;
const FULL_TEXT = "Full";
function formatNumber(value) {
    if (value >= FULL_VALUE)
        return FULL_TEXT;
    return String(Math.round(value * 100) / 100);
}
// One line per value the user would decide on: equal sides are one decision, different ones aren't.
function numberLines(values) {
    const lines = [];
    const same = (...fields) => fields.every((f) => values[f] !== undefined && formatNumber(values[f]) === formatNumber(values[fields[0]]));
    const add = (label, ...fields) => {
        if (values[fields[0]] === undefined)
            return;
        lines.push({ key: fields.join("+"), label, text: formatNumber(values[fields[0]]) });
    };
    const pair = (label, a, aLabel, b, bLabel) => {
        if (same(a, b))
            add(label, a, b);
        else {
            add(aLabel, a);
            add(bLabel, b);
        }
    };
    pair("Gap", "itemSpacing", "Gap", "counterAxisSpacing", "Wrap gap");
    pair("Gap", "gridRowGap", "Row gap", "gridColumnGap", "Column gap");
    if (same("paddingTop", "paddingRight", "paddingBottom", "paddingLeft")) {
        add("Padding", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft");
    }
    else {
        pair("Padding vertical", "paddingTop", "Padding top", "paddingBottom", "Padding bottom");
        pair("Padding horizontal", "paddingLeft", "Padding left", "paddingRight", "Padding right");
    }
    if (same("topLeftRadius", "topRightRadius", "bottomRightRadius", "bottomLeftRadius")) {
        add("Radius", "topLeftRadius", "topRightRadius", "bottomRightRadius", "bottomLeftRadius");
    }
    else if (same("topLeftRadius", "bottomLeftRadius") || same("topRightRadius", "bottomRightRadius")) {
        pair("Radius left", "topLeftRadius", "Radius top left", "bottomLeftRadius", "Radius bottom left");
        pair("Radius right", "topRightRadius", "Radius top right", "bottomRightRadius", "Radius bottom right");
    }
    else {
        pair("Radius top", "topLeftRadius", "Radius top left", "topRightRadius", "Radius top right");
        pair("Radius bottom", "bottomLeftRadius", "Radius bottom left", "bottomRightRadius", "Radius bottom right");
    }
    return lines;
}
const EFFECT_LABELS = {
    DROP_SHADOW: "Drop shadow",
    INNER_SHADOW: "Inner shadow",
    LAYER_BLUR: "Layer blur",
    BACKGROUND_BLUR: "Backdrop blur",
    NOISE: "Noise",
    TEXTURE: "Texture",
    GLASS: "Glass",
};
// "0 4 8" (x, y, blur, and spread when there is one) for a shadow, "12" for a blur.
function describeEffect(effect) {
    const e = effect;
    const parts = e.offset ? [e.offset.x, e.offset.y, e.radius || 0] : typeof e.radius === "number" ? [e.radius] : [];
    if (e.offset && e.spread)
        parts.push(e.spread);
    return parts.map(formatNumber).join(" ");
}
// An effect style covers every effect on the layer, so they are one line.
function effectLine(effects) {
    if (effects.length === 1) {
        return { key: "effects", label: EFFECT_LABELS[effects[0].type] || "Effect", text: describeEffect(effects[0]) };
    }
    const allShadows = effects.every((e) => /SHADOW/.test(e.type));
    return { key: "effects", label: `${effects.length} ${allShadows ? "shadows" : "effects"}`, text: "" };
}
function keepDataKey(type) {
    return `systemic:keep:${type}`;
}
// Values the user chose to keep, by field. Stored with the value: when it changes, it's flagged again.
function getKeptValues(node, type) {
    try {
        const kept = JSON.parse(node.getPluginData(keepDataKey(type)) || "{}");
        return kept && typeof kept === "object" ? kept : {};
    }
    catch (_a) {
        return {};
    }
}
function keepTokenLine(node, type, lineKey) {
    const values = hardcodedNumbers(node, type);
    const kept = getKeptValues(node, type);
    let changed = false;
    for (const field of lineKey.split("+")) {
        const value = values[field];
        if (value === undefined)
            continue;
        kept[field] = formatNumber(value);
        changed = true;
    }
    if (changed)
        node.setPluginData(keepDataKey(type), JSON.stringify(kept));
}
// Where a layer stands on one token check: what's still open, and what's ignored (the whole issue,
// or only the values the user kept). Both can exist at once.
function getTokenIssueState(node, type) {
    const make = (lines, kept = false) => lines.length === 0 ? null : Object.assign({ id: node.id, name: node.name, type, path: getNodePath(node), nodeType: node.type, value: lines.map((l) => `${l.label} ${l.text}`.trim()).join("; "), lines }, (kept ? { kept } : {}));
    const wholeIgnored = isIssueIgnored(node, type);
    if (type === "UNSTYLED_EFFECT") {
        const issue = hasUnstyledEffect(node) ? make([effectLine(visibleEffects(node))]) : null;
        return wholeIgnored ? { issue: null, ignoredIssue: issue } : { issue, ignoredIssue: null };
    }
    const values = hardcodedNumbers(node, type);
    if (wholeIgnored)
        return { issue: null, ignoredIssue: make(numberLines(values)) };
    const keptValues = getKeptValues(node, type);
    const open = {};
    const kept = {};
    for (const field of Object.keys(values)) {
        const value = values[field];
        (keptValues[field] === formatNumber(value) ? kept : open)[field] = value;
    }
    return { issue: make(numberLines(open)), ignoredIssue: make(numberLines(kept), true) };
}
function postTokenIssueState(node, type) {
    figma.ui.postMessage(Object.assign({ type: "issue:state", id: node.id, issueType: type }, getTokenIssueState(node, type)));
}
function applyTokenBindings(node, type, bindings) {
    return __awaiter(this, void 0, void 0, function* () {
        const { issue } = getTokenIssueState(node, type);
        const lines = issue && issue.lines ? issue.lines : [];
        let applied = 0;
        let error = "";
        for (const binding of bindings) {
            // The layer may have changed since the scan; binding then would move things the user didn't review.
            const line = lines.find((l) => l.key === binding.line);
            if (!line || line.text !== binding.text) {
                error = "The value changed since the scan. Scan again.";
                continue;
            }
            if (type === "UNSTYLED_EFFECT") {
                const styleId = binding.candidateId.replace("effectstyle:", "");
                const style = yield figma.getStyleByIdAsync(styleId);
                if (!style || style.type !== "EFFECT" || !("setEffectStyleIdAsync" in node)) {
                    error = "Effect style not found.";
                    continue;
                }
                yield node.setEffectStyleIdAsync(styleId);
            }
            else {
                const variable = yield figma.variables.getVariableByIdAsync(binding.candidateId);
                if (!variable) {
                    error = "Variable not found.";
                    continue;
                }
                for (const field of line.key.split("+"))
                    node.setBoundVariable(field, variable);
            }
            applied += 1;
        }
        return applied > 0 ? { ok: true } : { ok: false, error: error || "No token selected." };
    });
}
function hasUnstyledText(node) {
    if (node.type !== "TEXT")
        return false;
    const textStyleId = node.textStyleId;
    return textStyleId === "" || isMixed(textStyleId);
}
const BOUND_TEXT_PROP_LABELS = [
    ["fontFamily", "family"],
    ["fontSize", "size"],
    ["fontWeight", "weight"],
    ["fontStyle", "weight"],
    ["lineHeight", "line height"],
    ["letterSpacing", "letter spacing"],
    ["fills", "color"],
];
// Human labels for the text properties bound to variables, in a stable order, without duplicates.
function getBoundTextProps(node) {
    const bound = node.boundVariables;
    if (!bound)
        return [];
    const out = [];
    for (const [key, label] of BOUND_TEXT_PROP_LABELS) {
        const v = bound[key];
        const isBound = Array.isArray(v) ? v.some(Boolean) : !!v;
        if (isBound && out.indexOf(label) < 0)
            out.push(label);
    }
    return out;
}
function isMixedTextProps(node) {
    return (isMixed(node.fontName) ||
        isMixed(node.fontSize) ||
        isMixed(node.lineHeight) ||
        isMixed(node.letterSpacing));
}
function textLineHeightToPx(lineHeight, fontSize) {
    if (!lineHeight)
        return null;
    if (lineHeight.unit === "AUTO")
        return null;
    const value = lineHeight.value;
    if (typeof value !== "number")
        return null;
    if (lineHeight.unit === "PIXELS")
        return value;
    if (lineHeight.unit === "PERCENT")
        return fontSize * (value / 100);
    return null;
}
function letterSpacingToPx(letterSpacing, fontSize) {
    if (!letterSpacing)
        return null;
    const value = letterSpacing.value;
    if (typeof value !== "number")
        return null;
    if (letterSpacing.unit === "PIXELS")
        return value;
    if (letterSpacing.unit === "PERCENT")
        return fontSize * (value / 100);
    return null;
}
function normalizeTextProps(node) {
    const hasChars = typeof node.characters === "string" && node.characters.length > 0;
    const rangeStart = 0;
    const rangeEnd = hasChars ? 1 : 0;
    const fontName = isMixed(node.fontName) && hasChars ? node.getRangeFontName(rangeStart, rangeEnd) : node.fontName;
    const fontSize = isMixed(node.fontSize) && hasChars ? node.getRangeFontSize(rangeStart, rangeEnd) : node.fontSize;
    const lineHeight = isMixed(node.lineHeight) && hasChars ? node.getRangeLineHeight(rangeStart, rangeEnd) : node.lineHeight;
    const letterSpacing = isMixed(node.letterSpacing) && hasChars ? node.getRangeLetterSpacing(rangeStart, rangeEnd) : node.letterSpacing;
    const lineHeightAuto = !!(lineHeight && lineHeight.unit === "AUTO");
    const lineHeightPx = fontSize ? textLineHeightToPx(lineHeight, fontSize) : null;
    const letterSpacingPx = fontSize ? letterSpacingToPx(letterSpacing, fontSize) : null;
    return {
        fontName: fontName || null,
        fontSize: typeof fontSize === "number" ? fontSize : null,
        lineHeightPx,
        lineHeightAuto,
        letterSpacingPx,
    };
}
function round4(n) {
    return Math.round(n * 10000) / 10000;
}
function rgbaToKey(color) {
    return `${round4(color.r)}|${round4(color.g)}|${round4(color.b)}|${round4(color.a)}`;
}
function rgbaToCss(color) {
    const r = Math.round(color.r * 255);
    const g = Math.round(color.g * 255);
    const b = Math.round(color.b * 255);
    const a = Math.max(0, Math.min(1, typeof color.a === "number" ? color.a : 1));
    return `rgba(${r}, ${g}, ${b}, ${a})`;
}
function alphaDiffOk(a, b) {
    const alphaA = typeof a.a === "number" ? a.a : 1;
    const alphaB = typeof b.a === "number" ? b.a : 1;
    return Math.abs(alphaA - alphaB) <= 0.05;
}
function layerKeywordsForNode(node, kind) {
    if (kind === "strokes")
        return ["border", "stroke", "outline", "separator", "divider"];
    if (node.type === "TEXT")
        return ["text", "fg", "foreground", "font", "label", "typo"];
    if (node.type === "VECTOR" ||
        node.type === "BOOLEAN_OPERATION" ||
        node.type === "LINE" ||
        node.type === "STAR" ||
        node.type === "ELLIPSE" ||
        node.type === "POLYGON") {
        return ["icon", "glyph", "symbol", "graphic", "vector"];
    }
    return ["bg", "background", "surface", "fill", "container", "card"];
}
function nameMatchesKeywords(name, keywords) {
    const lower = name.toLowerCase();
    return keywords.some((k) => {
        const re = new RegExp(`(^|[\\s/_-])${k}($|[\\s/_-])`);
        return re.test(lower);
    });
}
function shouldExcludeForStroke(name) {
    const strokeKeywords = ["border", "stroke", "outline", "separator", "divider"];
    const backgroundKeywords = ["bg", "background", "surface", "fill", "container", "card"];
    const isStroke = nameMatchesKeywords(name, strokeKeywords);
    const isBackground = nameMatchesKeywords(name, backgroundKeywords);
    return !isStroke && isBackground;
}
const TEXT_SEMANTIC_GROUPS = {
    headings: ["h1", "h2", "h3", "heading", "title", "display"],
    body: ["body", "paragraph", "text", "main", "copy"],
    interface: ["label", "button", "input", "caption", "small"],
    code: ["mono", "code", "monospace", "technical"],
};
function textSemanticKeywordsForNode(node) {
    const content = `${node.name || ""} ${node.characters || ""}`.toLowerCase();
    const out = [];
    for (const key of Object.keys(TEXT_SEMANTIC_GROUPS)) {
        const group = TEXT_SEMANTIC_GROUPS[key];
        if (group.some((k) => content.includes(k))) {
            out.push(...group);
        }
    }
    return out;
}
function textSemanticScore(styleName, keywords) {
    if (!keywords.length)
        return 0;
    const lower = styleName.toLowerCase();
    return keywords.some((k) => lower.includes(k)) ? 1 : 0;
}
function textStyleHasVariableBindings(style) {
    const bound = style.boundVariables;
    if (!bound)
        return false;
    return Object.keys(bound).some((k) => !!bound[k]);
}
// The text style the same layer has in its main component, for a text layer inside an instance.
// Instance sublayer ids are "I<instance>;…;<source>", and the last segment is the layer in the
// innermost main component. An override (say, Semi Bold → Bold) is what dropped the style.
// A sublayer's id is "I<instance>;<nested instance>;…;<layer>".
const sublayerSegments = (id) => id.startsWith("I") ? id.slice(1).split(";") : [id];
const joinSublayerId = (segments) => segments.length > 1 ? "I" + segments.join(";") : segments[0];
// The same layer in the main component of the instance that the first `depth` segments of its id
// name. In a component of this file that's the rest of the id. A library component's layers have
// other ids here, and the ones in the sublayer's id may belong to unrelated layers of this file,
// so there it's found by its position.
function findLayerInMain(node, depth, mains) {
    return __awaiter(this, void 0, void 0, function* () {
        const segments = sublayerSegments(node.id);
        const instanceId = joinSublayerId(segments.slice(0, depth));
        const path = [];
        let n = node;
        while (n.id !== instanceId) {
            const parent = n.parent;
            if (!parent)
                return null;
            path.unshift({ index: parent.children.findIndex((c) => c.id === n.id), name: n.name, type: n.type });
            n = parent;
        }
        if (n.type !== "INSTANCE")
            return null;
        let loading = mains.get(instanceId);
        if (!loading)
            mains.set(instanceId, loading = n.getMainComponentAsync());
        const main = yield loading;
        if (!main)
            return null;
        if (!main.remote)
            return figma.getNodeByIdAsync(joinSublayerId(segments.slice(depth)));
        let layer = main;
        for (const step of path) {
            const next = "children" in layer ? layer.children[step.index] : undefined;
            // Something else is there when a nested instance was swapped or a slot was filled.
            if (!next || next.type !== step.type || next.name !== step.name)
                return null;
            layer = next;
        }
        return layer;
    });
}
function getMainComponentTextStyle(node) {
    return __awaiter(this, void 0, void 0, function* () {
        if (!node.id.startsWith("I") || node.id.indexOf(";") < 0)
            return null;
        try {
            const source = yield findLayerInMain(node, sublayerSegments(node.id).length - 1, new Map());
            if (!source || source.type !== "TEXT")
                return null;
            const styleId = source.textStyleId;
            if (typeof styleId !== "string" || !styleId)
                return null;
            const style = yield figma.getStyleByIdAsync(styleId);
            return style && style.type === "TEXT" ? style : null;
        }
        catch (_a) {
            return null;
        }
    });
}
function findTextCandidates(node) {
    return __awaiter(this, void 0, void 0, function* () {
        const mixed = isMixedTextProps(node);
        const props = normalizeTextProps(node);
        if (!props.fontName || !props.fontSize) {
            return { candidates: [], recommendedId: null, suggestedId: null, mixed };
        }
        const styles = yield getTextStylesForMatching();
        const candidates = [];
        const keywords = textSemanticKeywordsForNode(node);
        for (const style of styles) {
            const styleFont = style.fontName;
            if (!styleFont)
                continue;
            if (styleFont.family !== props.fontName.family)
                continue;
            if (styleFont.style !== props.fontName.style)
                continue;
            const sizeDiff = Math.abs(style.fontSize - props.fontSize);
            const styleLineHeight = style.lineHeight;
            const styleLineAuto = !!(styleLineHeight && styleLineHeight.unit === "AUTO");
            const styleLinePx = textLineHeightToPx(styleLineHeight, style.fontSize);
            const lineDiff = (props.lineHeightAuto && styleLineAuto)
                ? 0
                : (props.lineHeightPx != null && styleLinePx != null ? Math.abs(styleLinePx - props.lineHeightPx) : null);
            const styleLetterSpacing = style.letterSpacing;
            const styleLetterPx = letterSpacingToPx(styleLetterSpacing, style.fontSize);
            const letterDiff = (props.letterSpacingPx != null && styleLetterPx != null)
                ? Math.abs(styleLetterPx - props.letterSpacingPx)
                : null;
            let matchLevel = null;
            const exactLine = (props.lineHeightAuto && styleLineAuto) || (lineDiff != null && lineDiff <= 0.01);
            const exactLetter = letterDiff != null && letterDiff <= 0.01;
            if (sizeDiff <= 0.01 && exactLine && exactLetter) {
                matchLevel = "perfect";
            }
            else if (sizeDiff <= 1 && (lineDiff != null && lineDiff <= 2)) {
                matchLevel = "near";
            }
            else {
                matchLevel = "partial";
            }
            const variableBound = textStyleHasVariableBindings(style);
            const semanticScore = textSemanticScore(style.name, keywords);
            const matchScore = matchLevel === "perfect" ? 3 : matchLevel === "near" ? 2 : 1;
            const score = (variableBound ? 4 : 0) + matchScore + semanticScore;
            const note = matchLevel === "near" ? "Similar" : undefined;
            candidates.push({
                id: `textstyle:${style.id}`,
                name: style.name,
                displayName: style.name,
                source: "style",
                collectionName: "Text Styles",
                score,
                matchLevel,
                note,
            });
        }
        const sourceStyle = yield getMainComponentTextStyle(node);
        if (sourceStyle) {
            const id = `textstyle:${sourceStyle.id}`;
            let source = candidates.find((c) => c.id === id);
            if (!source) {
                // Usually absent from the loop above: the override changed the font style, so it was filtered out.
                source = { id, name: sourceStyle.name, displayName: sourceStyle.name, source: "style", collectionName: "Text Styles", score: 0, matchLevel: "partial" };
                candidates.push(source);
            }
            source.fromMainComponent = true;
            source.note = "From main component";
        }
        // Match quality first: a variable-bound partial match must never outrank a perfect one.
        // The main component's own style goes above everything: it's the clearest signal of intent.
        const levelRank = (c) => (c.matchLevel === "perfect" ? 3 : c.matchLevel === "near" ? 2 : 1);
        const sorted = candidates.sort((a, b) => {
            const dm = Number(!!b.fromMainComponent) - Number(!!a.fromMainComponent);
            if (dm !== 0)
                return dm;
            const dl = levelRank(b) - levelRank(a);
            if (dl !== 0)
                return dl;
            const ds = (b.score || 0) - (a.score || 0);
            if (ds !== 0)
                return ds;
            return (a.displayName || a.name).localeCompare(b.displayName || b.name);
        });
        const source = sorted.find((c) => c.fromMainComponent);
        const exact = (c) => c.matchLevel === "perfect" || c.matchLevel === "near";
        const perfect = sorted.find((c) => c.matchLevel === "perfect");
        const near = sorted.find((c) => c.matchLevel === "near");
        // A main-component style that also matches the layer's properties is safe to auto-apply.
        const recommended = (source && exact(source) ? source : null) || perfect || near || null;
        const suggestedId = source && source !== recommended ? source.id : null;
        return { candidates: sorted, recommendedId: recommended ? recommended.id : null, suggestedId, mixed };
    });
}
function nodeScopeForVariable(node, kind) {
    const scopes = ["ALL_SCOPES"];
    if (kind === "strokes") {
        scopes.push("STROKE_COLOR");
        return scopes;
    }
    scopes.push("ALL_FILLS");
    if (node.type === "TEXT") {
        scopes.push("TEXT_FILL");
        return scopes;
    }
    if (node.type === "FRAME" ||
        node.type === "COMPONENT" ||
        node.type === "COMPONENT_SET" ||
        node.type === "INSTANCE") {
        scopes.push("FRAME_FILL");
        scopes.push("SHAPE_FILL");
        return scopes;
    }
    scopes.push("SHAPE_FILL");
    return scopes;
}
function variableMatchesScope(variable, node, kind) {
    const scopes = Array.isArray(variable.scopes) ? variable.scopes.map(String) : [];
    if (scopes.length === 0)
        return true;
    if (scopes.indexOf("ALL_SCOPES") >= 0)
        return true;
    const targetScopes = nodeScopeForVariable(node, kind);
    return targetScopes.some((s) => scopes.indexOf(s) >= 0);
}
function nameIntentScore(name) {
    const lower = String(name || "").toLowerCase();
    const token = (t) => new RegExp(`(^|[\\s/_-])${t}(?=$|[\\s/_-])`, "i").test(lower);
    let score = 0;
    if (token("primary"))
        score += 1.5;
    else if (token("secondary"))
        score += 1;
    else if (token("tertiary"))
        score += 0.5;
    if (token("inverse"))
        score -= 0.5;
    if (token("disabled"))
        score -= 0.5;
    return score;
}
function getModeIdForCollection(node, collection) {
    var _a;
    if (!collection || !collection.id)
        return null;
    const modes = node;
    const resolved = modes.resolvedVariableModes;
    if (resolved && resolved[collection.id])
        return resolved[collection.id];
    const explicit = modes.explicitVariableModes;
    if (explicit && explicit[collection.id])
        return explicit[collection.id];
    if (collection.defaultModeId)
        return collection.defaultModeId;
    if (Array.isArray(collection.modes) && ((_a = collection.modes[0]) === null || _a === void 0 ? void 0 : _a.modeId))
        return collection.modes[0].modeId;
    return null;
}
function srgbToLinear(c) {
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function rgbToLab(color) {
    const r = srgbToLinear(color.r);
    const g = srgbToLinear(color.g);
    const b = srgbToLinear(color.b);
    // sRGB D65
    const x = r * 0.4124 + g * 0.3576 + b * 0.1805;
    const y = r * 0.2126 + g * 0.7152 + b * 0.0722;
    const z = r * 0.0193 + g * 0.1192 + b * 0.9505;
    const xn = 0.95047;
    const yn = 1.0;
    const zn = 1.08883;
    const fx = xyzToLabHelper(x / xn);
    const fy = xyzToLabHelper(y / yn);
    const fz = xyzToLabHelper(z / zn);
    return {
        l: 116 * fy - 16,
        a: 500 * (fx - fy),
        b: 200 * (fy - fz),
    };
}
function xyzToLabHelper(t) {
    const delta = 6 / 29;
    return t > Math.pow(delta, 3) ? Math.cbrt(t) : t / (3 * delta * delta) + 4 / 29;
}
function deg2rad(deg) {
    return (deg * Math.PI) / 180;
}
function rad2deg(rad) {
    return (rad * 180) / Math.PI;
}
function deltaE2000(lab1, lab2) {
    const L1 = lab1.l;
    const a1 = lab1.a;
    const b1 = lab1.b;
    const L2 = lab2.l;
    const a2 = lab2.a;
    const b2 = lab2.b;
    const avgLp = (L1 + L2) / 2;
    const C1 = Math.sqrt(a1 * a1 + b1 * b1);
    const C2 = Math.sqrt(a2 * a2 + b2 * b2);
    const avgC = (C1 + C2) / 2;
    const G = 0.5 * (1 - Math.sqrt(Math.pow(avgC, 7) / (Math.pow(avgC, 7) + Math.pow(25, 7))));
    const a1p = (1 + G) * a1;
    const a2p = (1 + G) * a2;
    const C1p = Math.sqrt(a1p * a1p + b1 * b1);
    const C2p = Math.sqrt(a2p * a2p + b2 * b2);
    const avgCp = (C1p + C2p) / 2;
    const h1p = C1p === 0 ? 0 : (rad2deg(Math.atan2(b1, a1p)) + 360) % 360;
    const h2p = C2p === 0 ? 0 : (rad2deg(Math.atan2(b2, a2p)) + 360) % 360;
    let dhp = h2p - h1p;
    if (C1p * C2p === 0) {
        dhp = 0;
    }
    else if (dhp > 180) {
        dhp -= 360;
    }
    else if (dhp < -180) {
        dhp += 360;
    }
    const dLp = L2 - L1;
    const dCp = C2p - C1p;
    const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(deg2rad(dhp / 2));
    let avgHp = h1p + h2p;
    if (C1p * C2p === 0) {
        avgHp = h1p + h2p;
    }
    else if (Math.abs(h1p - h2p) > 180) {
        avgHp = h1p + h2p + (h1p + h2p < 360 ? 360 : -360);
    }
    avgHp /= 2;
    const T = 1 -
        0.17 * Math.cos(deg2rad(avgHp - 30)) +
        0.24 * Math.cos(deg2rad(2 * avgHp)) +
        0.32 * Math.cos(deg2rad(3 * avgHp + 6)) -
        0.2 * Math.cos(deg2rad(4 * avgHp - 63));
    const deltaTheta = 30 * Math.exp(-Math.pow((avgHp - 275) / 25, 2));
    const RC = 2 * Math.sqrt(Math.pow(avgCp, 7) / (Math.pow(avgCp, 7) + Math.pow(25, 7)));
    const SL = 1 + (0.015 * Math.pow(avgLp - 50, 2)) / Math.sqrt(20 + Math.pow(avgLp - 50, 2));
    const SC = 1 + 0.045 * avgCp;
    const SH = 1 + 0.015 * avgCp * T;
    const RT = -Math.sin(deg2rad(2 * deltaTheta)) * RC;
    const dE = Math.sqrt(Math.pow(dLp / SL, 2) +
        Math.pow(dCp / SC, 2) +
        Math.pow(dHp / SH, 2) +
        RT * (dCp / SC) * (dHp / SH));
    return dE;
}
function paintToRgba(paint) {
    if (!paint || paint.type !== "SOLID")
        return null;
    const opacity = typeof paint.opacity === "number" ? paint.opacity : 1;
    return {
        r: paint.color.r,
        g: paint.color.g,
        b: paint.color.b,
        a: opacity,
    };
}
function describeIssueValue(node, type) {
    if (type === "ROGUE_FILL" || type === "ROGUE_STROKE") {
        const color = getSolidPaintColor(node, type === "ROGUE_FILL" ? "fills" : "strokes");
        if (!color)
            return "non-solid paint";
        const hex = [color.r, color.g, color.b].map((c) => ("0" + Math.round(c * 255).toString(16)).slice(-2)).join("").toUpperCase();
        return `#${hex} ${Math.round((typeof color.a === "number" ? color.a : 1) * 100)}%`;
    }
    if (type === "UNSTYLED_TEXT" && node.type === "TEXT") {
        const { fontName, fontSize } = node;
        if (isMixed(fontName) || isMixed(fontSize))
            return "mixed";
        return `${fontName.family} ${fontName.style} ${fontSize}`;
    }
    return "";
}
function getSolidPaintColor(node, kind) {
    const paints = node[kind];
    if (!paints || paints === figma.mixed || !Array.isArray(paints))
        return null;
    // Same paint the bind step targets: the first visible SOLID paint.
    const paint = paints.find((p) => p && p.type === "SOLID" && p.visible !== false);
    if (!paint)
        return null;
    return paintToRgba(paint);
}
function isVariableAlias(value) {
    const v = value;
    return !!v && typeof v === "object" && v.type === "VARIABLE_ALIAS" && typeof v.id === "string";
}
function pickModeIdForVariable(variable, preferredModeId) {
    if (!variable)
        return null;
    const valuesByMode = variable.valuesByMode || {};
    if (preferredModeId && valuesByMode[preferredModeId] != null)
        return preferredModeId;
    const keys = Object.keys(valuesByMode);
    return keys.length ? keys[0] : null;
}
function resolveVariableColor(variable, modeId, seen) {
    return __awaiter(this, void 0, void 0, function* () {
        if (!variable)
            return null;
        if (seen.has(variable.id))
            return null;
        seen.add(variable.id);
        const preferredModeId = modeId || null;
        const valuesByMode = variable.valuesByMode || {};
        const resolvedModeId = pickModeIdForVariable(variable, preferredModeId);
        if (!resolvedModeId)
            return null;
        const value = valuesByMode[resolvedModeId];
        if (!value)
            return null;
        if (isVariableAlias(value)) {
            const aliasVar = yield figma.variables.getVariableByIdAsync(value.id);
            if (!aliasVar)
                return null;
            const aliasModeId = pickModeIdForVariable(aliasVar, resolvedModeId);
            return resolveVariableColor(aliasVar, aliasModeId || resolvedModeId, seen);
        }
        if (typeof value === "object" && value && "r" in value && "g" in value && "b" in value) {
            const rgba = value;
            const alpha = typeof rgba.a === "number" ? rgba.a : 1;
            return { r: rgba.r, g: rgba.g, b: rgba.b, a: alpha };
        }
        return null;
    });
}
function getLocalVariablesCached(source) {
    return __awaiter(this, void 0, void 0, function* () {
        const cached = source.local;
        if (cached && Date.now() - cached.ts < LOCAL_VARS_CACHE_TTL_MS) {
            return { collections: cached.collections, vars: cached.vars };
        }
        // A fetch is already in flight: share it instead of racing several concurrent candidate
        // requests (maxConcurrent=3 on the UI side) into duplicate Figma API calls before the first
        // one has a chance to populate the cache above.
        if (source.localPromise)
            return source.localPromise;
        source.localPromise = (() => __awaiter(this, void 0, void 0, function* () {
            try {
                const collections = yield figma.variables.getLocalVariableCollectionsAsync();
                const vars = yield figma.variables.getLocalVariablesAsync(source.type);
                source.local = { collections, vars, ts: Date.now() };
                return { collections, vars };
            }
            finally {
                source.localPromise = null;
            }
        }))();
        return source.localPromise;
    });
}
function findColorCandidates(target, consumer, kind) {
    return __awaiter(this, void 0, void 0, function* () {
        var _a;
        const candidates = [];
        const targetKey = rgbaToKey(target);
        const varsApi = figma.variables;
        const { collections, vars: localVars } = yield getLocalVariablesCached(colorVariables);
        // Throttled (5s) when nothing is cached yet, so an empty or failing library isn't re-imported per row.
        const libraryVars = yield loadLibraryVariables(varsApi, colorVariables);
        const variableMap = new Map();
        for (const v of localVars)
            variableMap.set(v.id, v);
        for (const v of libraryVars)
            variableMap.set(v.id, v);
        const variables = Array.from(variableMap.values());
        const collectionById = new Map();
        for (const c of collections)
            collectionById.set(c.id, c);
        for (const v of variables) {
            const variable = v;
            if (variable.resolvedType !== "COLOR")
                continue;
            const name = String(variable.name || "");
            const isHidden = name.startsWith(".") || name.startsWith("-");
            if (name.startsWith("_"))
                continue;
            if (kind === "strokes" && shouldExcludeForStroke(name))
                continue;
            let collection = collectionById.get(variable.variableCollectionId);
            if (!collection && variable.variableCollectionId) {
                try {
                    collection = yield figma.variables.getVariableCollectionByIdAsync(variable.variableCollectionId);
                }
                catch (_b) {
                    collection = null;
                }
            }
            const valuesByMode = variable.valuesByMode || {};
            let modeId = getModeIdForCollection(consumer, collection);
            if (!modeId) {
                const modeKeys = Object.keys(valuesByMode);
                modeId = modeKeys.length ? modeKeys[0] : null;
            }
            let matched = false;
            let aliasHit = false;
            let resolvedColor = null;
            let deltaE = null;
            let layerScore = 0;
            let resolvedForConsumer = false;
            const keywords = layerKeywordsForNode(consumer, kind);
            try {
                const resolved = variable.resolveForConsumer(consumer);
                if (resolved && resolved.resolvedType === "COLOR" && typeof resolved.value === "object" && resolved.value) {
                    resolvedForConsumer = true;
                    const v = resolved.value;
                    resolvedColor = {
                        r: v.r,
                        g: v.g,
                        b: v.b,
                        a: typeof v.a === "number" ? v.a : 1,
                    };
                    if (alphaDiffOk(target, resolvedColor)) {
                        const computed = deltaE2000(rgbToLab(target), rgbToLab(resolvedColor));
                        deltaE = computed;
                        if (computed < 5) {
                            matched = true;
                            const raw = modeId ? valuesByMode[modeId] : null;
                            aliasHit = isVariableAlias(raw);
                            layerScore = nameMatchesKeywords(name, keywords) ? 3 : 0;
                        }
                    }
                }
            }
            catch (_e) {
                // fallback below
            }
            // resolveForConsumer already gave a definitive color: a miss is a miss, no async re-resolution.
            if (!matched && resolvedForConsumer)
                continue;
            if (!matched) {
                const rawValue = modeId ? valuesByMode[modeId] : null;
                if (rawValue && isVariableAlias(rawValue))
                    aliasHit = true;
                const cacheKey = `${variable.id}|${modeId || ""}`;
                let resolved;
                if (variableColorCache.has(cacheKey)) {
                    resolved = (_a = variableColorCache.get(cacheKey)) !== null && _a !== void 0 ? _a : null;
                }
                else {
                    resolved = yield resolveVariableColor(variable, modeId || "", new Set());
                    variableColorCache.set(cacheKey, resolved);
                }
                if (!resolved)
                    continue;
                if (!alphaDiffOk(target, resolved))
                    continue;
                const d = deltaE2000(rgbToLab(target), rgbToLab(resolved));
                if (d >= 5)
                    continue;
                matched = true;
                resolvedColor = resolved;
                deltaE = d;
                layerScore = nameMatchesKeywords(name, keywords) ? 3 : 0;
            }
            if (!matched)
                continue;
            const collectionName = String((collection === null || collection === void 0 ? void 0 : collection.name) || "Variables");
            const isSemantic = /semantic|ui|theme|token/i.test(collectionName);
            const isLocal = !((collection === null || collection === void 0 ? void 0 : collection.remote) === true) && !(variable.remote === true);
            const score = (aliasHit ? 2 : 0) + (isSemantic ? 1 : 0) + (isLocal ? 0.5 : 0) + layerScore + nameIntentScore(name);
            const isHiddenCollection = collectionName.startsWith(".") || collectionName.startsWith("-");
            candidates.push({
                id: variable.id,
                name,
                displayName: `${collectionName} / ${name}`,
                collectionName,
                isAlias: aliasHit,
                score,
                source: "variable",
                color: resolvedColor ? rgbaToCss(resolvedColor) : undefined,
                deltaE: deltaE == null ? undefined : Math.round(deltaE * 100) / 100,
                disabled: isHidden || isHiddenCollection,
            });
        }
        if (candidates.length === 0) {
            const styles = yield figma.getLocalPaintStylesAsync();
            for (const style of styles) {
                const paints = style.paints || [];
                const paint = paints.find((p) => p && p.visible !== false) || paints[0];
                const color = paintToRgba(paint);
                if (!color)
                    continue;
                if (rgbaToKey(color) !== targetKey)
                    continue;
                candidates.push({
                    id: `style:${style.id}`,
                    name: style.name,
                    displayName: `Style / ${style.name}`,
                    source: "style",
                    score: 0,
                    color: rgbaToCss(color),
                    // Styles are only offered on an exact color match, so they count as a perfect (recommendable) match.
                    deltaE: 0,
                });
            }
        }
        const scoped = candidates.filter((c) => {
            if (c.source !== "variable")
                return true;
            const variable = variables.find((v) => v.id === c.id);
            if (!variable)
                return true;
            return variableMatchesScope(variable, consumer, kind);
        });
        const activeList = scoped.length > 0 ? scoped : (kind === "strokes" ? [] : candidates);
        activeList.sort((a, b) => {
            const deltaA = typeof a.deltaE === "number" ? a.deltaE : 999;
            const deltaB = typeof b.deltaE === "number" ? b.deltaE : 999;
            if (deltaA !== deltaB)
                return deltaA - deltaB;
            const scoreDelta = (b.score || 0) - (a.score || 0);
            if (scoreDelta !== 0)
                return scoreDelta;
            return (a.displayName || a.name).localeCompare(b.displayName || b.name);
        });
        const recommended = activeList
            .filter((c) => typeof c.deltaE === "number" && c.deltaE < 2)
            .sort((a, b) => (b.score || 0) - (a.score || 0))[0];
        return {
            candidates: activeList,
            recommendedId: recommended ? recommended.id : null,
            debug: {
                totalVariables: variables.length,
                totalCollections: collections.length,
                localVariables: localVars.length,
                libraryVariables: colorVariables.library.size,
                libraryCollections: libraryCollectionsCount,
                libraryImportErrors: colorVariables.importErrors,
                libraryImporting: colorVariables.loading,
                targetKey,
            },
        };
    });
}
// ---------- Token matching for spacing, radius and effects ----------
const NUMBER_USE_NAMES = {
    GAP: /spac(e|ing)|gap|padding|inset|gutter|margin|stack|inline/i,
    CORNER_RADIUS: /radius|radii|corner|round/i,
};
const OTHER_NUMBER_NAMES = /font|text|type|typography|line-?height|leading|letter|tracking|paragraph|weight|opacity|alpha|duration|delay|motion|z-?index|breakpoint|viewport|screen|border|stroke|outline|icon|blur|shadow|elevation|column/i;
// A variable whose name says it's for something else (font/size/14) shouldn't be offered as a gap,
// even when its scope allows every use, which is Figma's default.
function nameFitsNumberUse(name, scope) {
    if (NUMBER_USE_NAMES[scope].test(name))
        return true;
    if (NUMBER_USE_NAMES[scope === "GAP" ? "CORNER_RADIUS" : "GAP"].test(name))
        return false;
    return !OTHER_NUMBER_NAMES.test(name);
}
function getNumberTokens(node, scope) {
    return __awaiter(this, void 0, void 0, function* () {
        const { collections, vars } = yield getLocalVariablesCached(numberVariables);
        const libraryVars = yield loadLibraryVariables(figma.variables, numberVariables);
        const byId = new Map();
        for (const v of [...vars, ...libraryVars])
            byId.set(v.id, v);
        const collectionById = new Map(collections.map((c) => [c.id, c]));
        const tokens = [];
        for (const variable of byId.values()) {
            const name = String(variable.name || "");
            // Private or hidden by naming convention, same as for colors.
            if (/^[_.-]/.test(name))
                continue;
            const scopes = Array.isArray(variable.scopes) ? variable.scopes.map(String) : [];
            const scoped = scopes.indexOf(scope) >= 0;
            // No scopes at all means the author hid it from every picker (usually primitives).
            if (!scoped && (scopes.indexOf("ALL_SCOPES") < 0 || !nameFitsNumberUse(name, scope)))
                continue;
            let value;
            try {
                const resolved = variable.resolveForConsumer(node);
                if (!resolved || typeof resolved.value !== "number")
                    continue;
                value = resolved.value;
            }
            catch (_a) {
                continue;
            }
            let collection = collectionById.get(variable.variableCollectionId) || null;
            if (!collection) {
                try {
                    collection = yield figma.variables.getVariableCollectionByIdAsync(variable.variableCollectionId);
                    if (collection)
                        collectionById.set(collection.id, collection);
                }
                catch (_b) {
                    collection = null;
                }
            }
            const collectionName = String((collection === null || collection === void 0 ? void 0 : collection.name) || "Variables");
            if (/^[_.-]/.test(collectionName))
                continue;
            const isAlias = Object.keys(variable.valuesByMode || {}).some((m) => isVariableAlias(variable.valuesByMode[m]));
            const score = (scoped ? 2 : 0) + (isAlias ? 2 : 0) + (NUMBER_USE_NAMES[scope].test(name) ? 1 : 0)
                + (/semantic|ui|theme|token/i.test(collectionName) ? 1 : 0) + (variable.remote ? 0 : 0.5);
            tokens.push({ variable, value, collectionName, score });
        }
        return tokens;
    });
}
const MAX_EXACT_TOKENS = 8;
// Every token with exactly this value, best first; then the closest one below and above, for the
// user to choose. A nearest match changes the layout, so it's never recommended.
function matchNumber(text, line, tokens, fullRadius) {
    const value = text === FULL_TEXT ? FULL_VALUE : Number(text);
    // "Padding" or "Gap" in the token name when the line is about the same thing.
    const intent = (t) => {
        const isPadding = /^Padding/.test(line.label);
        const isGap = /gap$/i.test(line.label);
        const n = t.variable.name;
        if (isPadding)
            return /padding|inset/i.test(n) ? 3 : /gap/i.test(n) ? -3 : 0;
        if (isGap)
            return /gap/i.test(n) ? 3 : /padding|inset/i.test(n) ? -3 : 0;
        return 0;
    };
    const rank = (a, b) => (b.score + intent(b)) - (a.score + intent(a)) || a.variable.name.localeCompare(b.variable.name);
    // 999, 1000 and 9999 all mean "fully round" once they pass half the layer's shorter side.
    const isFull = (n) => fullRadius > 0 && n >= 99 && n >= fullRadius;
    const isExact = (t) => formatNumber(t.value) === text || (isFull(value) && isFull(t.value));
    const toCandidate = (t, exact) => {
        const diff = t.value - value;
        return {
            id: t.variable.id,
            name: t.variable.name,
            collectionName: t.collectionName,
            text: formatNumber(t.value),
            delta: exact ? "" : `${diff > 0 ? "+" : "−"}${formatNumber(Math.abs(diff))}`,
            exact,
            library: !!t.variable.remote,
        };
    };
    const exact = tokens.filter(isExact).sort(rank).slice(0, MAX_EXACT_TOKENS);
    if (exact.length)
        return exact.map((t) => toCandidate(t, true));
    if (text === FULL_TEXT)
        return [];
    // Offering 999 for a radius of 60 isn't a suggestion: past the value's own size, nothing is near.
    const reach = Math.max(value, 8);
    const nearestOf = (list) => list.filter((t) => Math.abs(t.value - value) <= reach).sort((a, b) => Math.abs(a.value - value) - Math.abs(b.value - value) || rank(a, b))[0];
    return [
        // 0 is "no spacing", which is never what someone who typed 2 was after.
        nearestOf(tokens.filter((t) => t.value < value && t.value > 0)),
        nearestOf(tokens.filter((t) => t.value > value)),
    ]
        .filter((t) => !!t)
        .sort((a, b) => Math.abs(a.value - value) - Math.abs(b.value - value))
        .map((t) => toCandidate(t, false));
}
let effectStyleCache = null;
// Local effect styles plus the ones already used on this page: Figma has no API to list the styles
// of a library, so a library style is known only where it's in use (same as text styles).
function getEffectStylesForMatching() {
    return __awaiter(this, void 0, void 0, function* () {
        const page = figma.currentPage;
        if (effectStyleCache && effectStyleCache.pageId === page.id)
            return effectStyleCache.styles;
        const byId = new Map();
        for (const style of yield figma.getLocalEffectStylesAsync())
            byId.set(style.id, style);
        const used = new Set();
        const stack = [...page.children];
        while (stack.length) {
            const node = stack.pop();
            const id = node.effectStyleId;
            if (typeof id === "string" && id)
                used.add(id);
            if (hasChildren(node))
                stack.push(...node.children);
        }
        for (const id of used) {
            if (byId.has(id))
                continue;
            try {
                const style = yield figma.getStyleByIdAsync(id);
                if (style && style.type === "EFFECT")
                    byId.set(id, style);
            }
            catch (_a) {
                // ignore missing styles (e.g., removed library)
            }
        }
        const styles = Array.from(byId.values()).filter((s) => !/^[_.-]/.test(s.name));
        effectStyleCache = { pageId: page.id, styles };
        return styles;
    });
}
// How far apart two effect stacks are, in pixels plus color. null when they aren't the same kind.
function effectDistance(a, b) {
    if (a.length !== b.length)
        return null;
    let total = 0;
    for (let i = 0; i < a.length; i++) {
        if (a[i].type !== b[i].type)
            return null;
        // Noise, texture and glass have settings this doesn't compare, so they can't be called a match.
        if (!/SHADOW|BLUR/.test(a[i].type))
            return null;
        const x = a[i];
        const y = b[i];
        total += Math.abs((x.radius || 0) - (y.radius || 0)) + Math.abs((x.spread || 0) - (y.spread || 0));
        if (x.offset && y.offset)
            total += Math.abs(x.offset.x - y.offset.x) + Math.abs(x.offset.y - y.offset.y);
        if (x.color && y.color) {
            total += 20 * (Math.abs(x.color.r - y.color.r) + Math.abs(x.color.g - y.color.g) + Math.abs(x.color.b - y.color.b) + Math.abs(x.color.a - y.color.a));
        }
        if ((x.blendMode || "NORMAL") !== (y.blendMode || "NORMAL"))
            total += 1;
    }
    return total;
}
function matchEffects(effects) {
    return __awaiter(this, void 0, void 0, function* () {
        const matches = [];
        for (const style of yield getEffectStylesForMatching()) {
            const distance = effectDistance(effects, style.effects.filter((e) => e.visible !== false));
            if (distance !== null)
                matches.push({ style, distance });
        }
        matches.sort((a, b) => a.distance - b.distance || a.style.name.localeCompare(b.style.name));
        // 0.2 leaves room for rounding in stored colors, not for a visible difference.
        const exact = matches.filter((m) => m.distance < 0.2);
        return (exact.length ? exact.slice(0, MAX_EXACT_TOKENS) : matches.slice(0, 3)).map(({ style }) => ({
            id: `effectstyle:${style.id}`,
            name: style.name,
            collectionName: "Effect styles",
            text: effectLine(style.effects.filter((e) => e.visible !== false)).text,
            delta: "",
            exact: exact.length > 0,
        }));
    });
}
function findTokenLineCandidates(node, type) {
    return __awaiter(this, void 0, void 0, function* () {
        const { issue } = getTokenIssueState(node, type);
        const lines = issue && issue.lines ? issue.lines : [];
        if (type === "UNSTYLED_EFFECT") {
            const candidates = lines.length ? yield matchEffects(visibleEffects(node)) : [];
            return { lines: lines.map((l) => ({ key: l.key, text: l.text, candidates })) };
        }
        const tokens = yield getNumberTokens(node, type === "HARDCODED_SPACING" ? "GAP" : "CORNER_RADIUS");
        const box = node;
        const fullRadius = type === "HARDCODED_RADIUS" ? Math.min(box.width || 0, box.height || 0) / 2 : 0;
        return {
            lines: lines.map((l) => ({ key: l.key, text: l.text, candidates: matchNumber(l.text, l, tokens, fullRadius) })),
            debug: {
                libraryVariables: numberVariables.library.size,
                libraryCollections: libraryCollectionsCount,
                libraryImporting: numberVariables.loading,
            },
        };
    });
}
function owningComponent(node) {
    for (let n = node; n && n.type !== "PAGE" && n.type !== "DOCUMENT"; n = n.parent) {
        if (n.type === "COMPONENT")
            return n;
    }
    return null;
}
// A component deleted from the file still answers through its instances, but has no page.
function isOnPage(node) {
    let n = node;
    while (n && n.type !== "PAGE")
        n = n.parent;
    return !!n;
}
// What must be equal for two layers to have "the same issue", or null when there's no open issue.
function issueMatch(node, type) {
    if (isTokenIssueType(type)) {
        const { issue } = getTokenIssueState(node, type);
        if (!issue)
            return null;
        // Two shadows can read the same ("0 4 8") and differ in color.
        if (type === "UNSTYLED_EFFECT")
            return JSON.stringify(visibleEffects(node));
        return (issue.lines || []).map((l) => `${l.key}=${l.text}`).join(";");
    }
    if (isIssueIgnored(node, type))
        return null;
    if (type === "ROGUE_FILL")
        return hasRogueFill(node) ? describeIssueValue(node, type) : null;
    if (type === "ROGUE_STROKE")
        return hasRogueStroke(node) ? describeIssueValue(node, type) : null;
    if (type === "UNSTYLED_TEXT" && node.type === "TEXT" && hasUnstyledText(node)) {
        return JSON.stringify([normalizeTextProps(node), isMixedTextProps(node)]);
    }
    return null;
}
function issueText(node, type) {
    if (type === "UNSTYLED_TEXT" && node.type === "TEXT") {
        const { fontName, fontSize } = node;
        return isMixed(fontName) || isMixed(fontSize) ? "Mixed" : `${fontName.style} ${formatNumber(fontSize)}`;
    }
    return describeIssueValue(node, type).replace(/ 100%$/, "").replace(/^non-solid paint$/, "Not solid");
}
function readSourceLayer(node, type) {
    const component = owningComponent(node);
    if (!component)
        return null;
    const set = component.parent && component.parent.type === "COMPONENT_SET" ? component.parent : null;
    return {
        match: issueMatch(node, type),
        text: issueText(node, type),
        componentId: component.id,
        name: set ? `${set.name} / ${component.name}` : component.name,
        editable: !component.remote && isOnPage(component),
    };
}
// Finds where an issue comes from, going from the outermost instance's main component inward (see
// findLayerInMain). The source is the innermost layer that still has the issue with the same value. If the
// first one doesn't, the value was changed on this instance, and it stays an issue of its own.
function findIssueSource(node, type, cache, mains) {
    return __awaiter(this, void 0, void 0, function* () {
        const match = issueMatch(node, type);
        if (match === null)
            return {};
        const segments = sublayerSegments(node.id);
        const read = (found) => {
            if (!found || found.type === "PAGE" || found.type === "DOCUMENT")
                return null;
            const key = `${found.id}|${type}`;
            let layer = cache.get(key);
            if (layer === undefined)
                cache.set(key, layer = readSourceLayer(found, type));
            return layer;
        };
        let source;
        const use = (layer, layerId, instanceId) => {
            source = { layerId, componentId: layer.componentId, name: layer.name, editable: layer.editable, instanceId, match, text: layer.text };
        };
        // Scanned directly: a layer of a main component is its own source, unless it's an instance in
        // there that got the value from its own component.
        if (segments.length === 1) {
            const own = read(node);
            if (own)
                use(own, node.id, "");
        }
        for (let k = 1; k < segments.length; k++) {
            const found = yield findLayerInMain(node, k, mains);
            const layer = read(found);
            // Not there when a nested instance was swapped for another component: look further in.
            if (!found || !layer)
                continue;
            const instanceId = joinSublayerId(segments.slice(0, k));
            if (layer.match !== match) {
                return source ? { source } : { overrideOf: { componentId: layer.componentId, instanceId } };
            }
            use(layer, found.id, instanceId);
        }
        // The instance's own padding, fill or radius: compare with its main component.
        if (node.type === "INSTANCE") {
            const main = yield node.getMainComponentAsync();
            const layer = read(main);
            if (main && layer) {
                if (layer.match === match)
                    use(layer, main.id, node.id);
                else if (!source)
                    return { overrideOf: { componentId: layer.componentId, instanceId: node.id } };
            }
        }
        return source ? { source } : {};
    });
}
function addIssueSources(issues, nodesById) {
    return __awaiter(this, void 0, void 0, function* () {
        const cache = new Map();
        const mains = new Map();
        let done = 0;
        for (const issue of issues) {
            const node = issue.type === "DETACHED_INSTANCE" ? undefined : nodesById.get(issue.id);
            if (!node)
                continue;
            try {
                Object.assign(issue, yield findIssueSource(node, issue.type, cache, mains));
            }
            catch (_a) {
                // Without a source the issue is simply listed on its own.
            }
            if (++done % 200 === 0)
                yield new Promise((resolve) => setTimeout(resolve, 0));
        }
    });
}
const TEXT_STYLE_FIELDS = [
    "textStyleId", "fontName", "fontSize", "lineHeight", "letterSpacing", "textCase", "textDecoration",
    "paragraphSpacing", "paragraphIndent", "listSpacing", "boundVariables",
];
// The same layer in every instance, going out from the component: an instance inside another
// component comes before that component's own instances, which follow it.
function layersInInstances(node, lists) {
    return __awaiter(this, void 0, void 0, function* () {
        const found = [];
        const seen = new Set([node.id]);
        const queue = [node];
        for (let i = 0; i < queue.length; i++) {
            const layer = queue[i];
            const component = owningComponent(layer);
            if (!component || component.remote)
                continue;
            let list = lists.get(component.id);
            if (!list)
                lists.set(component.id, list = component.getInstancesAsync());
            for (const instance of yield list) {
                const id = layer.id === component.id ? instance.id
                    : joinSublayerId([...sublayerSegments(instance.id), ...sublayerSegments(layer.id)]);
                if (seen.has(id))
                    continue;
                seen.add(id);
                // Not there when a nested instance was swapped.
                const same = yield figma.getNodeByIdAsync(id);
                if (!same)
                    continue;
                found.push(same);
                queue.push(same);
            }
        }
        return found;
    });
}
function readNumberValues(node, type) {
    const out = {};
    const holder = node;
    const gaps = holder.layoutMode === "GRID" ? ["gridRowGap", "gridColumnGap"] : ["itemSpacing", "counterAxisSpacing"];
    for (const field of type === "HARDCODED_RADIUS" ? RADIUS_FIELDS : [...gaps, ...PADDING_FIELDS]) {
        const value = holder[field];
        if (value === undefined)
            continue;
        const alias = holder.boundVariables && holder.boundVariables[field];
        out[field] = {
            key: alias ? alias.id : String(value),
            restore: () => __awaiter(this, void 0, void 0, function* () {
                const variable = alias ? yield figma.variables.getVariableByIdAsync(alias.id) : null;
                node.setBoundVariable(field, variable);
                if (!variable)
                    holder[field] = value;
            }),
        };
    }
    return out;
}
function readEffectValue(node) {
    if (!("effects" in node) || !("setEffectStyleIdAsync" in node))
        return {};
    const { effects, effectStyleId } = node;
    return {
        effects: {
            key: JSON.stringify([effects, effectStyleId]),
            restore: () => __awaiter(this, void 0, void 0, function* () {
                yield node.setEffectStyleIdAsync(effectStyleId);
                if (!effectStyleId)
                    node.effects = effects;
            }),
        },
    };
}
function readPaintValue(node, kind) {
    if (kind === "fills" && node.type === "TEXT" && node.characters.length > 0) {
        const segments = node.getStyledTextSegments(["fills", "fillStyleId"]);
        return {
            fills: {
                key: distinctKeys(segments.map((s) => JSON.stringify([s.fills, s.fillStyleId]))),
                restore: () => __awaiter(this, void 0, void 0, function* () {
                    for (const s of segments) {
                        yield node.setRangeFillStyleIdAsync(s.start, s.end, s.fillStyleId);
                        if (!s.fillStyleId)
                            node.setRangeFills(s.start, s.end, s.fills);
                    }
                }),
            },
        };
    }
    const holder = node;
    const paints = holder[kind];
    const styleId = kind === "fills" ? holder.fillStyleId : holder.strokeStyleId;
    if (!Array.isArray(paints) || typeof styleId !== "string")
        return {};
    return {
        [kind]: {
            key: JSON.stringify([paints, styleId]),
            restore: () => __awaiter(this, void 0, void 0, function* () {
                if (kind === "fills" && holder.setFillStyleIdAsync)
                    yield holder.setFillStyleIdAsync(styleId);
                if (kind === "strokes" && holder.setStrokeStyleIdAsync)
                    yield holder.setStrokeStyleIdAsync(styleId);
                if (!styleId)
                    holder[kind] = paints;
            }),
        },
    };
}
// The text itself often differs between instances; only its formatting is compared.
function distinctKeys(keys) {
    return Array.from(new Set(keys)).join("|");
}
function readTextValue(node) {
    if (node.type !== "TEXT" || node.characters.length === 0)
        return {};
    const segments = node.getStyledTextSegments([...TEXT_STYLE_FIELDS]);
    return {
        text: {
            key: distinctKeys(segments.map((s) => JSON.stringify(TEXT_STYLE_FIELDS.map((f) => s[f])))),
            fonts: segments.map((s) => s.fontName),
            restore: () => __awaiter(this, void 0, void 0, function* () {
                for (const s of segments) {
                    yield node.setRangeTextStyleIdAsync(s.start, s.end, s.textStyleId);
                    if (s.textStyleId)
                        continue;
                    node.setRangeFontName(s.start, s.end, s.fontName);
                    node.setRangeFontSize(s.start, s.end, s.fontSize);
                    node.setRangeLineHeight(s.start, s.end, s.lineHeight);
                    node.setRangeLetterSpacing(s.start, s.end, s.letterSpacing);
                    node.setRangeTextCase(s.start, s.end, s.textCase);
                    node.setRangeTextDecoration(s.start, s.end, s.textDecoration);
                    node.setRangeParagraphSpacing(s.start, s.end, s.paragraphSpacing);
                    node.setRangeParagraphIndent(s.start, s.end, s.paragraphIndent);
                    node.setRangeListSpacing(s.start, s.end, s.listSpacing);
                    const bound = (s.boundVariables || {});
                    for (const field of Object.keys(bound)) {
                        const alias = bound[field];
                        const variable = alias ? yield figma.variables.getVariableByIdAsync(alias.id) : null;
                        if (variable)
                            node.setRangeBoundVariable(s.start, s.end, field, variable);
                    }
                }
            }),
        },
    };
}
function readLayerValues(node, type) {
    if (type === "HARDCODED_SPACING" || type === "HARDCODED_RADIUS")
        return readNumberValues(node, type);
    if (type === "UNSTYLED_EFFECT")
        return readEffectValue(node);
    if (type === "UNSTYLED_TEXT")
        return readTextValue(node);
    if (type === "ROGUE_FILL")
        return readPaintValue(node, "fills");
    if (type === "ROGUE_STROKE")
        return readPaintValue(node, "strokes");
    return {};
}
function keepingInstanceValues(node, type, lists, apply) {
    return __awaiter(this, void 0, void 0, function* () {
        if (type === "DETACHED_INSTANCE" || !owningComponent(node))
            return apply();
        const before = readLayerValues(node, type);
        const own = [];
        for (const layer of yield layersInInstances(node, lists)) {
            const values = readLayerValues(layer, type);
            for (const field of Object.keys(values)) {
                if (before[field] && values[field].key !== before[field].key)
                    own.push({ layer, field, value: values[field] });
            }
        }
        // Loaded first: with a font missing, the text couldn't be put back afterwards.
        try {
            for (const { value } of own)
                yield Promise.all((value.fonts || []).map((f) => figma.loadFontAsync(f)));
        }
        catch (_a) {
            return { ok: false, error: "An instance uses a font that isn't available here, so its own text style would be lost." };
        }
        const result = yield apply();
        let lost = 0;
        for (const { layer, field, value } of own) {
            try {
                const now = readLayerValues(layer, type)[field];
                if (now && now.key !== value.key)
                    yield value.restore();
            }
            catch (_b) {
                lost += 1;
            }
        }
        if (lost > 0)
            figma.notify(`Couldn’t keep ${lost} value${lost === 1 ? "" : "s"} changed on instances. Press Cmd+Z to undo.`, { error: true });
        return result;
    });
}
// How many instances change when a component changes, and how many of those are outside the area
// that was scanned. getInstancesAsync() leaves out instances nested in other instances on pages
// that aren't loaded, so those are added up through the components that contain them.
function countInstances(componentId, totals) {
    return __awaiter(this, void 0, void 0, function* () {
        const listInstances = (id) => __awaiter(this, void 0, void 0, function* () {
            const node = yield figma.getNodeByIdAsync(id);
            return node && node.type === "COMPONENT" ? node.getInstancesAsync() : [];
        });
        const total = (id, instances) => __awaiter(this, void 0, void 0, function* () {
            const known = totals.get(id);
            if (known !== undefined)
                return known;
            totals.set(id, 0); // components can't contain themselves, but never loop on a broken file
            const all = instances || (yield listInstances(id));
            let sum = 0;
            for (const instance of all) {
                if (instance.id.startsWith("I"))
                    continue;
                sum += 1;
                const container = owningComponent(instance);
                if (container)
                    sum += yield total(container.id);
            }
            // More than that are found on loaded pages when nested instances were swapped for this one.
            const result = Math.max(sum, all.length);
            totals.set(id, result);
            return result;
        });
        const instances = yield listInstances(componentId);
        const scanned = new Set(lastAuditSelectionIds);
        const isScanned = (node) => {
            for (let n = node; n && n.type !== "PAGE"; n = n.parent) {
                if (scanned.has(n.id))
                    return true;
            }
            return false;
        };
        const all = yield total(componentId, instances);
        return { total: all, outside: Math.max(0, all - instances.filter(isScanned).length) };
    });
}
function runAudit(selection, options) {
    return __awaiter(this, void 0, void 0, function* () {
        var _a;
        let docLayers = 0;
        const skipDocs = options.ignoreDocLayers !== false;
        const nodes = collectNodes(selection, options.scanChildren, (n) => {
            if (!skipDocs || !isDocumentationLayer(n))
                return false;
            docLayers++;
            return true;
        });
        const issues = [];
        // Issues the user marked "not a problem": kept (not counted) so the UI can list and restore them.
        const ignoredIssues = [];
        const totalNodes = nodes.length;
        let processed = 0;
        let lastProgress = 0;
        let canceled = false;
        const YIELD_EVERY = 200;
        const auditedElementIds = new Set();
        const elementsWithIssuesSet = new Set();
        const markAudited = (n) => {
            auditedElementIds.add(n.id);
        };
        let scannedElements = 0;
        let rogueFills = 0;
        let rogueStrokes = 0;
        let unstyledText = 0;
        let detached = 0;
        let ignored = 0;
        let gradients = 0;
        const tokenCounts = { HARDCODED_SPACING: 0, HARDCODED_RADIUS: 0, UNSTYLED_EFFECT: 0 };
        const tokenChecks = TOKEN_ISSUE_TYPES.filter((type) => isTokenCheckOn(options, type));
        // Top-level detached issues by node id (ignored ones too), so a detached frame nested inside
        // one of them is attached to it instead of becoming its own row.
        const detachedById = new Map();
        // Returns the issue (ignored or not) so callers can keep a handle on it.
        const addIssue = (node, type, extra = {}) => {
            const issue = Object.assign({ id: node.id, name: node.name, type, path: getNodePath(node), nodeType: node.type, value: describeIssueValue(node, type) }, extra);
            if (isIssueIgnored(node, type)) {
                ignored++;
                ignoredIssues.push(issue);
                return issue;
            }
            issues.push(issue);
            elementsWithIssuesSet.add(node.id);
            return issue;
        };
        // Nodes are collected parent-first, so an outer detached frame is always seen before its children.
        const outermostDetachedAncestor = (node) => {
            let found = null;
            for (let p = node.parent; p && p.type !== "PAGE"; p = p.parent) {
                const hit = detachedById.get(p.id);
                if (hit)
                    found = hit;
            }
            return found;
        };
        for (const node of nodes) {
            if (scanCancelRequested) {
                canceled = true;
                break;
            }
            try {
                if (options.checkDetached && canCheckDetachedInfo(node)) {
                    markAudited(node);
                    if (isDetachedInstanceLike(node)) {
                        const outer = outermostDetachedAncestor(node);
                        if (outer) {
                            (outer.nestedDetached = outer.nestedDetached || []).push({ id: node.id, name: node.name });
                        }
                        else {
                            const info = (_a = node.detachedInfo) !== null && _a !== void 0 ? _a : null;
                            const source = info ? yield getDetachedSource(info) : null;
                            const before = issues.length;
                            const issue = addIssue(node, "DETACHED_INSTANCE", source ? {
                                detachedComponentName: source.label || undefined,
                                detachedSourceKey: source.key,
                                detachedSourceMissing: !source.available,
                            } : {});
                            detachedById.set(node.id, issue);
                            if (issues.length > before)
                                detached++;
                        }
                    }
                }
                if (options.checkTextStyles && node.type === "TEXT") {
                    markAudited(node);
                    if (hasUnstyledText(node)) {
                        const mixedText = isMixedTextProps(node);
                        const boundTextProps = getBoundTextProps(node);
                        const before = issues.length;
                        addIssue(node, "UNSTYLED_TEXT", boundTextProps.length ? { mixedText, boundTextProps } : { mixedText });
                        if (issues.length > before)
                            unstyledText++;
                    }
                }
                if (options.checkRogueFills && ("fills" in node)) {
                    markAudited(node);
                    if (hasRogueFill(node)) {
                        const before = issues.length;
                        addIssue(node, "ROGUE_FILL");
                        if (issues.length > before)
                            rogueFills++;
                    }
                    else if (isUntokenizedGradient(node, "fills")) {
                        gradients++;
                    }
                }
                if (options.checkRogueStrokes && ("strokes" in node)) {
                    markAudited(node);
                    if (hasRogueStroke(node)) {
                        const before = issues.length;
                        addIssue(node, "ROGUE_STROKE");
                        if (issues.length > before)
                            rogueStrokes++;
                    }
                    else if (isUntokenizedGradient(node, "strokes")) {
                        gradients++;
                    }
                }
                for (const type of tokenChecks) {
                    if (!usesTokenProperty(node, type))
                        continue;
                    markAudited(node);
                    const { issue, ignoredIssue } = getTokenIssueState(node, type);
                    if (ignoredIssue) {
                        ignored++;
                        ignoredIssues.push(ignoredIssue);
                    }
                    if (issue) {
                        issues.push(issue);
                        elementsWithIssuesSet.add(node.id);
                        tokenCounts[type]++;
                    }
                }
            }
            catch (_b) {
                // ignore per-node errors to keep scan going
            }
            processed += 1;
            const now = Date.now();
            if (now - lastProgress > 120 || processed % 25 === 0 || processed === totalNodes) {
                figma.ui.postMessage({
                    type: "audit:progress",
                    processed,
                    total: totalNodes,
                    name: node.name || "",
                });
                lastProgress = now;
            }
            if (processed % YIELD_EVERY === 0) {
                yield new Promise((resolve) => setTimeout(resolve, 0));
            }
        }
        scannedElements = auditedElementIds.size;
        const elementsWithIssues = elementsWithIssuesSet.size;
        // Frames detached from an unreachable component get the name their frames share
        // ("Card · 38 frames") instead of a generic "Library component".
        const missingByKey = new Map();
        for (const issue of detachedById.values()) {
            if (!issue.detachedSourceMissing || !issue.detachedSourceKey)
                continue;
            const group = missingByKey.get(issue.detachedSourceKey) || [];
            group.push(issue);
            missingByKey.set(issue.detachedSourceKey, group);
        }
        for (const group of missingByKey.values()) {
            const label = commonFrameName(group.map((i) => i.name));
            for (const issue of group)
                issue.detachedComponentName = label;
        }
        yield addIssueSources(issues, new Map(nodes.map((n) => [n.id, n])));
        const detachedSources = new Set(issues.filter((i) => i.detachedSourceKey).map((i) => i.detachedSourceKey)).size;
        const nestedDetached = issues.reduce((n, i) => n + (i.nestedDetached ? i.nestedDetached.length : 0), 0);
        const summary = {
            total: issues.length,
            rogueFills,
            rogueStrokes,
            unstyledText,
            detached,
            spacing: tokenCounts.HARDCODED_SPACING,
            radius: tokenCounts.HARDCODED_RADIUS,
            effects: tokenCounts.UNSTYLED_EFFECT,
            ignored,
            scannedElements,
            elementsWithIssues,
            // Informational, not issues: gradient paints (variables can't hold them), documentation
            // layers skipped on sections, detached frames folded into an outer detached frame, and how
            // many source components the detached frames come from.
            gradients,
            docLayers,
            nestedDetached,
            detachedSources,
        };
        return { issues, ignoredIssues, summary, canceled };
    });
}
// Nodes the last scan covered, so a re-audit keeps its scope even if the user has since
// clicked a row (which selects that single layer). Falls back to the current selection.
function resolveAuditTargets() {
    return __awaiter(this, void 0, void 0, function* () {
        const page = lastAuditPageId ? yield figma.getNodeByIdAsync(lastAuditPageId) : null;
        if (page && page.type === "PAGE") {
            yield page.loadAsync();
            if (page.children.length)
                lastAuditSelectionIds = page.children.map((node) => node.id);
            return Array.from(page.children);
        }
        const restored = [];
        for (const id of lastAuditSelectionIds) {
            const node = yield figma.getNodeByIdAsync(id);
            if (!node || !("id" in node))
                continue;
            if (node.type === "PAGE" || node.type === "DOCUMENT")
                continue;
            if (!("x" in node))
                continue;
            restored.push(node);
        }
        if (restored.length > 0)
            return restored;
        return Array.from(figma.currentPage.selection);
    });
}
// After a fix: scans the area the user originally scanned, not whatever "locate" last selected.
// refresh: the same results minus what was fixed, so the UI keeps its filter and scroll position.
function repeatLastAudit() {
    return __awaiter(this, arguments, void 0, function* (refresh = false) {
        if (!lastAuditOptions)
            return;
        // A cancellation belongs to the scan the user canceled, not to this one.
        scanCancelRequested = false;
        const targets = yield resolveAuditTargets();
        if (targets.length > 0) {
            const { issues, ignoredIssues, summary, canceled } = yield runAudit(targets, lastAuditOptions);
            figma.ui.postMessage({ type: "audit-result", issues, ignoredIssues, summary, canceled, refresh });
        }
        else if (lastAuditSelectionIds.length > 0) {
            figma.ui.postMessage({
                type: "audit-result",
                issues: [],
                ignoredIssues: [],
                summary: {
                    total: 0,
                    detached: 0,
                    unstyledText: 0,
                    rogueFills: 0,
                    rogueStrokes: 0,
                    spacing: 0,
                    radius: 0,
                    effects: 0,
                    scannedElements: 0,
                    elementsWithIssues: 0,
                },
            });
        }
    });
}
// ---- What's selected on the canvas, for the start screen ----
const SELECTION_NAMES = 3;
const SELECTION_NOUNS = {
    FRAME: "frame", SECTION: "section", INSTANCE: "instance", COMPONENT: "component", COMPONENT_SET: "component",
};
// Only the top level is read: counting what's inside would stall Figma on every click.
function postSelection() {
    const page = figma.currentPage;
    const selection = page.selection;
    const first = selection.length ? SELECTION_NOUNS[selection[0].type] : undefined;
    const same = first && selection.every((node) => SELECTION_NOUNS[node.type] === first);
    figma.ui.postMessage({
        type: "selection",
        count: selection.length,
        noun: same ? first : "layer",
        names: selection.slice(0, SELECTION_NAMES).map((node) => node.name),
        pageEmpty: page.children.length === 0,
    });
}
// Dragging a selection box fires this for every layer it touches.
let selectionTimer = null;
function selectionChanged() {
    if (selectionTimer)
        return;
    selectionTimer = setTimeout(() => {
        selectionTimer = null;
        postSelection();
    }, 60);
}
figma.on("selectionchange", selectionChanged);
figma.on("currentpagechange", selectionChanged);
let resizeSaveTimer = null;
let optionsSaveTimer = null;
figma.ui.onmessage = (msg) => __awaiter(void 0, void 0, void 0, function* () {
    try {
        yield handleMessage(msg);
    }
    catch (e) {
        figma.notify("Something went wrong: " + (stringifyMessage(e) || "unknown error"));
    }
});
function handleMessage(msg) {
    return __awaiter(this, void 0, void 0, function* () {
        var _a;
        if (!msg || typeof msg !== "object")
            return;
        if (msg.type === "resize") {
            const w = Math.max(MIN_W, Math.round(Number(msg.width) || DEFAULT_W));
            const h = Math.max(MIN_H, Math.round(Number(msg.height) || DEFAULT_H));
            figma.ui.resize(w, h);
            // Dragging the window edge sends a resize per pointer move: persist only the final size.
            if (resizeSaveTimer)
                clearTimeout(resizeSaveTimer);
            resizeSaveTimer = setTimeout(() => {
                resizeSaveTimer = null;
                figma.clientStorage.setAsync(UI_SIZE_KEY, { width: w, height: h }).catch(() => {
                    /* ignore storage failures */
                });
            }, 300);
            return;
        }
        if (msg.type === "options:save") {
            const options = msg.options;
            if (options && typeof options === "object") {
                if (optionsSaveTimer)
                    clearTimeout(optionsSaveTimer);
                optionsSaveTimer = setTimeout(() => {
                    optionsSaveTimer = null;
                    figma.clientStorage.setAsync(SCANNER_OPTIONS_STORAGE_KEY, {
                        scanChildren: !!options.scanChildren,
                        checkRogueFills: !!options.checkRogueFills,
                        checkRogueStrokes: !!options.checkRogueStrokes,
                        checkDetached: !!options.checkDetached,
                        checkTextStyles: !!options.checkTextStyles,
                        ignoreDocLayers: options.ignoreDocLayers !== false,
                        checkSpacing: options.checkSpacing !== false,
                        checkRadius: options.checkRadius !== false,
                        checkEffects: options.checkEffects !== false,
                    }).catch(() => {
                        /* ignore storage failures */
                    });
                }, 300);
            }
            return;
        }
        if (msg.type === "get-selection") {
            postSelection();
            return;
        }
        if (msg.type === "get-saved-options") {
            const saved = yield figma.clientStorage.getAsync(SCANNER_OPTIONS_STORAGE_KEY);
            figma.ui.postMessage({ type: "saved-options", options: saved && typeof saved === "object" ? saved : null });
            return;
        }
        if (msg.type === "autofix") {
            const skipped = msg.skipped || {};
            if (autofixRunning)
                return;
            autofixCancelRequested = false;
            const items = Array.isArray(msg.items) ? msg.items : [];
            if (!items.length) {
                figma.ui.postMessage({ type: "autofix:done", total: 0, resolved: 0, failed: 0, skipped, resolvedItems: [] });
                return;
            }
            autofixRunning = true;
            const ordered = items.slice().sort((a, b) => {
                const rank = (i) => (i.issueType === "DETACHED_INSTANCE" || i.kind === "detached") ? 2 : 1;
                return rank(a) - rank(b);
            });
            const total = ordered.length;
            let resolved = 0;
            let failed = 0;
            let processed = 0;
            let canceled = false;
            const resolvedItems = [];
            const lists = new Map();
            // Each message carries what was fixed since the last one, so the UI can mark those rows.
            let reported = 0;
            const reportProgress = () => {
                const resolvedNow = resolvedItems.slice(reported);
                reported = resolvedItems.length;
                figma.ui.postMessage({ type: "autofix:progress", phase: "batch", processed, total, resolved, failed, resolvedNow });
            };
            figma.ui.postMessage({ type: "autofix:progress", phase: "start", total });
            yield new Promise((r) => setTimeout(r, 0));
            reportProgress();
            try {
                batchLoop: for (let i = 0; i < ordered.length; i += 50) {
                    if (autofixCancelRequested) {
                        canceled = true;
                        break;
                    }
                    const batch = ordered.slice(i, i + 50);
                    for (let j = 0; j < batch.length; j++) {
                        if (autofixCancelRequested) {
                            canceled = true;
                            break batchLoop;
                        }
                        const item = batch[j];
                        try {
                            const result = yield applyAutofixItem(item, lists);
                            if (result.ok) {
                                resolved += 1;
                                resolvedItems.push({ id: item.id, issueType: item.issueType });
                            }
                            else {
                                failed += 1;
                            }
                        }
                        catch (_b) {
                            failed += 1;
                        }
                        processed += 1;
                        if (processed % 10 === 0) {
                            reportProgress();
                            yield new Promise((r) => setTimeout(r, 0));
                        }
                    }
                    reportProgress();
                    yield new Promise((r) => setTimeout(r, 20));
                }
            }
            catch (_c) {
                failed += Math.max(0, total - processed);
            }
            finally {
                figma.ui.postMessage({ type: "autofix:done", total, resolved, failed, skipped, resolvedItems, canceled });
                if (canceled) {
                    figma.notify("Auto-fix canceled. Press Cmd+Z to undo any changes.");
                }
                autofixCancelRequested = false;
                autofixRunning = false;
                try {
                    yield repeatLastAudit();
                }
                catch (e) {
                    // The UI waits for this scan.
                    figma.ui.postMessage({ type: "audit-error", message: stringifyMessage(e) || "Scan failed." });
                }
            }
            return;
        }
        // How far a fix at source reaches, for the confirmation.
        if (msg.type === "source:usage") {
            const ids = Array.isArray(msg.ids) ? msg.ids.map(String) : [];
            const totals = new Map();
            let total = 0;
            let outside = 0;
            let ok = true;
            for (const id of ids) {
                try {
                    const usage = yield countInstances(id, totals);
                    total += usage.total;
                    outside += usage.outside;
                }
                catch (_d) {
                    ok = false;
                }
            }
            figma.ui.postMessage({ type: "source:usage", key: String(msg.key || ""), total, outside, ok });
            return;
        }
        // One group's fix: the layers of a main component, or its instances' layers here when the
        // component lives in a library. Both go through the same code as every other fix.
        if (msg.type === "source:apply") {
            const key = String(msg.key || "");
            const items = Array.isArray(msg.items) ? msg.items : [];
            if (autofixRunning) {
                figma.ui.postMessage({ type: "source:result", key, ok: false, fixed: 0 });
                return;
            }
            autofixRunning = true;
            let fixed = 0;
            let error = "";
            const lists = new Map();
            try {
                for (let i = 0; i < items.length; i++) {
                    try {
                        const result = yield applyAutofixItem(items[i], lists);
                        if (result.ok)
                            fixed += 1;
                        else
                            error = result.error || error;
                    }
                    catch (e) {
                        error = stringifyMessage(e) || error;
                    }
                    if ((i + 1) % 20 === 0)
                        yield new Promise((r) => setTimeout(r, 0));
                }
            }
            finally {
                autofixRunning = false;
            }
            const failed = items.length - fixed;
            if (failed > 0)
                figma.notify(`Couldn’t fix ${failed} of ${items.length} layer${items.length === 1 ? "" : "s"}. ${error}`.trim(), { error: true });
            figma.ui.postMessage({ type: "source:result", key, ok: fixed > 0 && failed === 0, fixed });
            if (fixed > 0) {
                try {
                    yield repeatLastAudit(true);
                }
                catch (e) {
                    // The UI waits for this scan.
                    figma.ui.postMessage({ type: "audit-error", message: stringifyMessage(e) || "Scan failed." });
                }
            }
            return;
        }
        if (msg.type === "autofix:cancel") {
            autofixCancelRequested = true;
            return;
        }
        if (msg.type === "run-audit:cancel") {
            scanCancelRequested = true;
            return;
        }
        if (msg.type === "autofix:candidates") {
            const id = String(msg.id || "");
            const kind = msg.kind === "stroke" ? "strokes" : (msg.kind === "text" ? "text" : "fills");
            const key = String(msg.key || "");
            const reply = (extra) => figma.ui.postMessage(Object.assign({ type: "autofix:candidates", key }, extra));
            if (!id) {
                reply({ candidates: [], recommendedId: null });
                return;
            }
            try {
                const varsApi = figma.variables;
                if (!varsApi || typeof varsApi.getLocalVariablesAsync !== "function") {
                    reply({ candidates: [], recommendedId: null });
                    return;
                }
                const node = yield figma.getNodeByIdAsync(id);
                if (!node || !("id" in node)) {
                    reply({ candidates: [], recommendedId: null });
                    return;
                }
                const tokenType = TOKEN_KIND_TYPES[String(msg.kind || "")];
                if (tokenType) {
                    reply(yield findTokenLineCandidates(node, tokenType));
                    return;
                }
                if (kind === "text") {
                    if (node.type !== "TEXT") {
                        reply({ candidates: [], recommendedId: null });
                        return;
                    }
                    const { candidates, recommendedId, suggestedId, mixed } = yield findTextCandidates(node);
                    reply({ candidates, recommendedId, suggestedId, mixed });
                    return;
                }
                const color = getSolidPaintColor(node, kind);
                if (!color) {
                    reply({ candidates: [], recommendedId: null });
                    return;
                }
                const { candidates, recommendedId, debug } = yield findColorCandidates(color, node, kind);
                reply({ candidates, recommendedId, debug });
            }
            catch (_f) {
                reply({ candidates: [], recommendedId: null });
            }
            return;
        }
        if (msg.type === "autofix:apply") {
            const id = String(msg.id || "");
            const rawKind = String(msg.kind || "");
            const kind = ["fill", "stroke", "text", "detached", "spacing", "radius", "effect"].indexOf(rawKind) >= 0 ? rawKind : "fill";
            const candidateId = String(msg.candidateId || "");
            const issueType = String(msg.issueType || "");
            const reply = (ok, error) => figma.ui.postMessage({ type: "autofix:result", id, issueType, kind, ok, error });
            if (id && isTokenIssueType(issueType)) {
                try {
                    const node = yield figma.getNodeByIdAsync(id);
                    if (!node || !("id" in node)) {
                        reply(false, "Node not found.");
                        return;
                    }
                    const bindings = Array.isArray(msg.bindings) ? msg.bindings : [];
                    const result = yield keepingInstanceValues(node, issueType, new Map(), () => applyTokenBindings(node, issueType, bindings));
                    reply(result.ok, result.error);
                    // Off-scale values stay behind, so the row may have lines left.
                    postTokenIssueState(node, issueType);
                }
                catch (e) {
                    reply(false, stringifyMessage(e) || "Auto-fix failed.");
                }
                return;
            }
            if (!id || (!candidateId && issueType !== "DETACHED_INSTANCE")) {
                reply(false, "Auto-fix is not available.");
                return;
            }
            // Same code path as "Fix all", so a single fix also restores detached-instance overrides.
            try {
                const result = yield applyAutofixItem({
                    id,
                    issueType: issueType,
                    kind: kind,
                    candidateId,
                });
                reply(result.ok, result.error);
            }
            catch (e) {
                reply(false, stringifyMessage(e) || "Auto-fix failed.");
            }
            return;
        }
        if (msg.type === "run-audit") {
            if (autofixRunning) {
                figma.ui.postMessage({ type: "audit-error", message: "Auto-fix is still running." });
                figma.notify("Auto-fix is still running. Try again when it finishes.");
                return;
            }
            textStyleCache = null;
            variableColorCache.clear();
            effectStyleCache = null;
            colorVariables.local = null;
            numberVariables.local = null;
            const varsApi = figma.variables;
            if (varsApi && typeof varsApi.importVariableByKeyAsync === "function") {
                // Fire and forget: candidates are matched lazily, and a failure here must not surface as an unhandled rejection.
                // Numbers after colors, and only when a check needs them, so color matching isn't held up.
                const opts = msg.options;
                const needsNumbers = !opts || isTokenCheckOn(opts, "HARDCODED_SPACING") || isTokenCheckOn(opts, "HARDCODED_RADIUS");
                loadLibraryVariables(varsApi, colorVariables, true)
                    .then(() => needsNumbers ? loadLibraryVariables(varsApi, numberVariables, true) : [])
                    .catch(() => {
                    /* library variables are optional */
                });
            }
            // page: everything on it. last: the area of the last scan. Otherwise, what's selected.
            const selection = msg.scope === "page" ? figma.currentPage.children
                : msg.scope === "last" ? yield resolveAuditTargets()
                    : figma.currentPage.selection;
            if (selection.length === 0) {
                figma.ui.postMessage({ type: "no-selection" });
                figma.notify("Nothing selected. Choose a frame, layer, or element, then scan again.");
                return;
            }
            const options = (_a = msg.options) !== null && _a !== void 0 ? _a : {
                scanChildren: true,
                checkRogueFills: true,
                checkRogueStrokes: true,
                checkDetached: true,
                checkTextStyles: true,
                ignoreDocLayers: true,
            };
            lastAuditOptions = options;
            lastAuditSelectionIds = selection.map((node) => node.id);
            if (msg.scope !== "last")
                lastAuditPageId = msg.scope === "page" ? figma.currentPage.id : "";
            // Reset here, not inside runAudit itself — runAudit is also called from the autofix
            // finally block to re-run the last audit, and that re-audit must never inherit a
            // cancellation meant for this user-initiated scan.
            scanCancelRequested = false;
            // A library enabled since the last scan should make its detached frames relinkable again.
            detachedSourceCache.clear();
            try {
                const { issues, ignoredIssues, summary, canceled } = yield runAudit(selection, options);
                figma.ui.postMessage({ type: "audit-result", issues, ignoredIssues, summary, canceled });
                if (canceled) {
                    figma.notify("Scan canceled.");
                }
                else {
                    figma.notify(`Audit complete: ${summary.total} issue${summary.total === 1 ? "" : "s"} found.`);
                }
            }
            catch (e) {
                // Without this the UI would sit on "Scanning..." forever.
                const message = stringifyMessage(e) || "Scan failed.";
                figma.ui.postMessage({ type: "audit-error", message });
                figma.notify("Scan failed: " + message);
            }
            return;
        }
        if (msg.type === "select-node") {
            const id = String(msg.id || "");
            figma.ui.postMessage({ type: "locate-status", status: "received", id });
            try {
                if (!id) {
                    figma.notify("No node id received.");
                    figma.ui.postMessage({ type: "locate-status", status: "error", id, message: "No node id received" });
                    return;
                }
                const found = yield figma.getNodeByIdAsync(id);
                if (!found) {
                    figma.notify("Couldn’t find that layer (it may have been deleted or is in another file).");
                    figma.ui.postMessage({ type: "locate-status", status: "error", id, message: "Node not found" });
                    return;
                }
                // Switch to the page containing the node
                let p = found;
                while (p && p.type !== "PAGE" && p.type !== "DOCUMENT") {
                    p = p.parent;
                }
                if (p && p.type === "PAGE") {
                    yield figma.setCurrentPageAsync(p);
                }
                if (!("x" in found)) {
                    figma.notify("That item isn’t a canvas layer I can zoom to.");
                    figma.ui.postMessage({ type: "locate-status", status: "error", id, message: "Not a canvas node" });
                    return;
                }
                const node = found;
                figma.currentPage.selection = [node];
                figma.viewport.scrollAndZoomIntoView([node]);
                figma.ui.postMessage({
                    type: "locate-status",
                    status: "done",
                    id,
                    name: node.name,
                    page: figma.currentPage.name,
                });
            }
            catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                figma.notify("Locate failed: " + message);
                figma.ui.postMessage({ type: "locate-status", status: "error", id, message });
            }
            return;
        }
        if (msg.type === "select-nodes") {
            const ids = Array.isArray(msg.ids) ? msg.ids.map((v) => String(v)).filter(Boolean) : [];
            if (!ids.length) {
                figma.ui.postMessage({ type: "select-nodes:status", status: "error", count: 0, message: "No node ids received" });
                return;
            }
            try {
                // A single scan is always scoped to one selection, so every node should share a page.
                // Resolve nodes and their page in one pass; the first node found decides the target page,
                // and anything on a different page (shouldn't normally happen) is skipped.
                const found = [];
                let targetPageId = null;
                for (const id of ids) {
                    const node = yield figma.getNodeByIdAsync(id);
                    if (!node || !("x" in node))
                        continue;
                    let p = node;
                    while (p && p.type !== "PAGE" && p.type !== "DOCUMENT")
                        p = p.parent;
                    const pageId = p && p.type === "PAGE" ? p.id : null;
                    if (targetPageId === null)
                        targetPageId = pageId;
                    else if (pageId !== targetPageId)
                        continue;
                    found.push(node);
                }
                if (!found.length) {
                    figma.notify("Couldn’t find any of those layers (they may have been deleted).");
                    figma.ui.postMessage({ type: "select-nodes:status", status: "error", count: 0, message: "No nodes found" });
                    return;
                }
                if (targetPageId) {
                    const targetPage = yield figma.getNodeByIdAsync(targetPageId);
                    if (targetPage && targetPage.type === "PAGE") {
                        yield figma.setCurrentPageAsync(targetPage);
                    }
                }
                figma.currentPage.selection = found;
                figma.viewport.scrollAndZoomIntoView(found);
                figma.ui.postMessage({ type: "select-nodes:status", status: "done", count: found.length });
            }
            catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                figma.notify("Select failed: " + message);
                figma.ui.postMessage({ type: "select-nodes:status", status: "error", count: 0, message });
            }
            return;
        }
        if (msg.type === "issues:validate") {
            const items = Array.isArray(msg.items) ? msg.items : [];
            const resolvedIds = [];
            // One node can carry several issues; "resolved" is about this one.
            const resolvedItems = [];
            for (const item of items) {
                const id = String((item === null || item === void 0 ? void 0 : item.id) || "");
                const issueType = String((item === null || item === void 0 ? void 0 : item.issueType) || "");
                if (!id || !issueType)
                    continue;
                const resolve = () => {
                    resolvedIds.push(id);
                    resolvedItems.push({ id, issueType });
                };
                try {
                    const node = yield figma.getNodeByIdAsync(id);
                    if (!node || !("id" in node)) {
                        resolve();
                        continue;
                    }
                    const scene = node;
                    if (isTokenIssueType(issueType)) {
                        if (!getTokenIssueState(scene, issueType).issue)
                            resolve();
                        continue;
                    }
                    if (issueType === "DETACHED_INSTANCE" && !isDetachedInstanceLike(scene)) {
                        resolve();
                        continue;
                    }
                    if (issueType === "UNSTYLED_TEXT" && !hasUnstyledText(scene)) {
                        resolve();
                        continue;
                    }
                    if (issueType === "ROGUE_FILL" && !hasRogueFill(scene)) {
                        resolve();
                        continue;
                    }
                    if (issueType === "ROGUE_STROKE" && !hasRogueStroke(scene)) {
                        resolve();
                        continue;
                    }
                }
                catch (_g) {
                    resolve();
                }
            }
            figma.ui.postMessage({ type: "issues:resolved", resolvedIds, resolvedItems });
            return;
        }
        if (msg.type === "issue:ignore") {
            const id = String(msg.id || "");
            const issueType = String(msg.issueType || "");
            if (!id || !isIssueType(issueType))
                return;
            try {
                const node = yield figma.getNodeByIdAsync(id);
                if (node && "setPluginData" in node) {
                    node.setPluginData(ignoreDataKey(issueType), "1");
                    if (isTokenIssueType(issueType)) {
                        postTokenIssueState(node, issueType);
                        return;
                    }
                }
            }
            catch (_h) {
                // ignore — worst case the issue just isn't marked and reappears next scan
            }
            // Reuse the UI's existing issues:resolved handling to drop the row without a full re-scan.
            // issueType scopes the removal to this one issue (a node can carry a fill AND a stroke issue).
            figma.ui.postMessage({ type: "issues:resolved", resolvedIds: [id], ignoredDelta: 1, issueType });
            return;
        }
        // "Keep 14 and ignore this property": drops one line of a token issue, for this exact value only.
        if (msg.type === "issue:keep") {
            const issueType = String(msg.issueType || "");
            if (!isTokenIssueType(issueType))
                return;
            const node = yield figma.getNodeByIdAsync(String(msg.id || ""));
            if (!node || !("setPluginData" in node))
                return;
            keepTokenLine(node, issueType, String(msg.line || ""));
            postTokenIssueState(node, issueType);
            return;
        }
        if (msg.type === "issue:unignore") {
            const id = String(msg.id || "");
            const issueType = String(msg.issueType || "");
            if (!id || !isIssueType(issueType))
                return;
            let ok = false;
            try {
                const node = yield figma.getNodeByIdAsync(id);
                if (node && "setPluginData" in node) {
                    node.setPluginData(ignoreDataKey(issueType), "");
                    if (isTokenIssueType(issueType)) {
                        node.setPluginData(keepDataKey(issueType), "");
                        postTokenIssueState(node, issueType);
                        return;
                    }
                    ok = true;
                }
            }
            catch (_j) {
                ok = false;
            }
            figma.ui.postMessage({ type: "issue:unignored", id, issueType, ok });
            return;
        }
        if (msg.type === "issue:unignoreAll") {
            try {
                const targets = yield resolveAuditTargets();
                const nodes = collectNodes(targets, true);
                for (const node of nodes) {
                    for (const type of ISSUE_TYPES) {
                        try {
                            node.setPluginData(ignoreDataKey(type), "");
                            if (isTokenIssueType(type))
                                node.setPluginData(keepDataKey(type), "");
                        }
                        catch (_k) {
                            /* ignore */
                        }
                    }
                }
                if (lastAuditOptions && targets.length > 0) {
                    const { issues, ignoredIssues, summary, canceled } = yield runAudit(targets, lastAuditOptions);
                    figma.ui.postMessage({ type: "audit-result", issues, ignoredIssues, summary, canceled });
                }
            }
            catch (e) {
                figma.notify("Couldn't clear ignored issues: " + (stringifyMessage(e) || "unknown error"));
            }
            return;
        }
        if (msg.type === "open-external") {
            const url = String(msg.url || "").trim();
            if (!url) {
                figma.notify("No URL provided.");
                return;
            }
            if (!/^https?:\/\//i.test(url)) {
                figma.notify("Blocked: invalid URL.");
                return;
            }
            try {
                figma.openExternal(url);
            }
            catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                figma.notify("Couldn’t open link: " + message);
            }
            return;
        }
        if (msg.type === "close") {
            figma.closePlugin();
        }
    });
}
