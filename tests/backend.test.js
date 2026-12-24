const vm = require("vm"), fs = require("fs"), assert = require("assert");
const CODE = fs.readFileSync(require("path").join(__dirname, "..", "code.js"), "utf8");
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));
const eq = (a, b, m) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b), m);
const results = [];
async function test(name, fn) { try { await fn(); results.push(["PASS", name]); } catch (e) { results.push(["FAIL", name + " :: " + (e && e.stack || e)]); } }

// A minimal fake SceneNode with pluginData, findAll, findOne support for override-replay tests.
function makeNode(props) {
  const n = Object.assign({
    id: props.id, type: props.type || "RECTANGLE", name: props.name || props.id,
    children: [], parent: null,
    _pd: {},
    getPluginData(k) { return this._pd[k] || ""; },
    setPluginData(k, v) { this._pd[k] = v; },
    findAll(fn) { const out = []; const walk = (node) => { for (const c of (node.children || [])) { if (fn(c)) out.push(c); walk(c); } }; walk(this); return out; },
    findOne(fn) { for (const c of (this.children || [])) { if (fn(c)) return c; const r = c.findOne ? c.findOne(fn) : null; if (r) return r; } return null; },
  }, props);
  for (const c of (n.children || [])) c.parent = n;
  return n;
}

function boot({ storage = {}, nodes = {}, selection = [], fetchImpl, collections = [], numbers = [], effectStyles = [] } = {}) {
  const store = new Map(Object.entries(storage));
  const posted = [];
  const MIXED = Symbol("mixed");
  const handlers = {};
  const figma = {
    showUI() {}, mixed: MIXED,
    on: (name, fn) => { handlers[name] = fn; },
    notify: () => {},
    ui: { resize() {}, postMessage: m => posted.push(m), onmessage: null },
    clientStorage: {
      getAsync: async k => store.get(k),
      setAsync: async (k, v) => { store.set(k, v); },
      deleteAsync: async k => { store.delete(k); },
    },
    currentPage: { id: "p1", type: "PAGE", name: "Page", loadAsync: async () => {}, selection, children: Object.values(nodes).filter(n => !n.parent) },
    getNodeByIdAsync: async id => nodes[id] || (id === figma.currentPage.id ? figma.currentPage : null),
    getStyleByIdAsync: async id => effectStyles.find(s => s.id === id) || null,
    getLocalEffectStylesAsync: async () => effectStyles,
    getLocalTextStylesAsync: async () => [],
    getLocalPaintStylesAsync: async () => [],
    loadFontAsync: async () => {},
    setCurrentPageAsync: async () => {},
    variables: {
      getLocalVariableCollectionsAsync: async () => collections,
      getLocalVariablesAsync: async type => (type === "FLOAT" ? numbers : []),
      getVariableByIdAsync: async id => numbers.find(v => v.id === id) || null,
      getVariableCollectionByIdAsync: async () => null,
      setBoundVariableForPaint: (p) => p,
    },
    teamLibrary: undefined,
    viewport: { scrollAndZoomIntoView: () => {} },
  };
  const ctx = vm.createContext({ figma, __html__: "", console, setTimeout, clearTimeout, Date, Math, fetch: fetchImpl || (async () => { throw new Error("offline"); }) });
  vm.runInContext(CODE, ctx);
  return { figma, ctx, posted, store, handlers, get: n => vm.runInContext(n, ctx), send: m => figma.ui.onmessage(m) };
}
const solid = (r, g, b) => ({ type: "SOLID", color: { r, g, b }, opacity: 1, visible: true });

(async () => {
  // ---------- 1. Ignore-list ----------
  await test("ignored issue is skipped by runAudit and counted separately", async () => {
    const a = makeNode({ id: "1:1", type: "RECTANGLE", fills: [solid(1, 0, 0)] });
    const b = makeNode({ id: "1:2", type: "RECTANGLE", fills: [solid(0, 1, 0)] });
    a.setPluginData("systemic:ignore:ROGUE_FILL", "1");
    const b2 = boot({ nodes: { "1:1": a, "1:2": b } });
    const runAudit = b2.get("runAudit");
    const { issues, summary } = await runAudit([a, b], { scanChildren: false, checkRogueFills: true, checkRogueStrokes: false, checkDetached: false, checkTextStyles: false });
    eq(issues.map(i => i.id), ["1:2"]);
    assert.strictEqual(summary.ignored, 1);
    assert.strictEqual(summary.rogueFills, 1);
  });

  await test("issue:ignore sets pluginData and replies issues:resolved with ignoredDelta", async () => {
    const a = makeNode({ id: "2:1", type: "RECTANGLE", fills: [solid(1, 0, 0)] });
    const b = boot({ nodes: { "2:1": a } });
    await b.send({ type: "issue:ignore", id: "2:1", issueType: "ROGUE_FILL" });
    assert.strictEqual(a.getPluginData("systemic:ignore:ROGUE_FILL"), "1");
    const m = b.posted.find(x => x.type === "issues:resolved");
    eq(m.resolvedIds, ["2:1"]);
    assert.strictEqual(m.ignoredDelta, 1);
  });

  await test("issue:unignoreAll clears pluginData across the subtree and re-scans", async () => {
    const child = makeNode({ id: "3:2", type: "RECTANGLE", fills: [solid(1, 0, 0)] });
    const root = makeNode({ id: "3:1", type: "FRAME", children: [child] });
    child.setPluginData("systemic:ignore:ROGUE_FILL", "1");
    const b = boot({ nodes: { "3:1": root, "3:2": child }, selection: [root] });
    // simulate a prior scan having set lastAuditSelectionIds/lastAuditOptions
    await b.send({ type: "run-audit", options: { scanChildren: true, checkRogueFills: true, checkRogueStrokes: false, checkDetached: false, checkTextStyles: false } });
    assert.strictEqual(b.posted.filter(m => m.type === "audit-result").pop().summary.ignored, 1);
    b.posted.length = 0;
    await b.send({ type: "issue:unignoreAll" });
    assert.strictEqual(child.getPluginData("systemic:ignore:ROGUE_FILL"), "");
    const r = b.posted.find(m => m.type === "audit-result");
    assert.ok(r, "no re-scan audit-result posted");
    eq(r.issues.map(i => i.id), ["3:2"]);
  });

  // ---------- 2. Export (ProFeature trim) ----------
  await test("detached relink replays fills/strokes/effects/cornerRadius/visible/opacity on a nested descendant", async () => {
    const nestedInDetached = makeNode({
      id: "d:nested", type: "RECTANGLE", name: "Nested",
      fills: [solid(1, 0, 0)], strokes: [solid(0, 1, 0)], effects: [{ type: "DROP_SHADOW" }],
      cornerRadius: 12, visible: false, opacity: 0.5,
    });
    const detached = makeNode({
      id: "d:root", type: "FRAME", name: "Detached", x: 5, y: 6, width: 100, height: 50,
      detachedInfo: { type: "local", componentId: "comp:1" },
      children: [nestedInDetached],
      remove() { this._removed = true; },
    });
    const parent = { children: [detached], insertChild(i, n) { this.children.splice(i, 0, n); } };
    detached.parent = parent;

    // The fresh instance created from the component has a structurally-matching child at the same path.
    const freshChild = makeNode({ id: "fresh:nested", type: "RECTANGLE", name: "Nested", fills: [], strokes: [], effects: [], cornerRadius: 0, visible: true, opacity: 1 });
    const instance = makeNode({
      id: "fresh:root", type: "INSTANCE", name: "", x: 0, y: 0,
      children: [freshChild],
      resizeWithoutConstraints() {},
    });
    const comp = { id: "comp:1", type: "COMPONENT", createInstance: () => instance };

    const b = boot({ nodes: { "d:root": detached, "comp:1": comp } });
    const r = await b.get("applyAutofixItem")({ id: "d:root", issueType: "DETACHED_INSTANCE", kind: "detached", candidateId: "" });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    eq(freshChild.fills, [solid(1, 0, 0)]);
    eq(freshChild.strokes, [solid(0, 1, 0)]);
    eq(freshChild.effects, [{ type: "DROP_SHADOW" }]);
    assert.strictEqual(freshChild.cornerRadius, 12);
    assert.strictEqual(freshChild.visible, false);
    assert.strictEqual(freshChild.opacity, 0.5);
    assert.ok(detached._removed, "original detached node was not removed");
  });

  await test("detached relink leaves what already matches the component alone, so its variables stay", async () => {
    const purple = (extra) => ({ type: "SOLID", visible: true, opacity: 1, blendMode: "NORMAL", color: { r: 0.4862745, g: 0.2274510, b: 0.9294118 }, ...extra });
    const own = { boundVariables: { color: { type: "VARIABLE_ALIAS", id: "V:own" } } };
    const relink = async (props) => {
      const detached = makeNode({ id: "k:root", type: "FRAME", name: "Card", x: 0, y: 0, detachedInfo: { type: "local", componentId: "comp:k" }, remove() {}, ...props });
      detached.parent = { children: [detached], insertChild(i, n) { this.children.splice(i, 0, n); } };
      // Like Figma, setting a value disconnects the variable it had.
      const wrote = [];
      const instance = makeNode({ id: "k:fresh", type: "INSTANCE", name: "", x: 0, y: 0, resizeWithoutConstraints() {} });
      const values = {
        fills: [{ ...purple(), color: { r: 0.48627451062202454, g: 0.22745098173618317, b: 0.929411768913269 }, boundVariables: { color: { type: "VARIABLE_ALIAS", id: "V:brand" } } }],
        effects: [{ type: "DROP_SHADOW", radius: 8, boundVariables: {} }], cornerRadius: 8, topLeftRadius: 8, itemSpacing: 12,
      };
      for (const k of Object.keys(values)) Object.defineProperty(instance, k, { get: () => values[k], set: (v) => { wrote.push(k); values[k] = v; }, enumerable: true });
      const b = boot({ nodes: { "k:root": detached, "comp:k": { id: "comp:k", type: "COMPONENT", createInstance: () => instance } } });
      const r = await b.get("applyAutofixItem")({ id: "k:root", issueType: "DETACHED_INSTANCE", kind: "detached", candidateId: "" });
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      return { wrote, values };
    };
    const same = { fills: [purple()], effects: [{ type: "DROP_SHADOW", radius: 8 }], cornerRadius: 8, topLeftRadius: 8, itemSpacing: 12 };
    eq((await relink(same)).wrote, [], "nothing changed on the frame");
    const changed = await relink({ ...same, fills: [solid(1, 0, 0)], topLeftRadius: 4 });
    eq(changed.wrote, ["fills", "topLeftRadius"], "only what was changed on the frame");
    eq(changed.values.fills, [solid(1, 0, 0)]);
    eq((await relink({ ...same, fills: [purple(own)] })).wrote, ["fills"], "the frame's own variable");
    eq((await relink({ ...same, fills: [{ ...purple(), color: { r: 0.4862745, g: 0.2313725, b: 0.9294118 } }] })).wrote, ["fills"], "one step of one color channel");
  });

  await test("detached relink replays root layout in order (sizing -> resize -> auto-layout) and skips mixed cornerRadius", async () => {
    const mixed = Symbol("mixed-corner");
    const detached = makeNode({
      id: "r:root", type: "FRAME", name: "Detached", x: 0, y: 0, width: 120, height: 60,
      layoutAlign: "STRETCH", layoutGrow: 1, layoutSizingHorizontal: "FILL", constraints: { horizontal: "MIN", vertical: "MIN" },
      layoutMode: "HORIZONTAL", itemSpacing: 8, paddingLeft: 4, layoutWrap: "NO_WRAP",
      detachedInfo: { type: "local", componentId: "comp:r" }, children: [],
      remove() {},
    });
    const parent = { children: [detached], insertChild(i, n) { this.children.splice(i, 0, n); } };
    detached.parent = parent;
    const order = [];
    const track = (name) => ({ set(v) { order.push(name + "=" + v); this["_" + name] = v; }, get() { return this["_" + name]; }, enumerable: true });
    const instance = makeNode({ id: "r:fresh", type: "INSTANCE", name: "", x: 0, y: 0, children: [],
      layoutAlign: "INHERIT", layoutGrow: 0, layoutSizingHorizontal: "FIXED", constraints: {}, layoutMode: "NONE", itemSpacing: 0, paddingLeft: 0, layoutWrap: "NO_WRAP", cornerRadius: 3,
      resizeWithoutConstraints(w, h) { order.push("resize=" + w + "x" + h); } });
    for (const k of ["layoutAlign", "layoutGrow", "layoutSizingHorizontal", "constraints", "layoutMode", "itemSpacing", "paddingLeft", "cornerRadius"]) {
      const init = instance[k]; delete instance[k]; Object.defineProperty(instance, k, track(k)); instance["_" + k] = init;
    }
    // Original has mixed corners: capture must skip it, leaving the fresh instance's own radius untouched.
    detached.cornerRadius = b0mixed();
    function b0mixed() { return mixed; }
    const comp = { id: "comp:r", type: "COMPONENT", createInstance: () => instance };
    const b = boot({ nodes: { "r:root": detached, "comp:r": comp } });
    b.figma.mixed = mixed;
    const r = await b.get("applyAutofixItem")({ id: "r:root", issueType: "DETACHED_INSTANCE", kind: "detached", candidateId: "" });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    const idx = n => order.findIndex(x => x.startsWith(n));
    const lastResize = order.map(x => x.startsWith("resize")).lastIndexOf(true);
    assert.ok(idx("layoutAlign") >= 0 && idx("constraints") >= 0 && lastResize >= 0 && idx("layoutMode") >= 0, order.join(","));
    assert.ok(idx("constraints") < lastResize && lastResize < idx("layoutMode"), "wrong order: " + order.join(","));
    assert.strictEqual(instance.layoutSizingHorizontal, "FILL");
    assert.strictEqual(instance.itemSpacing, 8);
    assert.strictEqual(instance.paddingLeft, 4);
    assert.strictEqual(instance.cornerRadius, 3, "mixed cornerRadius must not be copied");
    assert.ok(order.includes("resize=120x60"), order.join(","));
  });

  await test("hasRogueFill/hasRogueStroke respect variable bindings (node, paint, gradient stop) and style ids", async () => {
    const b = boot({});
    const rogue = b.get("hasRogueFill"), rogueS = b.get("hasRogueStroke");
    const plain = makeNode({ id: "f:1", type: "RECTANGLE", fills: [solid(1, 0, 0)], fillStyleId: "", strokes: [solid(0, 0, 1)], strokeStyleId: "" });
    assert.strictEqual(rogue(plain), true);
    assert.strictEqual(rogueS(plain), true);
    const nodeBound = makeNode({ id: "f:2", type: "RECTANGLE", fills: [solid(1, 0, 0)], fillStyleId: "", boundVariables: { fills: [{ id: "V:1" }] } });
    assert.strictEqual(rogue(nodeBound), false, "node-level binding");
    const paintBound = makeNode({ id: "f:3", type: "RECTANGLE", fills: [{ ...solid(1, 0, 0), boundVariables: { color: { id: "V:1" } } }], fillStyleId: "" });
    assert.strictEqual(rogue(paintBound), false, "paint-level binding");
    const stopBound = makeNode({ id: "f:4", type: "RECTANGLE", fills: [{ type: "GRADIENT_LINEAR", visible: true, gradientStops: [{ boundVariables: { color: { id: "V:1" } } }] }], fillStyleId: "" });
    assert.strictEqual(rogue(stopBound), false, "gradient-stop binding");
    const styled = makeNode({ id: "f:5", type: "RECTANGLE", fills: [solid(1, 0, 0)], fillStyleId: "S:1" });
    assert.strictEqual(rogue(styled), false, "style id");
    const hidden = makeNode({ id: "f:6", type: "RECTANGLE", fills: [{ ...solid(1, 0, 0), visible: false }], fillStyleId: "" });
    assert.strictEqual(rogue(hidden), false, "invisible fill");
    const strokeBound = makeNode({ id: "f:7", type: "RECTANGLE", strokes: [{ ...solid(0, 0, 1), boundVariables: { color: { id: "V:2" } } }], strokeStyleId: "" });
    assert.strictEqual(rogueS(strokeBound), false, "stroke paint binding");
  });

  await test("runAudit returns the ignored issues themselves (with extras), consistent with summary.ignored", async () => {
    const a = makeNode({ id: "u:1", type: "RECTANGLE", name: "Card", fills: [solid(1, 0, 0)], strokes: [solid(0, 0, 1)], fillStyleId: "", strokeStyleId: "" });
    a.setPluginData("systemic:ignore:ROGUE_STROKE", "1");
    const b = boot({ nodes: { "u:1": a } });
    const { issues, ignoredIssues, summary } = await b.get("runAudit")([a], { scanChildren: false, checkRogueFills: true, checkRogueStrokes: true, checkDetached: false, checkTextStyles: false });
    eq(issues.map(i => i.type), ["ROGUE_FILL"]);
    eq(ignoredIssues.map(i => [i.id, i.type, i.name]), [["u:1", "ROGUE_STROKE", "Card"]]);
    assert.strictEqual(summary.ignored, ignoredIssues.length);
    assert.strictEqual(summary.total, 1, "ignored issues are not counted in total");
  });

  await test("issue:ignore is scoped by type; issue:unignore clears only that type and acks", async () => {
    const a = makeNode({ id: "u:2", type: "RECTANGLE", fills: [solid(1, 0, 0)], strokes: [solid(0, 0, 1)] });
    const b = boot({ nodes: { "u:2": a } });
    await b.send({ type: "issue:ignore", id: "u:2", issueType: "ROGUE_FILL" });
    await b.send({ type: "issue:ignore", id: "u:2", issueType: "ROGUE_STROKE" });
    const resolved = b.posted.filter(m => m.type === "issues:resolved");
    eq(resolved.map(m => m.issueType), ["ROGUE_FILL", "ROGUE_STROKE"]);
    await b.send({ type: "issue:unignore", id: "u:2", issueType: "ROGUE_FILL" });
    assert.strictEqual(a.getPluginData("systemic:ignore:ROGUE_FILL"), "");
    assert.strictEqual(a.getPluginData("systemic:ignore:ROGUE_STROKE"), "1", "other type stays ignored");
    const ack = b.posted.find(m => m.type === "issue:unignored");
    eq([ack.id, ack.issueType, ack.ok], ["u:2", "ROGUE_FILL", true]);
    await b.send({ type: "issue:unignore", id: "missing", issueType: "ROGUE_FILL" });
    assert.strictEqual(b.posted.filter(m => m.type === "issue:unignored").pop().ok, false);
  });

  await test("ignore/unignore reject unknown issue types (no arbitrary pluginData keys)", async () => {
    const a = makeNode({ id: "u:3", type: "RECTANGLE", fills: [solid(1, 0, 0)] });
    const b = boot({ nodes: { "u:3": a } });
    await b.send({ type: "issue:ignore", id: "u:3", issueType: "EVIL_KEY" });
    await b.send({ type: "issue:unignore", id: "u:3", issueType: "EVIL_KEY" });
    eq(Object.keys(a._pd), []);
    assert.strictEqual(b.posted.filter(m => m.type === "issues:resolved" || m.type === "issue:unignored").length, 0);
  });

  await test("nested instance swap is replayed when the original had a different component", async () => {
    const nestedInstance = makeNode({
      id: "d2:nested", type: "INSTANCE", name: "Icon",
      getMainComponentAsync: async () => ({ id: "comp:old" }),
    });
    const detached = makeNode({
      id: "d2:root", type: "FRAME", name: "Detached", x: 0, y: 0, width: 10, height: 10,
      detachedInfo: { type: "local", componentId: "comp:1" },
      children: [nestedInstance],
      remove() {},
    });
    const parent = { children: [detached], insertChild(i, n) { this.children.splice(i, 0, n); } };
    detached.parent = parent;

    let swappedTo = null;
    const freshNestedInstance = makeNode({
      id: "fresh2:nested", type: "INSTANCE", name: "Icon",
      getMainComponentAsync: async () => ({ id: "comp:default" }),
      swapComponent(c) { swappedTo = c.id; },
    });
    const instance = makeNode({ id: "fresh2:root", type: "INSTANCE", name: "", x: 0, y: 0, children: [freshNestedInstance], resizeWithoutConstraints() {} });
    const comp = { id: "comp:1", type: "COMPONENT", createInstance: () => instance };
    const oldComp = { id: "comp:old", type: "COMPONENT" };

    const b = boot({ nodes: { "d2:root": detached, "comp:1": comp, "comp:old": oldComp } });
    const r = await b.get("applyAutofixItem")({ id: "d2:root", issueType: "DETACHED_INSTANCE", kind: "detached", candidateId: "" });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(swappedTo, "comp:old", "swapComponent was not called with the original component id");
  });

  // ---------- 4. Scan cancel ----------
  await test("scanCancelRequested mid-loop makes runAudit stop early and report canceled:true", async () => {
    const many = Array.from({ length: 10 }, (_, i) => makeNode({ id: "c:" + i, type: "RECTANGLE", fills: [solid(1, 0, 0)] }));
    const nodesMap = {}; for (const n of many) nodesMap[n.id] = n;
    const b = boot({ nodes: nodesMap, selection: many });
    // Set the module-level flag directly (as if a cancel message arrived mid-scan) and call runAudit itself,
    // bypassing the run-audit handler (which resets the flag at the start of every new user-initiated scan).
    b.ctx.eval ? null : null;
    vm.runInContext("scanCancelRequested = true;", b.ctx);
    const runAudit = b.get("runAudit");
    const { issues, canceled } = await runAudit(many, { scanChildren: false, checkRogueFills: true, checkRogueStrokes: false, checkDetached: false, checkTextStyles: false });
    assert.strictEqual(canceled, true);
    assert.strictEqual(issues.length, 0, "no nodes should have been processed before the break");
  });

  await test("the start screen hears what is selected, once per burst of changes", async () => {
    const nodes = {};
    for (const [id, type, name] of [["f:1", "FRAME", "Login"], ["f:2", "FRAME", "Home"], ["f:3", "FRAME", "Cart"], ["f:4", "FRAME", "Pay"], ["t:1", "TEXT", "Label"]]) nodes[id] = { id, type, name };
    const b = boot({ nodes, selection: [nodes["f:1"], nodes["f:2"], nodes["f:3"], nodes["f:4"]] });
    const last = () => JSON.parse(JSON.stringify(b.posted.filter(m => m.type === "selection").pop()));
    await b.send({ type: "get-selection" });
    eq(last(), { type: "selection", count: 4, noun: "frame", names: ["Login", "Home", "Cart"], pageEmpty: false });
    b.posted.length = 0;
    b.figma.currentPage.selection = [nodes["f:1"], nodes["t:1"]];
    b.handlers.selectionchange(); b.handlers.selectionchange(); b.handlers.currentpagechange();
    await new Promise(r => setTimeout(r, 90));
    eq(b.posted.length, 1);
    eq([last().count, last().noun], [2, "layer"]);
    b.figma.currentPage = { id: "p2", name: "Empty", selection: [], children: [] };
    await b.send({ type: "get-selection" });
    eq([last().count, last().names.length, last().pageEmpty], [0, 0, true]);
  });

  await test("a scan can cover the whole page, or the last area again", async () => {
    const paint = [solid(1, 0, 0)];
    const nodes = {};
    for (const id of ["w:1", "w:2", "w:3"]) nodes[id] = { id, type: "RECTANGLE", name: id, fills: paint, strokes: [], x: 0, visible: true, getPluginData: () => "", parent: null };
    const b = boot({ nodes });
    const options = { scanChildren: true, checkRogueFills: true, checkRogueStrokes: false, checkDetached: false, checkTextStyles: false };
    const ids = async (scope) => {
      b.posted.length = 0;
      await b.send({ type: "run-audit", options, scope });
      const reply = b.posted.find(m => m.type === "audit-result" || m.type === "no-selection");
      return reply.type === "no-selection" ? reply.type : Array.from(reply.issues, i => i.id);
    };
    eq(await ids(undefined), "no-selection");
    eq(await ids("page"), ["w:1", "w:2", "w:3"]);
    // Scanning the page again includes what was added to it, wherever the user is now.
    const page = b.figma.currentPage;
    nodes["w:4"] = Object.assign({}, nodes["w:3"], { id: "w:4", name: "w:4" });
    page.children.push(nodes["w:4"]);
    eq(await ids("last"), ["w:1", "w:2", "w:3", "w:4"]);
    eq(await ids("last"), ["w:1", "w:2", "w:3", "w:4"]);
    b.figma.currentPage.selection = [nodes["w:2"]];
    eq(await ids(undefined), ["w:2"]);
    b.figma.currentPage.selection = [];
    eq(await ids("last"), ["w:2"]);
  });

  await test("a fresh run-audit is not canceled by a stale flag from a previous cancel", async () => {
    const n = makeNode({ id: "c2:1", type: "RECTANGLE", fills: [solid(1, 0, 0)] });
    const b = boot({ nodes: { "c2:1": n }, selection: [n] });
    b.send({ type: "run-audit:cancel" });
    await b.send({ type: "run-audit", options: { scanChildren: false, checkRogueFills: true, checkRogueStrokes: false, checkDetached: false, checkTextStyles: false } });
    b.posted.length = 0;
    await b.send({ type: "run-audit", options: { scanChildren: false, checkRogueFills: true, checkRogueStrokes: false, checkDetached: false, checkTextStyles: false } });
    const r = b.posted.find(m => m.type === "audit-result");
    assert.strictEqual(r.canceled, false);
    eq(r.issues.map(i => i.id), ["c2:1"]);
  });

  // ---------- 5. select-nodes ----------
  await test("select-nodes selects and zooms to multiple resolved nodes", async () => {
    const a = makeNode({ id: "s:1", type: "RECTANGLE", x: 0, y: 0 });
    const b2 = makeNode({ id: "s:2", type: "RECTANGLE", x: 10, y: 10 });
    const b = boot({ nodes: { "s:1": a, "s:2": b2 } });
    let zoomed = null;
    b.figma.viewport.scrollAndZoomIntoView = (nodes) => { zoomed = nodes.map(n => n.id); };
    await b.send({ type: "select-nodes", ids: ["s:1", "s:2", "s:missing"] });
    eq(b.figma.currentPage.selection.map(n => n.id).sort(), ["s:1", "s:2"]);
    eq((zoomed || []).sort(), ["s:1", "s:2"]);
    const status = b.posted.find(m => m.type === "select-nodes:status");
    assert.strictEqual(status.status, "done");
    assert.strictEqual(status.count, 2);
  });

  await test("select-nodes with no valid ids reports an error status", async () => {
    const b = boot({ nodes: {} });
    await b.send({ type: "select-nodes", ids: ["missing:1"] });
    const status = b.posted.find(m => m.type === "select-nodes:status");
    assert.strictEqual(status.status, "error");
  });

  // ---------- 6. Candidate preview ----------
  await test("autofix:candidates computes real candidates", async () => {
    const node = makeNode({ id: "f:1", type: "TEXT", fontName: { family: "Inter", style: "Regular" }, fontSize: 14, characters: "hi", textStyleId: "", lineHeight: { unit: "AUTO" }, letterSpacing: { unit: "PIXELS", value: 0 } });
    const b = boot({ nodes: { "f:1": node } });
    b.figma.getLocalTextStylesAsync = async () => [{ id: "S1", name: "Body", fontName: { family: "Inter", style: "Regular" }, fontSize: 14, lineHeight: { unit: "AUTO" }, letterSpacing: { unit: "PIXELS", value: 0 } }];
    await b.send({ type: "autofix:candidates", id: "f:1", kind: "text", key: "f:1:text" });
    const m = b.posted.find(x => x.type === "autofix:candidates");
    assert.strictEqual("locked" in m, false, "no entitlement flag on the wire anymore");
    assert.strictEqual(m.candidates.length, 1, "free user did not receive real candidates");
    assert.strictEqual(m.recommendedId, "textstyle:S1");
  });

  // ---------- 7. Scanner options persistence ----------
  await test("options:save persists (debounced) and get-saved-options reads it back", async () => {
    const b = boot();
    const opts = { scanChildren: false, checkRogueFills: true, checkRogueStrokes: false, checkDetached: true, checkTextStyles: false, ignoreDocLayers: false, checkSpacing: true, checkRadius: false, checkEffects: true };
    await b.send({ type: "options:save", options: opts });
    await tick(400);
    eq(b.store.get("systemic_scanner_options_v1"), opts);
    b.posted.length = 0;
    await b.send({ type: "get-saved-options" });
    const m = b.posted.find(x => x.type === "saved-options");
    eq(m.options, opts);
  });

  await test("get-saved-options returns null when nothing was ever saved", async () => {
    const b = boot();
    await b.send({ type: "get-saved-options" });
    const m = b.posted.find(x => x.type === "saved-options");
    assert.strictEqual(m.options, null);
  });

  // ---------- regression: all 4 issue types still counted correctly post-refactor ----------
  await test("regression: unstyled text still counts toward elementsWithIssues (not skipped by the addIssue refactor)", async () => {
    const t = makeNode({ id: "r:1", type: "TEXT", name: "T", textStyleId: "", fontName: { family: "Inter", style: "Regular" }, fontSize: 12, lineHeight: { unit: "AUTO" }, letterSpacing: { unit: "PIXELS", value: 0 }, characters: "hi" });
    const b = boot({ nodes: { "r:1": t } });
    const runAudit = b.get("runAudit");
    const { summary } = await runAudit([t], { scanChildren: false, checkRogueFills: false, checkRogueStrokes: false, checkDetached: false, checkTextStyles: true });
    assert.strictEqual(summary.unstyledText, 1);
    assert.strictEqual(summary.elementsWithIssues, 1);
    assert.strictEqual(summary.ignored, 0);
  });

  await test("regression: detached instance issue still reported with detachedComponentName via addIssue", async () => {
    const comp = makeNode({ id: "r:comp", type: "COMPONENT", name: "Comp" });
    const d = makeNode({ id: "r:2", type: "FRAME", name: "D", detachedInfo: { type: "local", componentId: "r:comp" } });
    const b = boot({ nodes: { "r:2": d, "r:comp": comp } });
    const runAudit = b.get("runAudit");
    const { issues, summary } = await runAudit([d], { scanChildren: false, checkRogueFills: false, checkRogueStrokes: false, checkDetached: true, checkTextStyles: false });
    assert.strictEqual(summary.detached, 1);
    assert.strictEqual(issues[0].detachedComponentName, "Comp");
  });

  await test("regression: all four issue types in one scan produce correct independent counts", async () => {
    const fill = makeNode({ id: "r:3", type: "RECTANGLE", fills: [solid(1, 0, 0)] });
    const stroke = makeNode({ id: "r:4", type: "RECTANGLE", fills: [], strokes: [solid(0, 1, 0)] });
    const text = makeNode({ id: "r:5", type: "TEXT", textStyleId: "", fontName: { family: "Inter", style: "Regular" }, fontSize: 12, lineHeight: { unit: "AUTO" }, letterSpacing: { unit: "PIXELS", value: 0 }, characters: "x" });
    const comp = makeNode({ id: "r:comp2", type: "COMPONENT" });
    const detached = makeNode({ id: "r:6", type: "FRAME", detachedInfo: { type: "local", componentId: "r:comp2" } });
    const nodes = { "r:3": fill, "r:4": stroke, "r:5": text, "r:6": detached, "r:comp2": comp };
    const b = boot({ nodes });
    const runAudit = b.get("runAudit");
    const { summary } = await runAudit([fill, stroke, text, detached], { scanChildren: false, checkRogueFills: true, checkRogueStrokes: true, checkDetached: true, checkTextStyles: true });
    assert.strictEqual(summary.rogueFills, 1);
    assert.strictEqual(summary.rogueStrokes, 1);
    assert.strictEqual(summary.unstyledText, 1);
    assert.strictEqual(summary.detached, 1);
    assert.strictEqual(summary.total, 4);
    assert.strictEqual(summary.elementsWithIssues, 4);
  });

  // ---------- canvas chrome: slots, sections, component-set borders (Simple Design System audit) ----------
  const ALL = { scanChildren: true, checkRogueFills: true, checkRogueStrokes: true, checkDetached: true, checkTextStyles: true };

  await test("a SLOT with detachedInfo is not reported as detached, but its children are still audited", async () => {
    const comp = makeNode({ id: "s:comp", type: "COMPONENT", name: "AI Chatbot" });
    const inside = makeNode({ id: "s:2", type: "RECTANGLE", fills: [solid(1, 0, 0)] });
    const slot = makeNode({ id: "s:1", type: "SLOT", name: "Container", fills: [], strokes: [], detachedInfo: { type: "local", componentId: "s:comp" }, children: [inside] });
    const b = boot({ nodes: { "s:1": slot, "s:2": inside, "s:comp": comp } });
    const { issues, summary } = await b.get("runAudit")([slot], ALL);
    assert.strictEqual(summary.detached, 0);
    eq(issues.map(i => i.id + ":" + i.type), ["s:2:ROGUE_FILL"]);
  });

  await test("Figma's default dashed violet component-set border is not a rogue stroke; children still are", async () => {
    const border = solid(151 / 255, 71 / 255, 1);
    const child = makeNode({ id: "cs:2", type: "COMPONENT", fills: [], strokes: [solid(0, 0, 0)] });
    const set = makeNode({ id: "cs:1", type: "COMPONENT_SET", fills: [], strokes: [border], dashPattern: [10, 5], children: [child] });
    const b = boot({ nodes: { "cs:1": set, "cs:2": child } });
    const { issues } = await b.get("runAudit")([set], ALL);
    eq(issues.map(i => i.id + ":" + i.type), ["cs:2:ROGUE_STROKE"]);
  });

  await test("a component set restyled with a different border color is still audited", async () => {
    const set = makeNode({ id: "cs:3", type: "COMPONENT_SET", fills: [], strokes: [solid(1, 0, 0)] });
    const b = boot({ nodes: { "cs:3": set } });
    const { issues } = await b.get("runAudit")([set], ALL);
    eq(issues.map(i => i.type), ["ROGUE_STROKE"]);
  });

  await test("a SECTION's own fill and stroke are skipped; its children are audited", async () => {
    const child = makeNode({ id: "sec:2", type: "RECTANGLE", fills: [solid(1, 0, 0)] });
    const section = makeNode({ id: "sec:1", type: "SECTION", fills: [solid(0.96, 0.96, 0.96)], strokes: [Object.assign(solid(0, 0, 0), { opacity: 0.1 })], children: [child] });
    const b = boot({ nodes: { "sec:1": section, "sec:2": child } });
    const { issues, summary } = await b.get("runAudit")([section], ALL);
    eq(issues.map(i => i.id + ":" + i.type), ["sec:2:ROGUE_FILL"]);
    assert.strictEqual(summary.total, summary.elementsWithIssues);
  });

  // ---------- text style from the main component (Footer mobile titles) ----------
  const textProps = (style) => ({ fontName: { family: "Inter", style }, fontSize: 16, lineHeight: { unit: "PIXELS", value: 22 }, letterSpacing: { unit: "PIXELS", value: 0 }, characters: "Use cases" });
  const bodyStrong = { id: "S:body-strong", type: "TEXT", name: "Body Strong", fontName: { family: "Inter", style: "Semi Bold" }, fontSize: 16, lineHeight: { unit: "PIXELS", value: 22 }, letterSpacing: { unit: "PIXELS", value: 0 } };

  // The layer inside an instance of the component that holds the source layer.
  const inInstance = (source, layer, remote = false) => {
    const main = makeNode({ id: "2087:1", type: "COMPONENT", remote, children: [source] });
    makeNode({ id: layer.id.slice(1).split(";")[0], type: "INSTANCE", getMainComponentAsync: async () => main, children: [layer] });
  };

  await test("an overridden text layer inside an instance suggests its main component's style, but Fix all won't auto-apply it", async () => {
    const source = makeNode({ id: "2087:8486", type: "TEXT", textStyleId: bodyStrong.id, ...textProps("Semi Bold") });
    const layer = makeNode({ id: "I321:11146;2087:8486", type: "TEXT", textStyleId: "", ...textProps("Bold") });
    inInstance(source, layer);
    const b = boot({ nodes: { [source.id]: source, [layer.id]: layer } });
    b.figma.getStyleByIdAsync = async (id) => (id === bodyStrong.id ? bodyStrong : null);
    b.figma.getLocalTextStylesAsync = async () => [bodyStrong];
    const r = await b.get("findTextCandidates")(layer);
    assert.strictEqual(r.candidates[0].id, "textstyle:" + bodyStrong.id);
    assert.strictEqual(r.candidates[0].note, "From main component");
    assert.strictEqual(r.suggestedId, "textstyle:" + bodyStrong.id);
    assert.strictEqual(r.recommendedId, null, "a weight-changing style must not be auto-applied");
  });

  await test("when the main component's style also matches the layer exactly, it is the recommendation", async () => {
    const source = makeNode({ id: "2087:9000", type: "TEXT", textStyleId: bodyStrong.id, ...textProps("Semi Bold") });
    const layer = makeNode({ id: "I1:1;2087:9000", type: "TEXT", textStyleId: "", ...textProps("Semi Bold") });
    inInstance(source, layer);
    const b = boot({ nodes: { [source.id]: source, [layer.id]: layer } });
    b.figma.getStyleByIdAsync = async (id) => (id === bodyStrong.id ? bodyStrong : null);
    b.figma.getLocalTextStylesAsync = async () => [bodyStrong];
    const r = await b.get("findTextCandidates")(layer);
    assert.strictEqual(r.recommendedId, "textstyle:" + bodyStrong.id);
    assert.strictEqual(r.suggestedId, null);
  });

  await test("the main component's style is found in a library component too, whose layers have other ids here", async () => {
    const source = makeNode({ id: "1:77", name: "Label", type: "TEXT", textStyleId: bodyStrong.id, ...textProps("Semi Bold") });
    const layer = makeNode({ id: "I1:1;2087:9000", name: "Label", type: "TEXT", textStyleId: "", ...textProps("Bold") });
    inInstance(source, layer, true);
    const b = boot({ nodes: { [layer.id]: layer } });
    b.figma.getStyleByIdAsync = async (id) => (id === bodyStrong.id ? bodyStrong : null);
    const r = await b.get("findTextCandidates")(layer);
    assert.strictEqual(r.suggestedId, "textstyle:" + bodyStrong.id);
  });

  await test("issues carry nodeType, a readable value, and which text props are variable-bound", async () => {
    const rect = makeNode({ id: "v:1", type: "RECTANGLE", fills: [Object.assign(solid(0.96, 0.96, 0.96), { opacity: 1 })] });
    const price = makeNode({ id: "v:2", type: "TEXT", textStyleId: "", ...textProps("Bold"), characters: "50",
      boundVariables: { fontSize: [{ type: "VARIABLE_ALIAS", id: "x" }], fontFamily: [{ type: "VARIABLE_ALIAS", id: "y" }], fontWeight: [{ type: "VARIABLE_ALIAS", id: "z" }] } });
    const b = boot({ nodes: { "v:1": rect, "v:2": price } });
    const { issues } = await b.get("runAudit")([rect, price], ALL);
    const fill = issues.find(i => i.id === "v:1"), text = issues.find(i => i.id === "v:2");
    assert.strictEqual(fill.nodeType, "RECTANGLE");
    assert.strictEqual(fill.value, "#F5F5F5 100%");
    assert.strictEqual(text.value, "Inter Bold 16");
    eq(text.boundTextProps, ["family", "size", "weight"]);
  });

  // ---------- Material 3 kit audit: nested detached, unreachable libraries, gradients, doc layers ----------
  const lib = (key) => ({ type: "library", componentKey: key });

  await test("a detached frame inside another detached frame is folded into the outermost one", async () => {
    const c = makeNode({ id: "n:3", type: "FRAME", name: "Item 01", detachedInfo: lib("k1") });
    const bNode = makeNode({ id: "n:2", type: "FRAME", name: "Title header", detachedInfo: lib("k2"), children: [c] });
    const a = makeNode({ id: "n:1", type: "FRAME", name: "Section 1", detachedInfo: lib("k1"), children: [bNode] });
    const b = boot({ nodes: { "n:1": a, "n:2": bNode, "n:3": c } });
    const { issues, summary } = await b.get("runAudit")([a], ALL);
    eq(issues.map(i => i.id), ["n:1"]);
    eq(issues[0].nestedDetached.map(n => n.name), ["Title header", "Item 01"]);
    assert.strictEqual(summary.detached, 1);
    assert.strictEqual(summary.nestedDetached, 2);
    assert.strictEqual(summary.elementsWithIssues, 1);
  });

  await test("frames detached from an unreachable library are named from their frames, never 'Library component'", async () => {
    const frames = ["Card 01", "Card 02", "Card"].map((name, i) => makeNode({ id: "u:" + i, type: "FRAME", name, detachedInfo: lib("cardKey") }));
    const other = makeNode({ id: "u:9", type: "FRAME", name: "Chrome browser bar", detachedInfo: lib("barKey") });
    const nodes = Object.fromEntries([...frames, other].map(n => [n.id, n]));
    const b = boot({ nodes });
    b.figma.importComponentByKeyAsync = async (key) => { throw new Error(`Component with key "${key}" not found`); };
    const { issues, summary } = await b.get("runAudit")([...frames, other], ALL);
    eq(issues.map(i => i.detachedComponentName), ["Card", "Card", "Card", "Chrome browser bar"]);
    assert.ok(issues.every(i => i.detachedSourceMissing === true));
    eq(issues.map(i => i.detachedSourceKey), ["lib:cardKey", "lib:cardKey", "lib:cardKey", "lib:barKey"]);
    assert.strictEqual(summary.detachedSources, 2);
  });

  await test("a reachable source keeps the component's name and is relinkable", async () => {
    const comp = makeNode({ id: "rc:comp", type: "COMPONENT", name: "Section header" });
    const d = makeNode({ id: "rc:1", type: "FRAME", name: "Header", detachedInfo: { type: "local", componentId: "rc:comp" } });
    const b = boot({ nodes: { "rc:1": d, "rc:comp": comp } });
    const { issues } = await b.get("runAudit")([d], ALL);
    assert.strictEqual(issues[0].detachedComponentName, "Section header");
    assert.strictEqual(issues[0].detachedSourceMissing, false);
  });

  await test("gradient-only paints are counted as informational, not rogue; a solid next to a gradient still is", async () => {
    const grad = { type: "GRADIENT_LINEAR", visible: true, gradientStops: [{ color: { r: 0, g: 0, b: 0, a: 0 }, position: 0 }, { color: { r: 0, g: 0, b: 0, a: 0.6 }, position: 1 }] };
    const scrim = makeNode({ id: "g:1", type: "FRAME", name: "Content", fills: [grad], strokes: [] });
    const mixedPaints = makeNode({ id: "g:2", type: "FRAME", name: "Mixed", fills: [grad, solid(1, 0, 0)], strokes: [] });
    const b = boot({ nodes: { "g:1": scrim, "g:2": mixedPaints } });
    const { issues, summary } = await b.get("runAudit")([scrim, mixedPaints], ALL);
    eq(issues.map(i => i.id + ":" + i.type), ["g:2:ROGUE_FILL"]);
    assert.strictEqual(summary.gradients, 1);
    assert.strictEqual(b.get("hasRogueFill")(scrim), false, "issues:validate must agree with the scan");
  });

  await test("documentation layers on a section are skipped by default, scanned when the option is off or when selected directly", async () => {
    const docText = makeNode({ id: "d:t1", type: "TEXT", name: "Component name", textStyleId: "", ...textProps("Regular") });
    const header = makeNode({ id: "d:h", type: "INSTANCE", name: "Header", fills: [], strokes: [], children: [docText] });
    const uiText = makeNode({ id: "d:t2", type: "TEXT", name: "9:30", textStyleId: "", ...textProps("Medium") });
    const screen = makeNode({ id: "d:s", type: "COMPONENT", name: "Examples/Header-Mobile", fills: [], strokes: [], children: [uiText] });
    const section = makeNode({ id: "d:sec", type: "SECTION", name: "", fills: [], strokes: [], children: [header, screen] });
    const b = boot({ nodes: { "d:sec": section, "d:h": header, "d:s": screen, "d:t1": docText, "d:t2": uiText } });
    const runAudit = b.get("runAudit");
    const on = await runAudit([section], ALL);
    eq(on.issues.map(i => i.id), ["d:t2"]);
    assert.strictEqual(on.summary.docLayers, 1);
    const off = await runAudit([section], Object.assign({}, ALL, { ignoreDocLayers: false }));
    eq(off.issues.map(i => i.id).sort(), ["d:t1", "d:t2"]);
    const direct = await runAudit([header], ALL);
    eq(direct.issues.map(i => i.id), ["d:t1"]);
  });

  // ---------- Spacing, radius and effects ----------
  const COL = { id: "c1", name: "Size", modes: [{ modeId: "m1", name: "Value" }], defaultModeId: "m1" };
  // resolveForConsumer returns the value for the consumer's mode, like Figma does.
  const num = (name, value, scopes = ["GAP"], extra = {}) => Object.assign({
    id: "V:" + name, name, resolvedType: "FLOAT", scopes, variableCollectionId: "c1", valuesByMode: { m1: value }, remote: false,
    resolveForConsumer: (n) => ({ value: typeof value === "object" ? value[n.mode || "m1"] : value, resolvedType: "FLOAT" }),
  }, extra);
  const SPACE = [num("space/200", 8), num("space/300", 12), num("space/400", 16), num("space/600", 24)];
  const kid = (id, extra) => makeNode(Object.assign({ id, type: "RECTANGLE" }, extra));
  const frame = (id, props = {}) => makeNode(Object.assign({
    id, type: "FRAME", name: "Card", fills: [], strokes: [], effects: [], effectStyleId: "", width: 300, height: 200,
    layoutMode: "VERTICAL", layoutWrap: "NO_WRAP", primaryAxisAlignItems: "MIN", itemSpacing: 0,
    paddingTop: 0, paddingRight: 0, paddingBottom: 0, paddingLeft: 0,
    topLeftRadius: 0, topRightRadius: 0, bottomRightRadius: 0, bottomLeftRadius: 0,
    boundVariables: {}, children: [kid(id + "a"), kid(id + "b")],
    setBoundVariable(f, v) { if (!v) { delete this.boundVariables[f]; return; } this.boundVariables = Object.assign({}, this.boundVariables, { [f]: { type: "VARIABLE_ALIAS", id: v.id } }); this[f] = v.resolveForConsumer(this).value; },
    async setEffectStyleIdAsync(sid) { this.effectStyleId = sid; },
  }, props));
  const pad = (t, r, b, l) => ({ paddingTop: t, paddingRight: r, paddingBottom: b, paddingLeft: l });
  const corners = (a, b, c, d) => ({ topLeftRadius: a, topRightRadius: b, bottomRightRadius: c, bottomLeftRadius: d });
  const shadow = (y, blur, a = 0.25) => ({ type: "DROP_SHADOW", visible: true, color: { r: 0, g: 0, b: 0, a }, offset: { x: 0, y }, radius: blur, spread: 0, blendMode: "NORMAL", boundVariables: {} });
  const linesOf = (b, node, type) => { const i = b.get("getTokenIssueState")(node, type).issue; return i ? i.lines.map(l => `${l.label} ${l.text}`) : []; };

  await test("spacing: one line per decision (gap, vertical, horizontal, or each side)", async () => {
    const b = boot();
    const L = (props) => linesOf(b, frame("s", props), "HARDCODED_SPACING");
    eq(L({ itemSpacing: 12, ...pad(16, 24, 16, 24) }), ["Gap 12", "Padding vertical 16", "Padding horizontal 24"]);
    eq(L(pad(16, 16, 16, 16)), ["Padding 16"]);
    eq(L(pad(1, 2, 3, 4)), ["Padding top 1", "Padding bottom 3", "Padding left 4", "Padding right 2"]);
    eq(L(pad(16, 0, 0, 0)), ["Padding top 16"]);
    eq(L({ layoutWrap: "WRAP", itemSpacing: 8, counterAxisSpacing: 8 }), ["Gap 8"]);
    eq(L({ layoutWrap: "WRAP", itemSpacing: 8, counterAxisSpacing: 4 }), ["Gap 8", "Wrap gap 4"]);
    eq(L({ layoutMode: "GRID", gridRowCount: 2, gridColumnCount: 2, gridRowGap: 8, gridColumnGap: 16 }), ["Row gap 8", "Column gap 16"]);
  });

  await test("spacing: values with no effect, zeros and canvas chrome are not issues", async () => {
    const b = boot();
    const L = (props) => linesOf(b, frame("s", props), "HARDCODED_SPACING");
    eq(L({ layoutMode: "NONE", itemSpacing: 12, ...pad(8, 8, 8, 8) }), []);
    eq(L({ itemSpacing: 12, primaryAxisAlignItems: "SPACE_BETWEEN" }), []);
    eq(L({ itemSpacing: 10, children: [kid("only")] }), []);
    eq(L({ itemSpacing: 10, children: [kid("x"), kid("y", { layoutPositioning: "ABSOLUTE" })] }), []);
    eq(L({ itemSpacing: -8 }), []);
    eq(L({ type: "COMPONENT_SET", itemSpacing: 40, ...pad(40, 40, 40, 40) }), []);
  });

  await test("spacing: bound sides drop out, the hardcoded ones stay", async () => {
    const b = boot();
    const bound = (...f) => Object.fromEntries(f.map(k => [k, { type: "VARIABLE_ALIAS", id: "x" }]));
    eq(linesOf(b, frame("s", { itemSpacing: 12, ...pad(16, 24, 16, 24), boundVariables: bound("itemSpacing", "paddingTop") }), "HARDCODED_SPACING"), ["Padding bottom 16", "Padding horizontal 24"]);
  });

  await test("radius: equal corners are one line, pairs and single corners are named", async () => {
    const b = boot();
    const L = (...c) => linesOf(b, frame("r", corners(...c)), "HARDCODED_RADIUS");
    eq(L(8, 8, 8, 8), ["Radius 8"]);
    eq(L(16, 16, 0, 0), ["Radius top 16"]);
    eq(L(8, 0, 0, 8), ["Radius left 8"]);
    eq(L(8, 0, 0, 0), ["Radius top left 8"]);
    eq(L(0, 0, 0, 0), []);
    eq(linesOf(b, frame("cs", { type: "COMPONENT_SET", ...corners(5, 5, 5, 5) }), "HARDCODED_RADIUS"), []);
    eq(linesOf(b, makeNode({ id: "e", type: "ELLIPSE", cornerRadius: 8 }), "HARDCODED_RADIUS"), []);
  });

  await test("effects: visible ones without a style or variable", async () => {
    const b = boot();
    const L = (props) => linesOf(b, frame("e", props), "UNSTYLED_EFFECT");
    eq(L({ effects: [shadow(4, 8)] }), ["Drop shadow 0 4 8"]);
    eq(L({ effects: [{ type: "BACKGROUND_BLUR", visible: true, radius: 12 }] }), ["Backdrop blur 12"]);
    eq(L({ effects: [shadow(4, 8), shadow(1, 2)] }), ["2 shadows "]);
    eq(L({ effects: [shadow(4, 8)], effectStyleId: "S:1" }), []);
    eq(L({ effects: [Object.assign(shadow(4, 8), { visible: false })] }), []);
    eq(L({ effects: [Object.assign(shadow(4, 8), { boundVariables: { radius: { type: "VARIABLE_ALIAS", id: "x" } } })] }), []);
  });

  await test("a scan counts the three checks separately, and each can be switched off", async () => {
    const f = frame("a", { itemSpacing: 12, ...corners(8, 8, 8, 8), effects: [shadow(4, 8)] });
    const b = boot({ nodes: { a: f } });
    const run = b.get("runAudit");
    const on = await run([f], ALL);
    eq(on.issues.map(i => i.type), ["HARDCODED_SPACING", "HARDCODED_RADIUS", "UNSTYLED_EFFECT"]);
    eq([on.summary.spacing, on.summary.radius, on.summary.effects, on.summary.elementsWithIssues], [1, 1, 1, 1]);
    assert.strictEqual(on.issues[0].value, "Gap 12");
    const off = await run([f], Object.assign({}, ALL, { checkSpacing: false, checkRadius: false, checkEffects: false }));
    assert.strictEqual(off.summary.total, 0);
  });

  const candidatesFor = async (b, id, kind) => {
    b.posted.length = 0;
    await b.send({ type: "autofix:candidates", id, kind, key: `${id}:${kind}` });
    return b.posted.find(m => m.type === "autofix:candidates").lines;
  };

  await test("matching: exact tokens per line; an off-scale value gets the nearest below and above", async () => {
    const f = frame("m", { itemSpacing: 12, ...pad(14, 24, 14, 24) });
    const b = boot({ nodes: { m: f }, collections: [COL], numbers: SPACE });
    const lines = await candidatesFor(b, "m", "spacing");
    eq(lines.map(l => l.candidates.map(c => `${c.name} ${c.exact ? "exact" : c.delta}`)), [["space/300 exact"], ["space/300 −2", "space/400 +2"], ["space/600 exact"]]);
  });

  await test("matching: only tokens meant for the property are offered", async () => {
    const f = frame("m", { itemSpacing: 16, ...corners(16, 16, 16, 16) });
    const numbers = [
      num("font/size/16", 16, ["ALL_SCOPES"]), num("radius/16", 16, ["ALL_SCOPES"]), num("size/16", 16, ["ALL_SCOPES"]), num("icon/sm", 16, ["WIDTH_HEIGHT"]),
      num("primitive/16", 16, []), num("_space/16", 16), num("padding/card", 16), num("gap/card", 16),
    ];
    const b = boot({ nodes: { m: f }, collections: [COL], numbers });
    eq((await candidatesFor(b, "m", "spacing"))[0].candidates.map(c => c.name), ["gap/card", "padding/card", "size/16"]);
    eq((await candidatesFor(b, "m", "radius"))[0].candidates.map(c => c.name), ["radius/16", "size/16"]);
  });

  await test("matching follows the layer's variable mode", async () => {
    const f = frame("m", { itemSpacing: 8, mode: "compact" });
    const b = boot({ nodes: { m: f }, collections: [COL], numbers: [num("space/md", { m1: 16, compact: 8 }), num("space/sm", { m1: 8, compact: 4 })] });
    eq((await candidatesFor(b, "m", "spacing"))[0].candidates.map(c => c.name), ["space/md"]);
  });

  await test("a fully round radius matches the full token whatever the number; 60 isn't offered 999", async () => {
    const numbers = [num("radius/48", 48, ["CORNER_RADIUS"]), num("radius/full", 999, ["CORNER_RADIUS"])];
    const pill = frame("p", { height: 40, ...corners(1000, 1000, 1000, 1000) });
    const imported = frame("i", { height: 40, ...corners(33554400, 33554400, 33554400, 33554400) });
    const big = frame("q", { width: 600, height: 600, ...corners(60, 60, 60, 60) });
    const b = boot({ nodes: { p: pill, q: big, i: imported }, collections: [COL], numbers });
    eq((await candidatesFor(b, "p", "radius"))[0].candidates.map(c => c.name + c.exact), ["radius/fulltrue"]);
    const [line] = await candidatesFor(b, "i", "radius");
    eq([line.text, line.candidates.map(c => c.name)], ["Full", ["radius/full"]]);
    eq((await candidatesFor(b, "q", "radius"))[0].candidates.map(c => c.name), ["radius/48"]);
  });

  await test("effects match a style exactly, or offer the closest of the same kind", async () => {
    const styles = [
      { id: "S:1", name: "elevation/1", type: "EFFECT", effects: [shadow(1, 2)] },
      { id: "S:3", name: "elevation/3", type: "EFFECT", effects: [shadow(4, 8)] },
      { id: "S:b", name: "blur/12", type: "EFFECT", effects: [{ type: "LAYER_BLUR", visible: true, radius: 12 }] },
    ];
    const a = frame("a", { effects: [shadow(4, 8)] });
    const c = frame("c", { effects: [shadow(4, 10)] });
    const b = boot({ nodes: { a, c }, effectStyles: styles });
    eq((await candidatesFor(b, "a", "effect"))[0].candidates.map(x => x.name + ":" + x.exact), ["elevation/3:true"]);
    eq((await candidatesFor(b, "c", "effect"))[0].candidates.map(x => x.name + ":" + x.exact), ["elevation/3:false", "elevation/1:false"]);
    await b.send({ type: "autofix:apply", id: "a", issueType: "UNSTYLED_EFFECT", kind: "effect", bindings: [{ line: "effects", text: "0 4 8", candidateId: "effectstyle:S:3" }] });
    assert.strictEqual(a.effectStyleId, "S:3");
  });

  await test("Fix binds the chosen lines on every side they cover and reports what's left", async () => {
    const f = frame("x", { itemSpacing: 12, ...pad(14, 24, 14, 24) });
    const b = boot({ nodes: { x: f }, collections: [COL], numbers: SPACE });
    await b.send({ type: "autofix:apply", id: "x", issueType: "HARDCODED_SPACING", kind: "spacing", bindings: [
      { line: "itemSpacing", text: "12", candidateId: "V:space/300" },
      { line: "paddingLeft+paddingRight", text: "24", candidateId: "V:space/600" },
    ] });
    eq(Object.keys(f.boundVariables), ["itemSpacing", "paddingLeft", "paddingRight"]);
    const r = b.posted.find(m => m.type === "autofix:result");
    eq([r.ok, r.kind, r.issueType], [true, "spacing", "HARDCODED_SPACING"]);
    eq(b.posted.find(m => m.type === "issue:state").issue.lines.map(l => l.label), ["Padding vertical"]);
  });

  await test("a value edited since the scan is not bound", async () => {
    const f = frame("x", { itemSpacing: 20 });
    const b = boot({ nodes: { x: f }, collections: [COL], numbers: SPACE });
    const r = await b.get("applyAutofixItem")({ id: "x", issueType: "HARDCODED_SPACING", kind: "spacing", candidateId: "", bindings: [{ line: "itemSpacing", text: "12", candidateId: "V:space/300" }] });
    assert.strictEqual(r.ok, false);
    assert.ok(/changed since the scan/.test(r.error), r.error);
    eq([f.itemSpacing, f.boundVariables], [20, {}]);
  });

  await test("'Keep 14' ignores that value only, comes back when it changes, and can be restored", async () => {
    const f = frame("k", { itemSpacing: 12, ...pad(14, 24, 14, 24) });
    const b = boot({ nodes: { k: f } });
    const state = () => b.posted.filter(m => m.type === "issue:state").pop();
    await b.send({ type: "issue:keep", id: "k", issueType: "HARDCODED_SPACING", line: "paddingTop+paddingBottom" });
    eq(state().issue.lines.map(l => l.label), ["Gap", "Padding horizontal"]);
    eq([state().ignoredIssue.kept, state().ignoredIssue.value], [true, "Padding vertical 14"]);
    const { summary } = await b.get("runAudit")([f], ALL);
    eq([summary.spacing, summary.ignored], [1, 1]);
    f.paddingTop = 20;
    eq(linesOf(b, f, "HARDCODED_SPACING"), ["Gap 12", "Padding top 20", "Padding horizontal 24"]);
    f.paddingTop = 14;
    await b.send({ type: "issue:unignore", id: "k", issueType: "HARDCODED_SPACING" });
    eq([state().issue.lines.length, state().ignoredIssue], [3, null]);
  });

  await test("ignoring a whole token issue covers all its lines; validate tells one node's issues apart", async () => {
    const f = frame("i", { itemSpacing: 12, ...corners(8, 8, 8, 8) });
    const b = boot({ nodes: { i: f } });
    await b.send({ type: "issue:ignore", id: "i", issueType: "HARDCODED_SPACING" });
    const st = b.posted.find(m => m.type === "issue:state");
    eq([st.issue, st.ignoredIssue.value], [null, "Gap 12"]);
    await b.send({ type: "issues:validate", items: [{ id: "i", issueType: "HARDCODED_SPACING" }, { id: "i", issueType: "HARDCODED_RADIUS" }] });
    eq(b.posted.find(m => m.type === "issues:resolved").resolvedItems, [{ id: "i", issueType: "HARDCODED_SPACING" }]);
  });

  await test("library numbers are imported apart from colors, skipping typography", async () => {
    const f = frame("l", { itemSpacing: 12 });
    const b = boot({ nodes: { l: f } });
    const imported = [];
    b.figma.teamLibrary = {
      getAvailableLibraryVariableCollectionsAsync: async () => [{ key: "lib" }],
      getVariablesInLibraryCollectionAsync: async () => [
        { key: "space/300", name: "space/300", resolvedType: "FLOAT" }, { key: "font/size/12", name: "font/size/12", resolvedType: "FLOAT" }, { key: "brand", name: "brand", resolvedType: "COLOR" },
      ],
    };
    b.figma.variables.importVariableByKeyAsync = async k => { imported.push(k); return num(k, 12, ["GAP"], { remote: true }); };
    const lines = await candidatesFor(b, "l", "spacing");
    eq(lines[0].candidates.map(c => [c.name, c.library]), [["space/300", true]]);
    eq(imported, ["space/300"]);
  });

  await test("library variables import in parallel batches; one failure doesn't lose the rest", async () => {
    const f = frame("p", { itemSpacing: 12 });
    const b = boot({ nodes: { p: f } });
    let running = 0, peak = 0;
    const keys = Array.from({ length: 90 }, (_, i) => "space/" + i);
    b.figma.teamLibrary = {
      getAvailableLibraryVariableCollectionsAsync: async () => [{ key: "broken" }, { key: "lib" }],
      getVariablesInLibraryCollectionAsync: async k => {
        if (k === "broken") throw new Error("no access");
        return keys.map(key => ({ key, name: key, resolvedType: "FLOAT" }));
      },
    };
    b.figma.variables.importVariableByKeyAsync = async k => {
      peak = Math.max(peak, ++running);
      await new Promise(r => setTimeout(r, 2));
      running--;
      if (k === "space/3") throw new Error("deleted");
      return num(k, Number(k.split("/")[1]), ["GAP"], { remote: true });
    };
    const lines = await candidatesFor(b, "p", "spacing");
    eq(lines[0].candidates.map(c => c.name), ["space/12"]);
    eq([peak, b.get("numberVariables").library.size, b.get("numberVariables").importErrors], [40, 89, 2]);
  });

  // ---------- Issues that come from a main component ----------
  // Footer (in a set) holds a label; Page has instances of it, and Shell nests one.
  const RED = [solid(1, 0, 0)], BLUE = [solid(0, 0, 1)];
  const FILLS = { scanChildren: true, checkRogueFills: true, checkRogueStrokes: false, checkDetached: false, checkTextStyles: false, checkSpacing: true, checkRadius: false, checkEffects: false };
  function componentFile({ remote = false, onPage = true } = {}) {
    const nodes = {};
    const add = (props) => (nodes[props.id] = makeNode(props));
    const footer = add({ id: "1:0", type: "COMPONENT", name: "Platform=Mobile", remote, children: [add({ id: "1:1", name: "Label", fills: RED })] });
    const set = add({ id: "1:9", type: "COMPONENT_SET", name: "Footer", children: [footer] });
    const nested = add({ id: "2:1", type: "INSTANCE", name: "Footer", children: [add({ id: "I2:1;1:1", name: "Label", fills: RED })], getMainComponentAsync: async () => footer });
    const shell = add({ id: "2:0", type: "COMPONENT", name: "Shell", children: [nested] });
    const use = (id, fills) => add({ id, type: "INSTANCE", name: "Footer", children: [add({ id: `I${id};1:1`, name: "Label", fills })], getMainComponentAsync: async () => footer });
    const useShell = (id, fills) => add({ id, type: "INSTANCE", name: "Shell", getMainComponentAsync: async () => shell, children: [
      add({ id: `I${id};2:1`, type: "INSTANCE", name: "Footer", getMainComponentAsync: async () => footer, children: [add({ id: `I${id};2:1;1:1`, name: "Label", fills })] }),
    ] });
    const frame1 = add({ id: "8:0", type: "FRAME", name: "Screen", children: [use("9:1", RED), use("9:2", RED), use("9:3", BLUE), useShell("9:4", RED)] });
    const frame2 = add({ id: "8:1", type: "FRAME", name: "Elsewhere", children: [use("9:5", RED), useShell("9:6", RED)] });
    makeNode({ id: "p1", type: "PAGE", name: "Page", children: [...(onPage ? [set] : []), shell, frame1, frame2] });
    // Like Figma: direct instances everywhere, nested ones only where they're loaded.
    footer.getInstancesAsync = async () => [nodes["9:1"], nodes["9:2"], nodes["9:3"], nodes["9:5"], nested, nodes["I9:4;2:1"]];
    shell.getInstancesAsync = async () => [nodes["9:4"], nodes["9:6"]];
    return { nodes, footer, frame1 };
  }
  const byId = (issues) => Object.fromEntries(issues.map(i => [i.id, i]));

  await test("source: a layer with the main component's value points to it, a changed one is an override", async () => {
    const { nodes, frame1 } = componentFile();
    const { issues } = await boot({ nodes }).get("runAudit")([frame1], FILLS);
    const got = byId(issues);
    eq(Object.keys(got), ["I9:1;1:1", "I9:2;1:1", "I9:3;1:1", "I9:4;2:1;1:1"]);
    eq(got["I9:1;1:1"].source, { layerId: "1:1", componentId: "1:0", name: "Footer / Platform=Mobile", editable: true, instanceId: "9:1", match: "#FF0000 100%", text: "#FF0000" });
    assert.strictEqual(got["I9:3;1:1"].source, undefined);
    eq(got["I9:3;1:1"].overrideOf, { componentId: "1:0", instanceId: "9:3" });
  });

  await test("source: nested instances resolve to the innermost component that has the value", async () => {
    const { nodes, frame1 } = componentFile();
    const run = boot({ nodes }).get("runAudit");
    let deep = byId((await run([frame1], FILLS)).issues)["I9:4;2:1;1:1"].source;
    eq([deep.layerId, deep.componentId, deep.instanceId], ["1:1", "1:0", "I9:4;2:1"]);
    // Shell overrides the color, so Shell is where it has to be fixed.
    nodes["I2:1;1:1"].fills = BLUE;
    nodes["I9:4;2:1;1:1"].fills = BLUE;
    deep = byId((await run([frame1], FILLS)).issues)["I9:4;2:1;1:1"].source;
    eq([deep.layerId, deep.componentId, deep.name, deep.instanceId], ["I2:1;1:1", "2:0", "Shell", "9:4"]);
  });

  await test("source: scanning the main component itself gives the same source as its instances", async () => {
    const { nodes, footer } = componentFile();
    const { issues } = await boot({ nodes }).get("runAudit")([footer], FILLS);
    eq([issues.length, issues[0].source.layerId, issues[0].source.componentId, issues[0].source.instanceId], [1, "1:1", "1:0", ""]);
  });

  await test("source: a library component, or one deleted from the file, can't be edited", async () => {
    for (const opts of [{ remote: true }, { onPage: false }]) {
      const { nodes, frame1 } = componentFile(opts);
      const { issues } = await boot({ nodes }).get("runAudit")([frame1], FILLS);
      assert.strictEqual(byId(issues)["I9:1;1:1"].source.editable, false, JSON.stringify(opts));
    }
  });

  await test("source: a library component's layers are found by position, never by an id that's taken here", async () => {
    // Ids as in a real file: the instance's say 58:1, the component's own layers got others, and 58:1 is somebody else.
    const nodes = {};
    const add = (props) => (nodes[props.id] = makeNode(props));
    const lib = add({ id: "3:0", type: "COMPONENT", name: "Chip", remote: true, children: [add({ id: "3:1", name: "Icon" }), add({ id: "3:2", name: "Label", fills: RED })] });
    const use = (id) => add({ id, type: "INSTANCE", name: "Chip", getMainComponentAsync: async () => lib, children: [add({ id: `I${id};58:0`, name: "Icon" }), add({ id: `I${id};58:1`, name: "Label", fills: RED })] });
    const other = add({ id: "4:0", type: "COMPONENT", name: "Unrelated", children: [add({ id: "58:1", name: "Label", fills: RED })] });
    const root = add({ id: "8:0", type: "FRAME", children: [use("9:1"), use("9:2")] });
    makeNode({ id: "p1", type: "PAGE", children: [other, root] });
    const run = boot({ nodes }).get("runAudit");
    let got = byId((await run([root], FILLS)).issues);
    eq([got["I9:1;58:1"].source.layerId, got["I9:1;58:1"].source.name, got["I9:1;58:1"].source.editable, got["I9:2;58:1"].source.instanceId], ["3:2", "Chip", false, "9:2"]);
    // Swapped or slotted content: another layer is at that position, so there's no source.
    lib.children[1].name = "Something else";
    got = byId((await run([root], FILLS)).issues);
    eq([got["I9:1;58:1"].source, got["I9:1;58:1"].overrideOf], [undefined, undefined]);
  });

  await test("source: an ignored source layer isn't one", async () => {
    const { nodes, frame1 } = componentFile();
    nodes["1:1"].setPluginData("systemic:ignore:ROGUE_FILL", "1");
    const { issues } = await boot({ nodes }).get("runAudit")([frame1], FILLS);
    // The copy inside Shell isn't ignored, so that one can still be fixed there.
    eq(issues.filter(i => i.source).map(i => [i.id, i.source.layerId]), [["I9:4;2:1;1:1", "I2:1;1:1"]]);
  });

  const cardFile = () => {
    const main = frame("5:0", { type: "COMPONENT", itemSpacing: 12 });
    const use = (id, gap) => frame(id, { type: "INSTANCE", itemSpacing: gap, getMainComponentAsync: async () => main });
    const uses = [use("5:1", 12), use("5:2", 12), use("5:3", 14)];
    main.getInstancesAsync = async () => uses;
    const root = makeNode({ id: "5:9", type: "FRAME", children: uses });
    makeNode({ id: "p1", type: "PAGE", children: [main, root] });
    return { main, uses, root, nodes: Object.fromEntries([main, root, ...uses].map(n => [n.id, n])) };
  };

  await test("source: an instance's own spacing is compared with its main component", async () => {
    const { nodes, root } = cardFile();
    const got = byId((await boot({ nodes }).get("runAudit")([root], FILLS)).issues);
    eq([got["5:1"].source.layerId, got["5:1"].source.match, got["5:1"].source.instanceId], ["5:0", "itemSpacing=12", "5:1"]);
    eq([got["5:3"].source, got["5:3"].overrideOf], [undefined, { componentId: "5:0", instanceId: "5:3" }]);
  });

  await test("source:usage counts nested instances too, and those outside the scanned area", async () => {
    const { nodes, frame1 } = componentFile();
    const b = boot({ nodes, selection: [frame1] });
    await b.send({ type: "run-audit", options: FILLS });
    await b.send({ type: "source:usage", key: "k", ids: ["1:0"] });
    // Direct: 9:1 9:2 9:3 9:5 and the one in Shell; through Shell: 9:4 9:6. In the selection: 9:1 9:2 9:3 and the one in 9:4.
    eq(b.posted.find(m => m.type === "source:usage"), { type: "source:usage", key: "k", total: 7, outside: 3, ok: true });
  });

  const gapFix = (id, text = "12") => ({ id, issueType: "HARDCODED_SPACING", kind: "spacing", candidateId: "", bindings: [{ line: "itemSpacing", text, candidateId: "V:space/300" }] });

  await test("source:apply edits the main component, answers, then scans again", async () => {
    const { nodes, main, root } = cardFile();
    const b = boot({ nodes, selection: [root], collections: [COL], numbers: SPACE });
    await b.send({ type: "run-audit", options: FILLS });
    b.posted.length = 0;
    await b.send({ type: "source:apply", key: "k", items: [gapFix("5:0")] });
    eq(Object.keys(main.boundVariables), ["itemSpacing"]);
    const replies = b.posted.filter(m => m.type === "source:result" || m.type === "audit-result");
    eq(replies.map(m => m.type), ["source:result", "audit-result"]);
    eq([replies[0].key, replies[0].ok, replies[0].fixed, replies[1].refresh], ["k", true, 1, true]);
  });

  // Like Figma: a main component's new binding or style replaces the instances' own value.
  const follow = (main, method, uses, copy) => {
    const original = main[method];
    main[method] = function (...args) { const r = original && original.apply(this, args); uses.forEach(u => copy(u, ...args)); return r; };
  };

  await test("a fix in a main component keeps the values changed on its instances", async () => {
    const { nodes, main, uses, root } = cardFile();
    Object.assign(main, pad(24, 24, 24, 24));
    uses.forEach(u => Object.assign(u, pad(24, 24, 24, 24)));
    uses[2].boundVariables = { paddingLeft: { type: "VARIABLE_ALIAS", id: "V:space/200" } };
    follow(main, "setBoundVariable", uses, (u, field, v) => { u.setBoundVariable(field, v); u[field] = 12; });
    const b = boot({ nodes, selection: [root], collections: [COL], numbers: SPACE });
    const r = await b.get("applyAutofixItem")(gapFix("5:0"));
    eq(r.ok, true);
    eq(uses.map(u => [u.itemSpacing, u.boundVariables.itemSpacing ? "bound" : "own"]), [[12, "bound"], [12, "bound"], [14, "own"]]);
    // The row's own Fix goes the same way, and another variable on the instance is a value of its own.
    main.boundVariables = {}; main.itemSpacing = 12;
    uses.forEach(u => { u.itemSpacing = 12; delete u.boundVariables.itemSpacing; });
    uses[1].boundVariables.itemSpacing = { type: "VARIABLE_ALIAS", id: "V:space/200" };
    await b.send({ type: "autofix:apply", id: "5:0", issueType: "HARDCODED_SPACING", kind: "spacing", bindings: gapFix("5:0").bindings });
    eq(uses.map(u => u.boundVariables.itemSpacing.id), ["V:space/300", "V:space/200", "V:space/300"]);
  });

  await test("a value changed inside another component is put back there, and its instances follow", async () => {
    const { nodes, footer } = componentFile();
    const ids = ["I9:1;1:1", "I9:2;1:1", "I9:3;1:1", "I2:1;1:1", "I9:4;2:1;1:1", "I9:6;2:1;1:1"];
    const label = nodes["1:1"], writes = [];
    const shadow = (y) => [{ type: "DROP_SHADOW", visible: true, offset: { x: 0, y }, radius: 4 }];
    const inShell = ["I9:4;2:1;1:1", "I9:6;2:1;1:1"];
    for (const id of ["1:1", ...ids]) {
      const n = nodes[id];
      let effects = shadow(id === "I2:1;1:1" || inShell.includes(id) ? 9 : 2);
      n.effectStyleId = "";
      Object.defineProperty(n, "effects", { get: () => effects, set: v => { effects = v; writes.push(id); if (id === "I2:1;1:1") inShell.forEach(i => { nodes[i].put(v); }); } });
      n.put = v => { effects = v; n.effectStyleId = ""; };
      n.setEffectStyleIdAsync = async s => { n.effectStyleId = s; };
    }
    follow(label, "setEffectStyleIdAsync", ids.map(i => nodes[i]), (n, s) => { n.put(shadow(2)); n.effectStyleId = s; });
    const b = boot({ nodes, effectStyles: [{ id: "S:e", type: "EFFECT", name: "Card", effects: shadow(2) }] });
    const line = b.get("getTokenIssueState")(label, "UNSTYLED_EFFECT").issue.lines[0];
    const r = await b.get("applyAutofixItem")({ id: "1:1", issueType: "UNSTYLED_EFFECT", kind: "effect", bindings: [{ line: line.key, text: line.text, candidateId: "effectstyle:S:e" }] });
    eq([r.ok, footer.id], [true, "1:0"]);
    eq(ids.map(i => [nodes[i].effects[0].offset.y, nodes[i].effectStyleId]), [[2, "S:e"], [2, "S:e"], [2, "S:e"], [9, ""], [9, ""], [9, ""]]);
    eq(writes, ["I2:1;1:1"]);
  });

  await test("an instance's own text formatting comes back, and a missing font stops the fix", async () => {
    const make = (id, characters, size) => {
      const t = makeNode({ id, type: "TEXT", name: "Label", characters, textStyleId: "", fontSize: size, fontName: { family: "Inter", style: size === 20 ? "Black" : "Bold" } });
      t.getStyledTextSegments = () => [{ start: 0, end: t.characters.length, characters: t.characters, textStyleId: t.textStyleId, fontName: t.fontName, fontSize: t.fontSize, boundVariables: {} }];
      t.setRangeTextStyleIdAsync = async (a, z, s) => { t.textStyleId = s; };
      for (const f of ["FontName", "FontSize", "LineHeight", "LetterSpacing", "TextCase", "TextDecoration", "ParagraphSpacing", "ParagraphIndent", "ListSpacing"]) t["setRange" + f] = (a, z, v) => { t[f[0].toLowerCase() + f.slice(1)] = v; };
      return t;
    };
    const main = make("6:1", "Title", 16), renamed = make("I7:1;6:1", "My card", 16), bigger = make("I7:2;6:1", "Title", 20);
    const comp = makeNode({ id: "6:0", type: "COMPONENT", children: [main] });
    const uses = [makeNode({ id: "7:1", type: "INSTANCE", children: [renamed] }), makeNode({ id: "7:2", type: "INSTANCE", children: [bigger] })];
    comp.getInstancesAsync = async () => uses;
    makeNode({ id: "p1", type: "PAGE", children: [comp, ...uses] });
    main.setTextStyleIdAsync = async s => { for (const t of [main, renamed, bigger]) Object.assign(t, { textStyleId: s, fontSize: 16, fontName: { family: "Inter", style: "Bold" } }); };
    const b = boot({ nodes: { "6:1": main, "I7:1;6:1": renamed, "I7:2;6:1": bigger } });
    b.figma.getStyleByIdAsync = async id => ({ id, type: "TEXT", fontName: { family: "Inter", style: "Bold" } });
    const item = { id: "6:1", issueType: "UNSTYLED_TEXT", kind: "text", candidateId: "textstyle:S:t" };
    b.figma.loadFontAsync = async f => { if (f.style === "Black") throw new Error("no font"); };
    const refused = await b.get("applyAutofixItem")(item);
    eq([refused.ok, main.textStyleId, bigger.fontSize], [false, "", 20]);
    b.figma.loadFontAsync = async () => {};
    eq((await b.get("applyAutofixItem")(item)).ok, true);
    eq([main, renamed, bigger].map(t => [t.textStyleId, t.fontSize, t.fontName.style, t.characters]), [["S:t", 16, "Bold", "Title"], ["S:t", 16, "Bold", "My card"], ["", 20, "Black", "Title"]]);
  });

  await test("source:apply that fixes nothing says so and doesn't scan", async () => {
    const { nodes, main, root } = cardFile();
    const b = boot({ nodes, selection: [root], collections: [COL], numbers: SPACE });
    await b.send({ type: "run-audit", options: FILLS });
    b.posted.length = 0;
    await b.send({ type: "source:apply", key: "k", items: [gapFix("5:0", "99"), gapFix("gone")] });
    eq(Object.keys(main.boundVariables), []);
    eq(b.posted.filter(m => m.type !== "audit:progress"), [{ type: "source:result", key: "k", ok: false, fixed: 0 }]);
  });

  await test("Fix all after a canceled scan still scans everything again", async () => {
    const { nodes, root } = cardFile();
    const b = boot({ nodes, selection: [root], collections: [COL], numbers: SPACE });
    await b.send({ type: "run-audit", options: FILLS });
    await b.send({ type: "run-audit:cancel" });
    b.posted.length = 0;
    await b.send({ type: "autofix", items: [gapFix("5:1")], skipped: {} });
    const r = b.posted.find(m => m.type === "audit-result");
    eq([r.canceled, r.issues.map(i => i.id)], [false, ["5:2", "5:3"]]);
  });

  await test("Fix all says which layers are fixed as it goes, and a failed scan afterwards is reported", async () => {
    const { nodes, root } = cardFile();
    const b = boot({ nodes, selection: [root], collections: [COL], numbers: SPACE });
    await b.send({ type: "run-audit", options: FILLS });
    b.posted.length = 0;
    await b.send({ type: "autofix", items: [gapFix("5:1"), gapFix("gone")], skipped: {} });
    const batches = b.posted.filter(m => m.type === "autofix:progress" && m.phase === "batch");
    eq(batches.flatMap(m => m.resolvedNow.map(i => [i.id, i.issueType])), [["5:1", "HARDCODED_SPACING"]]);
    b.posted.length = 0;
    Object.defineProperty(root, "children", { get() { throw new Error("boom"); } });
    await b.send({ type: "autofix", items: [gapFix("gone")], skipped: {} });
    eq(b.posted.map(m => m.type).slice(-2), ["autofix:done", "audit-error"]);
  });

  for (const [s, n] of results) console.log(s.padEnd(5), n);
  const failed = results.filter(r => r[0] === "FAIL").length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
