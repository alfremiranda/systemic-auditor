const DEFAULT_W = 440;
const DEFAULT_H = 640;
const MIN_W = 360;
const MIN_H = 360; // shorter than the results layout, which scrolls below ~500px
const UI_SIZE_KEY = "uiSize_v2";

// Show the plugin window
figma.showUI(__html__, { width: DEFAULT_W, height: DEFAULT_H, title: "Systemic Auditor" });

// Restore last window size (if available)
(async () => {
  let saved = await figma.clientStorage.getAsync(UI_SIZE_KEY);
  if (!saved) {
    // Up to v10 the window resized itself to fit the list and that height was saved (up to 1800px).
    // Only the width was ever the user's choice, so keep that and start from the default height.
    const old = await figma.clientStorage.getAsync("uiSize");
    if (old && typeof old.width === "number") saved = { width: old.width, height: DEFAULT_H };
  }
  if (saved && typeof saved.width === "number" && typeof saved.height === "number") {
    const width = Math.max(MIN_W, Math.round(saved.width));
    const height = Math.max(MIN_H, Math.round(saved.height));
    figma.ui.resize(width, height);
  }
})();

const SCANNER_OPTIONS_STORAGE_KEY = "systemic_scanner_options_v1";

function stringifyMessage(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error && value.message) return value.message;
  if (value == null) return "";
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(value, (_key, val) => {
      if (val && typeof val === "object") {
        if (seen.has(val)) return "[Circular]";
        seen.add(val);
      }
      return val;
    });
  } catch {
    return String(value);
  }
}

// Colors and numbers (spacing, radius) are matched separately, so each type has its own caches.
type VariableSource = {
  type: "COLOR" | "FLOAT";
  // Team-library variables, imported once and kept for the session.
  library: Map<string, Variable>;
  loaded: boolean;
  loading: boolean;
  lastAttempt: number;
  importErrors: number;
  libraryPromise: Promise<Variable[]> | null;
  // Local collections + variables are identical across every candidate request in a batch (nothing
  // changes the document while the user watches the spinner), but re-fetching them per issue was the
  // dominant cost under a heavy scan. Cached for a few seconds so a batch shares one fetch.
  local: { collections: VariableCollection[]; vars: Variable[]; ts: number } | null;
  localPromise: Promise<{ collections: VariableCollection[]; vars: Variable[] }> | null;
};
function createVariableSource(type: VariableSource["type"]): VariableSource {
  return {
    type, library: new Map(), loaded: false, loading: false, lastAttempt: 0, importErrors: 0,
    libraryPromise: null, local: null, localPromise: null,
  };
}
const colorVariables = createVariableSource("COLOR");
const numberVariables = createVariableSource("FLOAT");
const LOCAL_VARS_CACHE_TTL_MS = 5000;
let libraryCollectionsCount = 0;

async function loadLibraryVariables(varsApi: typeof figma.variables, source: VariableSource, force = false): Promise<Variable[]> {
  if (!figma.teamLibrary || typeof figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync !== "function") {
    return [];
  }
  if (!varsApi || typeof varsApi.importVariableByKeyAsync !== "function") {
    return [];
  }
  // A load is already running: share it instead of importing the same variables twice.
  if (source.libraryPromise) return source.libraryPromise;
  const now = Date.now();
  if (!force && source.loaded) {
    return Array.from(source.library.values());
  }
  if (!force && source.library.size === 0 && now - source.lastAttempt < 5000) {
    return [];
  }
  source.lastAttempt = now;
  source.libraryPromise = (async () => {
    try {
      return await importLibraryVariables(varsApi, source);
    } finally {
      source.libraryPromise = null;
    }
  })();
  return source.libraryPromise;
}

// Imported in parallel: one at a time, 40 variables took 7.5 s in a real file; together, 0.4 s.
// In batches, so a library with thousands of variables doesn't start thousands of requests at once.
const LIBRARY_IMPORT_BATCH = 40;

async function importLibraryVariables(varsApi: typeof figma.variables, source: VariableSource): Promise<Variable[]> {
  source.loading = true;
  try {
    const collections = await figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync();
    libraryCollectionsCount = collections.length;
    const lists = await Promise.all(collections.map((c) =>
      figma.teamLibrary.getVariablesInLibraryCollectionAsync(c.key).catch((): LibraryVariable[] => {
        source.importErrors += 1;
        return [];
      })
    ));
    const keys: string[] = [];
    for (const list of lists) {
      for (const variable of list) {
        if (variable.resolvedType !== source.type) continue;
        if (source.library.has(variable.key)) continue;
        // Scopes are only known after importing, but a font size is never a gap or a radius.
        if (source.type === "FLOAT" && !nameFitsNumberUse(variable.name, "GAP") && !nameFitsNumberUse(variable.name, "CORNER_RADIUS")) continue;
        keys.push(variable.key);
      }
    }
    for (let i = 0; i < keys.length; i += LIBRARY_IMPORT_BATCH) {
      const batch = keys.slice(i, i + LIBRARY_IMPORT_BATCH);
      const imported = await Promise.all(batch.map((key) => importLibraryVariable(varsApi, source, key)));
      // Stored in the library's own order, whichever request finished first.
      imported.forEach((variable, n) => {
        if (variable) source.library.set(batch[n], variable);
      });
    }
  } finally {
    source.loaded = source.library.size > 0;
    source.loading = false;
  }
  return Array.from(source.library.values());
}

async function importLibraryVariable(varsApi: typeof figma.variables, source: VariableSource, key: string): Promise<Variable | null> {
  try {
    const imported = await varsApi.importVariableByKeyAsync(key);
    if (!imported) return null;
    try {
      return (await varsApi.getVariableByIdAsync(imported.id)) || imported;
    } catch {
      return imported;
    }
  } catch {
    source.importErrors += 1;
    return null;
  }
}

let autofixCancelRequested = false;
let scanCancelRequested = false;

// Ignore-list: stored on each node itself (travels with the file, visible to teammates),
// not in clientStorage (which is per-device). Keyed "<ISSUE_TYPE>", one pluginData entry per type.
function ignoreDataKey(issueType: IssueType): string {
  return `systemic:ignore:${issueType}`;
}
function isIssueIgnored(node: SceneNode, issueType: IssueType): boolean {
  try {
    return node.getPluginData(ignoreDataKey(issueType)) === "1";
  } catch {
    return false;
  }
}
// Variable id + mode id -> resolved color. Cleared at the start of every scan.
const variableColorCache = new Map<string, RGBA | null>();
let autofixRunning = false;

// Issues that can hold several values on one layer (gap, padding, corners), each with its own token.
type TokenIssueType = "HARDCODED_SPACING" | "HARDCODED_RADIUS" | "UNSTYLED_EFFECT";
type IssueType = "ROGUE_FILL" | "ROGUE_STROKE" | "UNSTYLED_TEXT" | "DETACHED_INSTANCE" | TokenIssueType;

const TOKEN_ISSUE_TYPES: readonly TokenIssueType[] = ["HARDCODED_SPACING", "HARDCODED_RADIUS", "UNSTYLED_EFFECT"];
const ISSUE_TYPES: readonly IssueType[] = ["ROGUE_FILL", "ROGUE_STROKE", "UNSTYLED_TEXT", "DETACHED_INSTANCE", ...TOKEN_ISSUE_TYPES];
function isTokenIssueType(value: string): value is TokenIssueType {
  return (TOKEN_ISSUE_TYPES as readonly string[]).indexOf(value) >= 0;
}
function isIssueType(value: string): value is IssueType {
  return (ISSUE_TYPES as readonly string[]).indexOf(value) >= 0;
}

type Issue = {
  id: string;
  name: string;
  type: IssueType;
  path: string;
  detachedComponentName?: string;
  // DETACHED_INSTANCE only. One key per source component ("lib:<key>" / "local:<id>"), so the UI
  // can group frames detached from the same component.
  detachedSourceKey?: string;
  // The source component can't be reached from this file (library not available, or deleted), so
  // relinking is impossible and the label comes from the frames' own names.
  detachedSourceMissing?: boolean;
  // Detached frames inside this one: one decision, so they're listed here, not as separate issues.
  nestedDetached?: Array<{ id: string; name: string }>;
  mixedText?: boolean;
  // UNSTYLED_TEXT only: typography already bound to variables (tokenized, just not a text style).
  boundTextProps?: string[];
  nodeType?: string;
  // What was found, for the CSV: "#F5F5F5 100%" for paints, "Inter Bold 16" for text.
  value?: string;
  // Token issues only: one line per value to fix ("Padding vertical 16").
  lines?: TokenLine[];
  // An ignored entry that holds single kept values ("keep 14") rather than the whole issue.
  kept?: boolean;
  // The main component this issue comes from, when the layer still has the component's own value.
  source?: IssueSource;
  // The layer is inside an instance of this component, but its value was changed on the instance.
  overrideOf?: { componentId: string; instanceId: string };
};

type IssueSource = {
  // The layer to fix: it lives in the main component.
  layerId: string;
  componentId: string;
  // "Footer / Platform=Mobile" for a variant.
  name: string;
  // false for a team library's component, or one that was deleted from this file.
  editable: boolean;
  // The instance the scanned layer belongs to; "" when the scanned layer is the main component's own.
  instanceId: string;
  // Layers with the same value share this, so the UI can show them as one line.
  match: string;
  // The value for a line: "Bold 16", "#FFFFFF".
  text: string;
};

type TokenLine = {
  // The node fields this line covers, joined with "+" ("paddingTop+paddingBottom"), or "effects".
  key: string;
  label: string;
  // The value as shown, and what a fix checks before it binds: "16", "0 4 8".
  text: string;
};

type TokenCandidate = {
  id: string;
  name: string;
  collectionName: string;
  text: string;
  // Difference from the hardcoded value: "" for an exact match, "+2" / "−2" otherwise.
  delta: string;
  exact: boolean;
  // From a team library, so the UI can tell it from a local token with the same name.
  library?: boolean;
};

type TokenBinding = { line: string; text: string; candidateId: string };

type AutofixCandidate = {
  id: string;
  name: string;
  displayName: string;
  source: "variable" | "style";
  collectionName?: string;
  isAlias?: boolean;
  score?: number;
  color?: string;
  deltaE?: number;
  disabled?: boolean;
  matchLevel?: "perfect" | "near" | "partial";
  note?: string;
  fromMainComponent?: boolean;
};

type AutofixAllItem = {
  id: string;
  issueType: IssueType;
  kind: "fill" | "stroke" | "text" | "detached" | "spacing" | "radius" | "effect";
  candidateId: string;
  // Token issues only: the chosen token per line.
  bindings?: TokenBinding[];
};

type AuditOptions = {
  scanChildren: boolean;
  checkRogueFills: boolean;
  checkRogueStrokes: boolean;
  checkDetached: boolean;
  checkTextStyles: boolean;
  // Optional so options saved before it existed default to on (only an explicit false turns it off).
  ignoreDocLayers?: boolean;
  checkSpacing?: boolean;
  checkRadius?: boolean;
  checkEffects?: boolean;
};

let lastAuditOptions: AuditOptions | null = null;
let lastAuditSelectionIds: string[] = [];
let lastAuditPageId = ""; // set when the whole page was scanned, so layers added since are part of it too

function isMixed(value: unknown): value is typeof figma.mixed {
  return value === figma.mixed;
}

// Structural views over SceneNode for properties the typings don't expose on the union (or that
// only exist on some node types). Callers narrow these instead of trusting `any`.
type DetachedInfoHolder = { detachedInfo?: DetachedInfo | null };
type PaintHolder = {
  fills?: ReadonlyArray<Paint> | typeof figma.mixed;
  strokes?: ReadonlyArray<Paint> | typeof figma.mixed;
  fillStyleId?: string | typeof figma.mixed;
  strokeStyleId?: string | typeof figma.mixed;
  boundVariables?: Record<string, unknown>;
  setFillStyleIdAsync?: (styleId: string) => Promise<void>;
  setStrokeStyleIdAsync?: (styleId: string) => Promise<void>;
};

function findAllNodes(root: SceneNode): SceneNode[] {
  return "findAll" in root ? root.findAll(() => true) : [];
}

function getNodePath(node: SceneNode): string {
  const parts: string[] = [];
  let current: BaseNode | null = node;
  while (current && current.type !== "PAGE" && current.type !== "DOCUMENT") {
    parts.unshift(current.name || current.type);
    current = current.parent;
  }
  if (parts.length > 4) return "… / " + parts.slice(-4).join(" / ");
  return parts.join(" / ");
}

function hasChildren(node: SceneNode): node is SceneNode & ChildrenMixin {
  return "children" in node;
}

// Kits put a documentation banner or notes straight on a section, next to the real screens
// (Material 3's "Header" instance, for example). Those aren't product UI.
const DOC_LAYER_NAME = /^(header|documentation|docs?|notes?|annotations?|description|readme|cover|legend|instructions?)\b/i;

function isDocumentationLayer(node: SceneNode): boolean {
  if (!node.parent || node.parent.type !== "SECTION") return false;
  if (node.type === "COMPONENT" || node.type === "COMPONENT_SET") return false;
  return DOC_LAYER_NAME.test(node.name || "");
}

// skip() is only consulted below the selection: a layer the user selected directly is always scanned.
function collectNodes(start: readonly SceneNode[], scanChildren: boolean, skip?: (n: SceneNode) => boolean): SceneNode[] {
  const out: SceneNode[] = [];
  const visit = (n: SceneNode) => {
    out.push(n);
    if (scanChildren && hasChildren(n)) {
      for (const child of n.children) {
        if (skip && skip(child)) continue;
        visit(child);
      }
    }
  };
  for (const n of start) visit(n);
  return out;
}

// Slots (Figma's slots feature) carry detachedInfo but are intentional component architecture, not
// a detached instance. Compared as a string: older clients' typings don't know the "SLOT" type.
function isSlotNode(node: SceneNode): boolean {
  return (node.type as string) === "SLOT";
}

function isDetachedInstanceLike(node: SceneNode): boolean {
  if (isSlotNode(node)) return false;
  return (node as unknown as DetachedInfoHolder).detachedInfo != null;
}

function canCheckDetachedInfo(node: SceneNode): boolean {
  return (node as unknown as DetachedInfoHolder).detachedInfo !== undefined;
}

type DetachedSource = { key: string; label: string; available: boolean };

const detachedSourceCache = new Map<string, DetachedSource>();

function detachedSourceKey(info: DetachedInfo): string {
  return info.type === "local" ? `local:${info.componentId}` : `lib:${info.componentKey}`;
}

// The component a frame was detached from, and whether it can still be reached from this file.
// A library that isn't published or enabled here makes importComponentByKeyAsync throw; the label
// is then left empty and runAudit names the group from its frames instead.
async function getDetachedSource(info: DetachedInfo): Promise<DetachedSource> {
  const key = detachedSourceKey(info);
  const cached = detachedSourceCache.get(key);
  if (cached) return cached;

  let source: DetachedSource = { key, label: "", available: false };
  try {
    const comp = info.type === "local"
      ? await figma.getNodeByIdAsync(info.componentId)
      : await figma.importComponentByKeyAsync(info.componentKey);
    if (comp && "name" in comp) {
      const inSet = comp.type === "COMPONENT" && comp.parent && comp.parent.type === "COMPONENT_SET";
      const label = (inSet && comp.parent ? comp.parent.name : "") || comp.name || "Component";
      source = { key, label, available: comp.type === "COMPONENT" || comp.type === "COMPONENT_SET" };
    }
  } catch {
    // unreachable source: keep available:false
  }

  detachedSourceCache.set(key, source);
  return source;
}

// "Card 01", "Card 02", "Card" → "Card": the most common frame name with a trailing number removed.
function commonFrameName(names: readonly string[]): string {
  const counts = new Map<string, number>();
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

async function createInstanceFromDetachedInfo(info: DetachedInfo): Promise<InstanceNode | null> {
  try {
    if (info.type === "local") {
      const comp = await figma.getNodeByIdAsync(info.componentId);
      if (!comp) return null;
      if (comp.type === "COMPONENT") {
        return (comp as ComponentNode).createInstance();
      }
      if (comp.type === "COMPONENT_SET") {
        return (comp as ComponentSetNode).defaultVariant.createInstance();
      }
      return null;
    }

    if (info.type === "library") {
      const comp = await figma.importComponentByKeyAsync(info.componentKey);
      if (!comp) return null;
      return comp.createInstance();
    }
  } catch {
    return null;
  }
  return null;
}

function buildNodePath(node: SceneNode, root: SceneNode): string {
  const parts: string[] = [];
  let current: BaseNode | null = node;
  while (current && current.id !== root.id && current.type !== "PAGE" && current.type !== "DOCUMENT") {
    let indexSuffix = "";
    if (current.parent && "children" in current.parent) {
      const siblings = current.parent.children;
      const idx = siblings.indexOf(current as SceneNode);
      if (idx >= 0) indexSuffix = `#${idx}`;
    }
    parts.unshift(`${current.name || "unnamed"}${indexSuffix}`);
    current = current.parent;
  }
  return parts.join(" > ");
}

type LayoutAlign = LayoutMixin["layoutAlign"];
type LayoutGrow = LayoutMixin["layoutGrow"];
type LayoutSizingMode = "FIXED" | "HUG" | "FILL" | "AUTO";

type InstanceOverride = {
  text?: string;
  textAlignHorizontal?: TextNode["textAlignHorizontal"];
  textAlignVertical?: TextNode["textAlignVertical"];
  textAutoResize?: TextNode["textAutoResize"];
  layoutAlign?: LayoutAlign;
  layoutGrow?: LayoutGrow;
  layoutSizingHorizontal?: LayoutSizingMode;
  layoutSizingVertical?: LayoutSizingMode;
  constraints?: Constraints;
  width?: number;
  height?: number;
  layoutMode?: FrameNode["layoutMode"];
  primaryAxisAlignItems?: FrameNode["primaryAxisAlignItems"];
  counterAxisAlignItems?: FrameNode["counterAxisAlignItems"];
  primaryAxisSizingMode?: FrameNode["primaryAxisSizingMode"];
  counterAxisSizingMode?: FrameNode["counterAxisSizingMode"];
  itemSpacing?: number;
  paddingLeft?: number;
  paddingRight?: number;
  paddingTop?: number;
  paddingBottom?: number;
  layoutWrap?: FrameNode["layoutWrap"];
  fills?: readonly Paint[];
  strokes?: readonly Paint[];
  effects?: readonly Effect[];
  visible?: boolean;
  opacity?: number;
  cornerRadius?: number;
  topLeftRadius?: number;
  topRightRadius?: number;
  bottomLeftRadius?: number;
  bottomRightRadius?: number;
  // Only set for a nested INSTANCE inside the detached subtree (not the detached root itself).
  mainComponentId?: string;
};

// Override properties are copied by name through these tables instead of one hand-written
// if/try block per property. The Figma node types are a union of many shapes, so the property
// bag is typed as Record<string, unknown> rather than `any`.
type PropBag = Record<string, unknown>;
type OverrideKey = keyof InstanceOverride;
// How a stored value is validated before it's written back: "truthy" (enums/objects), "number",
// "boolean", or "paints" (an array that is copied with .slice() so the stored one isn't aliased).
type PropKind = "truthy" | "number" | "boolean" | "paints";
type PropSpec = readonly [OverrideKey, PropKind];

// Order matters when writing back: sizing/constraints before the auto-layout block, which
// (for the root) is separated by the resize call.
const LAYOUT_PRE_PROPS: readonly PropSpec[] = [
  ["layoutAlign", "truthy"],
  ["layoutGrow", "number"],
  ["layoutSizingHorizontal", "truthy"],
  ["layoutSizingVertical", "truthy"],
  ["constraints", "truthy"],
];
const LAYOUT_POST_PROPS: readonly PropSpec[] = [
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
const VISUAL_PROPS: readonly PropSpec[] = [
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

function captureProps(node: SceneNode, override: InstanceOverride, specs: readonly PropSpec[]): void {
  const src = node as unknown as PropBag;
  const dst = override as unknown as PropBag;
  for (const [key] of specs) {
    if (!(key in node)) continue;
    // cornerRadius is figma.mixed when the corners differ; the per-corner props carry that case.
    if (key === "cornerRadius" && isMixed(src[key])) continue;
    dst[key] = src[key];
  }
}

// Whether writing `stored` would change nothing you can see. Colors are compared rounded, since
// a typed hex and a variable's value differ in the last decimals. Paints or effects that carry
// their own variables only count as the same when those are the same too.
function isSameValue(current: unknown, stored: unknown): boolean {
  if (typeof stored !== "object" || stored === null) return current === stored;
  const plain = (value: unknown, withVariables: boolean) =>
    JSON.stringify(value, (key, v: unknown) =>
      key === "boundVariables" && !withVariables ? undefined : typeof v === "number" ? Math.round(v * 1000) / 1000 : v);
  const hasVariables = /"boundVariables":\{"/.test(plain(stored, true) || "");
  return plain(current, hasVariables) === plain(stored, hasVariables);
}

function applyProps(node: SceneNode, override: InstanceOverride, specs: readonly PropSpec[]): void {
  const target = node as unknown as PropBag;
  const stored = override as unknown as PropBag;
  for (const [key, kind] of specs) {
    if (!(key in node)) continue;
    const value = stored[key];
    const valid = kind === "number" ? typeof value === "number" : kind === "boolean" ? typeof value === "boolean" : !!value;
    if (!valid) continue;
    // Writing a value the component already has would only disconnect its variable or style.
    if (isSameValue(target[key], value)) continue;
    try {
      target[key] = kind === "paints" ? (value as readonly unknown[]).slice() : value;
    } catch {
      /* ignore */
    }
  }
}

// Fills/strokes/effects/corner-radius/visible/opacity: shared between the root node and every
// descendant, so a detached relink also restores an instance's own paint/effect/radius tweaks,
// not just its layout and text. All synchronous — no font loading or async API involved.
function captureVisualOverride(node: SceneNode, override: InstanceOverride): void {
  captureProps(node, override, VISUAL_PROPS);
}

function applyVisualOverride(node: SceneNode, override: InstanceOverride): void {
  applyProps(node, override, VISUAL_PROPS);
}

// Plain-bag access for size changes, so the call stays a real method call (keeps `this`).
type Resizable = {
  resizeWithoutConstraints?: (width: number, height: number) => void;
  resize?: (width: number, height: number) => void;
};
function resizeNode(node: SceneNode, width: number, height: number): void {
  const r = node as unknown as Resizable;
  if (typeof r.resizeWithoutConstraints === "function") r.resizeWithoutConstraints(width, height);
  else if (typeof r.resize === "function") r.resize(width, height);
}

async function collectInstanceOverrides(root: SceneNode): Promise<Map<string, InstanceOverride>> {
  const map = new Map<string, InstanceOverride>();
  const rootOverride: InstanceOverride = {};
  captureProps(root, rootOverride, LAYOUT_PRE_PROPS);
  if ("width" in root) rootOverride.width = root.width;
  if ("height" in root) rootOverride.height = root.height;
  captureProps(root, rootOverride, LAYOUT_POST_PROPS);
  captureVisualOverride(root, rootOverride);
  if (Object.keys(rootOverride).length > 0) {
    map.set("__root__", rootOverride);
  }
  const nodes = findAllNodes(root);
  for (const node of nodes) {
    const path = buildNodePath(node, root);
    if (!path) continue;
    const override: InstanceOverride = {};
    if (node.type === "TEXT") {
      const textNode = node as TextNode;
      override.text = textNode.characters;
      override.textAlignHorizontal = textNode.textAlignHorizontal;
      override.textAlignVertical = textNode.textAlignVertical;
      override.textAutoResize = textNode.textAutoResize;
    }
    if (node.type === "INSTANCE") {
      // Best-effort: a nested instance (unrelated to the outer detach) may have been swapped to
      // a different component. mainComponent is write-only under dynamic-page — read via the async getter.
      try {
        const main = await (node as InstanceNode).getMainComponentAsync();
        if (main) override.mainComponentId = main.id;
      } catch {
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
}

async function loadTextNodeFonts(node: TextNode): Promise<void> {
  try {
    if (node.fontName !== figma.mixed) {
      await figma.loadFontAsync(node.fontName as FontName);
      return;
    }
    const fontNames = node.getRangeAllFontNames(0, node.characters.length);
    for (const fontName of fontNames) {
      await figma.loadFontAsync(fontName);
    }
  } catch {
    // ignore font load errors; we'll skip applying text if loading fails
  }
}

async function applyInstanceOverridesToInstance(instance: InstanceNode, overrides: Map<string, InstanceOverride>): Promise<void> {
  if (!overrides.size) return;
  const rootOverride = overrides.get("__root__");
  if (rootOverride) {
    applyProps(instance, rootOverride, LAYOUT_PRE_PROPS);
    if (typeof rootOverride.width === "number" && typeof rootOverride.height === "number") {
      try {
        resizeNode(instance, rootOverride.width, rootOverride.height);
      } catch {
        // ignore resize errors on auto-layout instances
      }
    }
    applyProps(instance, rootOverride, LAYOUT_POST_PROPS);
    applyVisualOverride(instance, rootOverride);
  }
  const nodes = findAllNodes(instance);
  for (const node of nodes) {
    const path = buildNodePath(node, instance);
    if (!path || !overrides.has(path)) continue;
    const override = overrides.get(path);
    if (!override) continue;
    if (node.type === "TEXT") {
      const textNode = node as TextNode;
      if (typeof override.text === "string" && textNode.characters !== override.text) {
        await loadTextNodeFonts(textNode);
        try {
          textNode.characters = override.text;
        } catch {
          // ignore if fonts failed to load or text is read-only
        }
      }
      if (override.textAlignHorizontal) {
        try { textNode.textAlignHorizontal = override.textAlignHorizontal; } catch { /* ignore */ }
      }
      if (override.textAlignVertical) {
        try { textNode.textAlignVertical = override.textAlignVertical; } catch { /* ignore */ }
      }
      if (override.textAutoResize) {
        try { textNode.textAutoResize = override.textAutoResize; } catch { /* ignore */ }
      }
    }
    applyProps(node, override, LAYOUT_PRE_PROPS);
    applyProps(node, override, LAYOUT_POST_PROPS);
    applyVisualOverride(node, override);
    if (node.type === "INSTANCE" && override.mainComponentId) {
      // Best-effort nested instance-swap replay: only touch it if the fresh instance's
      // corresponding node actually resolved to a different component than before.
      try {
        const inst = node as InstanceNode;
        const current = await inst.getMainComponentAsync();
        if (!current || current.id !== override.mainComponentId) {
          const target = await figma.getNodeByIdAsync(override.mainComponentId);
          if (target && target.type === "COMPONENT") {
            inst.swapComponent(target as ComponentNode);
          }
        }
      } catch {
        /* ignore — not critical, layout/text/paint overrides above already applied */
      }
    }
  }
}

type FixResult = { ok: boolean; error?: string };

// lists: the instances of each component, shared by the fixes of one run.
async function applyAutofixItem(item: AutofixAllItem, lists: InstanceLists = new Map()): Promise<FixResult> {
  const id = String(item.id || "");
  if (!id) return { ok: false, error: "Missing node id." };

  const node = await figma.getNodeByIdAsync(id);
  if (!node || !("id" in node)) return { ok: false, error: "Node not found." };
  return keepingInstanceValues(node as SceneNode, item.issueType, lists, () => applyFix(node, item));
}

async function applyFix(node: BaseNode, item: AutofixAllItem): Promise<FixResult> {
  if (item.issueType === "DETACHED_INSTANCE" || item.kind === "detached") {
    const info = (node as unknown as DetachedInfoHolder).detachedInfo ?? null;
    if (!info) return { ok: false, error: "Node is not detached." };
    const overrides = await collectInstanceOverrides(node as SceneNode);
    const instance = await createInstanceFromDetachedInfo(info);
    if (!instance) return { ok: false, error: "Component not found or unavailable." };
    try {
      const parent = (node as SceneNode).parent;
      if (parent && "insertChild" in parent) {
        const idx = parent.children.indexOf(node as SceneNode);
        parent.insertChild(Math.max(0, idx), instance);
      } else {
        figma.currentPage.appendChild(instance);
      }
      instance.name = (node as SceneNode).name;
      instance.x = (node as SceneNode).x;
      instance.y = (node as SceneNode).y;
      const original = node as unknown as { rotation?: number; opacity?: number; visible?: boolean; locked?: boolean; width?: number; height?: number };
      if ("rotation" in instance) instance.rotation = original.rotation || 0;
      if ("opacity" in instance) instance.opacity = original.opacity ?? 1;
      if ("visible" in instance) instance.visible = original.visible ?? true;
      if ("locked" in instance) instance.locked = original.locked ?? false;
      if (typeof original.width === "number" && typeof original.height === "number") {
        resizeNode(instance, original.width, original.height);
      }
      await applyInstanceOverridesToInstance(instance, overrides);
    } catch (e) {
      // Roll back: never leave a second instance next to the untouched original.
      try {
        instance.remove();
      } catch {
        /* already removed */
      }
      return { ok: false, error: stringifyMessage(e) || "Relink failed." };
    }
    (node as SceneNode).remove();
    return { ok: true };
  }

  if (isTokenIssueType(item.issueType)) {
    return applyTokenBindings(node as SceneNode, item.issueType, item.bindings || []);
  }

  if (item.issueType === "UNSTYLED_TEXT" || item.kind === "text") {
    if (node.type !== "TEXT") return { ok: false, error: "Unsupported node." };
    let candidateId = item.candidateId || "";
    if (!candidateId) {
      if (isMixedTextProps(node as TextNode)) {
        return { ok: false, error: "Mixed text styles." };
      }
      const { recommendedId } = await findTextCandidates(node as TextNode);
      candidateId = recommendedId || "";
      if (!candidateId) return { ok: false, error: "No high-confidence match." };
    }
    if (!candidateId || !candidateId.startsWith("textstyle:")) {
      return { ok: false, error: "Text style not found." };
    }
    const styleId = candidateId.replace("textstyle:", "");
    const style = await figma.getStyleByIdAsync(styleId);
    if (!style || style.type !== "TEXT") return { ok: false, error: "Text style not found." };
    await figma.loadFontAsync((style as TextStyle).fontName);
    await (node as TextNode).setTextStyleIdAsync(styleId);
    return { ok: true };
  }

  let candidateId = item.candidateId || "";

  const kind = item.kind === "stroke" ? "strokes" : "fills";
  if (!candidateId) {
    const color = getSolidPaintColor(node as SceneNode, kind);
    if (!color) return { ok: false, error: "No paint to match." };
    const { recommendedId } = await findColorCandidates(color, node as SceneNode, kind);
    candidateId = recommendedId || "";
  }

  if (!candidateId) return { ok: false, error: "No high-confidence match." };

  if (candidateId.startsWith("style:")) {
    const styleId = candidateId.replace("style:", "");
    // documentAccess is "dynamic-page": the sync fillStyleId/strokeStyleId setters throw.
    const styleHolder = node as unknown as PaintHolder;
    if (kind === "fills" && styleHolder.setFillStyleIdAsync) {
      await styleHolder.setFillStyleIdAsync(styleId);
    } else if (kind === "strokes" && styleHolder.setStrokeStyleIdAsync) {
      await styleHolder.setStrokeStyleIdAsync(styleId);
    } else {
      return { ok: false, error: "Unsupported node." };
    }
    return { ok: true };
  }

  const variable = await figma.variables.getVariableByIdAsync(candidateId);
  if (!variable) return { ok: false, error: "Variable not found." };
  const paintHolder = node as unknown as PaintHolder;
  const paints = paintHolder[kind];
  if (!paints || paints === figma.mixed || !Array.isArray(paints) || paints.length === 0) {
    return { ok: false, error: "No paint to bind." };
  }
  const next = paints.slice();
  const idx = next.findIndex((p) => p && p.type === "SOLID" && p.visible !== false);
  const paintIndex = idx >= 0 ? idx : 0;
  const paint = next[paintIndex] as SolidPaint;
  if (!paint || paint.type !== "SOLID") return { ok: false, error: "Unsupported paint type." };
  next[paintIndex] = figma.variables.setBoundVariableForPaint(paint, "color", variable);
  paintHolder[kind] = next;
  return { ok: true };
}

let textStyleCache: { pageId: string; styles: TextStyle[] } | null = null;

async function collectTextStyleIdsFromPage(page: PageNode): Promise<Set<string>> {
  const ids = new Set<string>();
  const stack: SceneNode[] = [...page.children];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    if (node.type === "TEXT") {
      const textNode = node as TextNode;
      const styleId = textNode.textStyleId;
      if (typeof styleId === "string" && styleId) {
        ids.add(styleId);
      } else if (isMixed(styleId) && textNode.characters && textNode.characters.length > 0) {
        const segments = textNode.getStyledTextSegments(["fontName"]);
        for (const seg of segments) {
          const segStyleId = textNode.getRangeTextStyleId(seg.start, seg.end);
          if (typeof segStyleId === "string" && segStyleId) ids.add(segStyleId);
        }
      }
    }
    if (hasChildren(node)) {
      for (const child of node.children) stack.push(child);
    }
  }
  return ids;
}

async function getTextStylesForMatching(): Promise<TextStyle[]> {
  const page = figma.currentPage;
  if (textStyleCache && textStyleCache.pageId === page.id) {
    return textStyleCache.styles;
  }

  const locals = await figma.getLocalTextStylesAsync();
  const styleById = new Map<string, TextStyle>();
  for (const style of locals) styleById.set(style.id, style);

  const ids = await collectTextStyleIdsFromPage(page);
  for (const id of ids) {
    if (styleById.has(id)) continue;
    try {
      const style = await figma.getStyleByIdAsync(id);
      if (style && style.type === "TEXT") {
        styleById.set(style.id, style as TextStyle);
      }
    } catch {
      // ignore missing styles (e.g., removed library)
    }
  }

  const styles = Array.from(styleById.values());
  textStyleCache = { pageId: page.id, styles };
  return styles;
}

// Any truthy entry in a boundVariables map (color, opacity, gradient-stop fields, ...) counts.
function hasTruthyBinding(bindings: unknown): boolean {
  if (!bindings || typeof bindings !== "object") return false;
  const map = bindings as Record<string, unknown>;
  return Object.keys(map).some((k) => !!map[k]);
}

function hasBoundPaintVariable(node: SceneNode, kind: "fills" | "strokes"): boolean {
  const holder = node as unknown as PaintHolder;

  // Node-level bindings
  const bv = holder.boundVariables;
  if (bv && bv[kind]) return true;

  // Paint-level bindings
  if (kind in node) {
    const paints = holder[kind];
    if (!isMixed(paints) && Array.isArray(paints)) {
      for (const paint of paints as ReadonlyArray<Paint>) {
        const p = paint as unknown as { boundVariables?: unknown; gradientStops?: ReadonlyArray<{ boundVariables?: unknown } | undefined> } | undefined;
        if (hasTruthyBinding(p?.boundVariables)) return true;
        const stops = p?.gradientStops;
        if (Array.isArray(stops)) {
          for (const stop of stops) {
            if (hasTruthyBinding(stop?.boundVariables)) return true;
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
const COMPONENT_SET_BORDER: RGB = { r: 151 / 255, g: 71 / 255, b: 255 / 255 };

function isComponentSetChromeStroke(node: SceneNode, visibleStrokes: ReadonlyArray<Paint>): boolean {
  if (node.type !== "COMPONENT_SET") return false;
  const near = (a: number, b: number) => Math.abs(a - b) < 0.01;
  return visibleStrokes.every((p) =>
    p.type === "SOLID" &&
    near(p.color.r, COMPONENT_SET_BORDER.r) &&
    near(p.color.g, COMPONENT_SET_BORDER.g) &&
    near(p.color.b, COMPONENT_SET_BORDER.b) &&
    (p.opacity ?? 1) > 0.99
  );
}

// Variables can't store gradients, so a paint list that is only gradients (plus images) has
// nothing to bind to: that's a limit of tokens, not drift. Reported as an informational count.
function isGradientOnlyPaint(node: SceneNode, kind: "fills" | "strokes"): boolean {
  const paints = (node as unknown as PaintHolder)[kind];
  if (!paints || isMixed(paints) || !Array.isArray(paints)) return false;
  const visible = paints.filter((p) => (p.visible ?? true) === true && p.type !== "IMAGE");
  return visible.length > 0 && visible.every((p) => p.type.indexOf("GRADIENT") === 0);
}

// A gradient that would have been a rogue paint if variables could hold it: counted, not flagged.
function isUntokenizedGradient(node: SceneNode, kind: "fills" | "strokes"): boolean {
  if (isCanvasOrganizer(node) || !isGradientOnlyPaint(node, kind)) return false;
  if (hasBoundPaintVariable(node, kind)) return false;
  const holder = node as unknown as PaintHolder;
  const styleId = kind === "fills" ? holder.fillStyleId : holder.strokeStyleId;
  return !styleId || isMixed(styleId);
}

// Sections organize the canvas; their own fill and stroke are not product UI. Their children are
// still collected and audited normally.
function isCanvasOrganizer(node: SceneNode): boolean {
  return node.type === "SECTION";
}

function hasRogueFill(node: SceneNode): boolean {
  if (!("fills" in node)) return false;
  if (isCanvasOrganizer(node)) return false;

  const paintHolder = node as unknown as PaintHolder;
  const fills = paintHolder.fills;
  if (isMixed(fills) || !Array.isArray(fills) || fills.length === 0) return false;

  const fillStyleId = paintHolder.fillStyleId;

  const visibleFills = fills.filter((p) => (p.visible ?? true) === true);
  if (visibleFills.length === 0) return false;

  // If all visible fills are IMAGE, consider OK
  const hasNonImageVisibleFill = visibleFills.some((p) => p.type !== "IMAGE");
  if (!hasNonImageVisibleFill) return false;
  if (isGradientOnlyPaint(node, "fills")) return false;

  // Variable-bound paints are OK
  if (hasBoundPaintVariable(node, "fills")) return false;

  return !fillStyleId || fillStyleId === "" || isMixed(fillStyleId);
}

function hasRogueStroke(node: SceneNode): boolean {
  if (!("strokes" in node)) return false;
  if (isCanvasOrganizer(node)) return false;

  const paintHolder = node as unknown as PaintHolder;
  const strokes = paintHolder.strokes;
  if (isMixed(strokes) || !Array.isArray(strokes) || strokes.length === 0) return false;

  const strokeStyleId = paintHolder.strokeStyleId;

  const visibleStrokes = strokes.filter((p) => (p.visible ?? true) === true);
  if (visibleStrokes.length === 0) return false;

  // If all visible strokes are IMAGE, consider OK
  const hasNonImageVisibleStroke = visibleStrokes.some((p) => p.type !== "IMAGE");
  if (!hasNonImageVisibleStroke) return false;

  if (isComponentSetChromeStroke(node, visibleStrokes)) return false;
  if (isGradientOnlyPaint(node, "strokes")) return false;

  // Variable-bound paints are OK
  if (hasBoundPaintVariable(node, "strokes")) return false;

  return !strokeStyleId || strokeStyleId === "" || isMixed(strokeStyleId);
}

// ---------- Hardcoded spacing, radius and effects ----------

const TOKEN_KIND_TYPES: Record<string, TokenIssueType | undefined> = {
  spacing: "HARDCODED_SPACING",
  radius: "HARDCODED_RADIUS",
  effect: "UNSTYLED_EFFECT",
};

// Options saved before these checks existed don't mention them: on unless explicitly off.
function isTokenCheckOn(options: AuditOptions, type: TokenIssueType): boolean {
  if (type === "HARDCODED_SPACING") return options.checkSpacing !== false;
  if (type === "HARDCODED_RADIUS") return options.checkRadius !== false;
  return options.checkEffects !== false;
}

type NumberField =
  | "itemSpacing" | "counterAxisSpacing" | "gridRowGap" | "gridColumnGap"
  | "paddingTop" | "paddingRight" | "paddingBottom" | "paddingLeft"
  | "topLeftRadius" | "topRightRadius" | "bottomRightRadius" | "bottomLeftRadius";
type NumberValues = Partial<Record<NumberField, number>>;

const PADDING_FIELDS: readonly NumberField[] = ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"];
const RADIUS_FIELDS: readonly NumberField[] = ["topLeftRadius", "topRightRadius", "bottomRightRadius", "bottomLeftRadius"];

type LayoutHolder = NumberValues & {
  layoutMode?: string;
  layoutWrap?: string;
  primaryAxisAlignItems?: string;
  counterAxisAlignContent?: string;
  gridRowCount?: number;
  gridColumnCount?: number;
  children?: ReadonlyArray<{ layoutPositioning?: string }>;
  effects?: ReadonlyArray<Effect>;
  effectStyleId?: string;
  boundVariables?: Record<string, unknown>;
};

// The gaps that have an effect: "Auto" spacing (space between) ignores the number, and so does a
// frame with a single child. New auto-layout frames start with a gap of 10, so that would be noise.
function activeGapFields(layout: LayoutHolder): NumberField[] {
  if (layout.layoutMode === "GRID") {
    const fields: NumberField[] = [];
    if (Number(layout.gridRowCount || 0) > 1) fields.push("gridRowGap");
    if (Number(layout.gridColumnCount || 0) > 1) fields.push("gridColumnGap");
    return fields;
  }
  const inFlow = (layout.children || []).filter((c) => c.layoutPositioning !== "ABSOLUTE").length;
  if (inFlow < 2) return [];
  const fields: NumberField[] = [];
  if (layout.primaryAxisAlignItems !== "SPACE_BETWEEN") fields.push("itemSpacing");
  if (layout.layoutWrap === "WRAP" && layout.counterAxisAlignContent !== "SPACE_BETWEEN") fields.push("counterAxisSpacing");
  return fields;
}

// Fields of a check that hold a number typed by hand. 0 is the default, not a decision, and a
// negative gap is an overlap, so only positive values count.
function hardcodedNumbers(node: SceneNode, type: TokenIssueType): NumberValues {
  const out: NumberValues = {};
  // The frame around a set of variants organizes the canvas; it never ships.
  if (isCanvasOrganizer(node) || node.type === "COMPONENT_SET") return out;
  const layout = node as unknown as LayoutHolder;
  let fields: readonly NumberField[] = [];
  if (type === "HARDCODED_SPACING" && layout.layoutMode && layout.layoutMode !== "NONE") {
    fields = [...activeGapFields(layout), ...PADDING_FIELDS];
  } else if (type === "HARDCODED_RADIUS" && "topLeftRadius" in node) {
    fields = RADIUS_FIELDS;
  }
  const bound = layout.boundVariables || {};
  for (const field of fields) {
    const value = layout[field];
    if (typeof value === "number" && value > 0 && !bound[field]) out[field] = value;
  }
  return out;
}

function visibleEffects(node: SceneNode): Effect[] {
  const effects = (node as unknown as LayoutHolder).effects;
  return Array.isArray(effects) ? effects.filter((e) => e && e.visible !== false) : [];
}

function hasUnstyledEffect(node: SceneNode): boolean {
  if (isCanvasOrganizer(node) || node.type === "COMPONENT_SET") return false;
  const effects = visibleEffects(node);
  if (!effects.length || (node as unknown as LayoutHolder).effectStyleId) return false;
  // Same rule as paints: values bound to variables are tokenized.
  return !effects.some((e) => hasTruthyBinding((e as unknown as { boundVariables?: unknown }).boundVariables));
}

// Whether the check has anything to look at on this layer, bound or not (it counts as audited).
function usesTokenProperty(node: SceneNode, type: TokenIssueType): boolean {
  if (isCanvasOrganizer(node) || node.type === "COMPONENT_SET") return false;
  const layout = node as unknown as LayoutHolder;
  if (type === "HARDCODED_SPACING") return !!layout.layoutMode && layout.layoutMode !== "NONE";
  if (type === "HARDCODED_RADIUS") return RADIUS_FIELDS.some((f) => Number(layout[f] || 0) > 0);
  return visibleEffects(node).length > 0;
}

// CSS-style pills (9999px) arrive from imports as huge radii like 33554400: that's "Full", not a number to read.
const FULL_VALUE = 9999;
const FULL_TEXT = "Full";

function formatNumber(value: number): string {
  if (value >= FULL_VALUE) return FULL_TEXT;
  return String(Math.round(value * 100) / 100);
}

// One line per value the user would decide on: equal sides are one decision, different ones aren't.
function numberLines(values: NumberValues): TokenLine[] {
  const lines: TokenLine[] = [];
  const same = (...fields: NumberField[]) =>
    fields.every((f) => values[f] !== undefined && formatNumber(values[f] as number) === formatNumber(values[fields[0]] as number));
  const add = (label: string, ...fields: NumberField[]) => {
    if (values[fields[0]] === undefined) return;
    lines.push({ key: fields.join("+"), label, text: formatNumber(values[fields[0]] as number) });
  };
  const pair = (label: string, a: NumberField, aLabel: string, b: NumberField, bLabel: string) => {
    if (same(a, b)) add(label, a, b);
    else {
      add(aLabel, a);
      add(bLabel, b);
    }
  };

  pair("Gap", "itemSpacing", "Gap", "counterAxisSpacing", "Wrap gap");
  pair("Gap", "gridRowGap", "Row gap", "gridColumnGap", "Column gap");

  if (same("paddingTop", "paddingRight", "paddingBottom", "paddingLeft")) {
    add("Padding", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft");
  } else {
    pair("Padding vertical", "paddingTop", "Padding top", "paddingBottom", "Padding bottom");
    pair("Padding horizontal", "paddingLeft", "Padding left", "paddingRight", "Padding right");
  }

  if (same("topLeftRadius", "topRightRadius", "bottomRightRadius", "bottomLeftRadius")) {
    add("Radius", "topLeftRadius", "topRightRadius", "bottomRightRadius", "bottomLeftRadius");
  } else if (same("topLeftRadius", "bottomLeftRadius") || same("topRightRadius", "bottomRightRadius")) {
    pair("Radius left", "topLeftRadius", "Radius top left", "bottomLeftRadius", "Radius bottom left");
    pair("Radius right", "topRightRadius", "Radius top right", "bottomRightRadius", "Radius bottom right");
  } else {
    pair("Radius top", "topLeftRadius", "Radius top left", "topRightRadius", "Radius top right");
    pair("Radius bottom", "bottomLeftRadius", "Radius bottom left", "bottomRightRadius", "Radius bottom right");
  }
  return lines;
}

const EFFECT_LABELS: Record<string, string> = {
  DROP_SHADOW: "Drop shadow",
  INNER_SHADOW: "Inner shadow",
  LAYER_BLUR: "Layer blur",
  BACKGROUND_BLUR: "Backdrop blur",
  NOISE: "Noise",
  TEXTURE: "Texture",
  GLASS: "Glass",
};

// "0 4 8" (x, y, blur, and spread when there is one) for a shadow, "12" for a blur.
function describeEffect(effect: Effect): string {
  const e = effect as unknown as { offset?: { x: number; y: number }; radius?: number; spread?: number };
  const parts = e.offset ? [e.offset.x, e.offset.y, e.radius || 0] : typeof e.radius === "number" ? [e.radius] : [];
  if (e.offset && e.spread) parts.push(e.spread);
  return parts.map(formatNumber).join(" ");
}

// An effect style covers every effect on the layer, so they are one line.
function effectLine(effects: ReadonlyArray<Effect>): TokenLine {
  if (effects.length === 1) {
    return { key: "effects", label: EFFECT_LABELS[effects[0].type] || "Effect", text: describeEffect(effects[0]) };
  }
  const allShadows = effects.every((e) => /SHADOW/.test(e.type));
  return { key: "effects", label: `${effects.length} ${allShadows ? "shadows" : "effects"}`, text: "" };
}

function keepDataKey(type: TokenIssueType): string {
  return `systemic:keep:${type}`;
}

// Values the user chose to keep, by field. Stored with the value: when it changes, it's flagged again.
function getKeptValues(node: SceneNode, type: TokenIssueType): Record<string, unknown> {
  try {
    const kept = JSON.parse(node.getPluginData(keepDataKey(type)) || "{}");
    return kept && typeof kept === "object" ? kept : {};
  } catch {
    return {};
  }
}

function keepTokenLine(node: SceneNode, type: TokenIssueType, lineKey: string): void {
  const values = hardcodedNumbers(node, type);
  const kept = getKeptValues(node, type);
  let changed = false;
  for (const field of lineKey.split("+")) {
    const value = values[field as NumberField];
    if (value === undefined) continue;
    kept[field] = formatNumber(value);
    changed = true;
  }
  if (changed) node.setPluginData(keepDataKey(type), JSON.stringify(kept));
}

// Where a layer stands on one token check: what's still open, and what's ignored (the whole issue,
// or only the values the user kept). Both can exist at once.
function getTokenIssueState(node: SceneNode, type: TokenIssueType): { issue: Issue | null; ignoredIssue: Issue | null } {
  const make = (lines: TokenLine[], kept = false): Issue | null => lines.length === 0 ? null : {
    id: node.id, name: node.name, type, path: getNodePath(node), nodeType: node.type,
    value: lines.map((l) => `${l.label} ${l.text}`.trim()).join("; "),
    lines,
    ...(kept ? { kept } : {}),
  };
  const wholeIgnored = isIssueIgnored(node, type);

  if (type === "UNSTYLED_EFFECT") {
    const issue = hasUnstyledEffect(node) ? make([effectLine(visibleEffects(node))]) : null;
    return wholeIgnored ? { issue: null, ignoredIssue: issue } : { issue, ignoredIssue: null };
  }

  const values = hardcodedNumbers(node, type);
  if (wholeIgnored) return { issue: null, ignoredIssue: make(numberLines(values)) };
  const keptValues = getKeptValues(node, type);
  const open: NumberValues = {};
  const kept: NumberValues = {};
  for (const field of Object.keys(values) as NumberField[]) {
    const value = values[field] as number;
    (keptValues[field] === formatNumber(value) ? kept : open)[field] = value;
  }
  return { issue: make(numberLines(open)), ignoredIssue: make(numberLines(kept), true) };
}

function postTokenIssueState(node: SceneNode, type: TokenIssueType): void {
  figma.ui.postMessage({ type: "issue:state", id: node.id, issueType: type, ...getTokenIssueState(node, type) });
}

async function applyTokenBindings(node: SceneNode, type: TokenIssueType, bindings: readonly TokenBinding[]): Promise<{ ok: boolean; error?: string }> {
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
      const style = await figma.getStyleByIdAsync(styleId);
      if (!style || style.type !== "EFFECT" || !("setEffectStyleIdAsync" in node)) {
        error = "Effect style not found.";
        continue;
      }
      await node.setEffectStyleIdAsync(styleId);
    } else {
      const variable = await figma.variables.getVariableByIdAsync(binding.candidateId);
      if (!variable) {
        error = "Variable not found.";
        continue;
      }
      for (const field of line.key.split("+")) node.setBoundVariable(field as NumberField, variable);
    }
    applied += 1;
  }
  return applied > 0 ? { ok: true } : { ok: false, error: error || "No token selected." };
}

function hasUnstyledText(node: SceneNode): boolean {
  if (node.type !== "TEXT") return false;
  const textStyleId = (node as TextNode).textStyleId as string | typeof figma.mixed;
  return textStyleId === "" || isMixed(textStyleId);
}

const BOUND_TEXT_PROP_LABELS: ReadonlyArray<[string, string]> = [
  ["fontFamily", "family"],
  ["fontSize", "size"],
  ["fontWeight", "weight"],
  ["fontStyle", "weight"],
  ["lineHeight", "line height"],
  ["letterSpacing", "letter spacing"],
  ["fills", "color"],
];

// Human labels for the text properties bound to variables, in a stable order, without duplicates.
function getBoundTextProps(node: TextNode): string[] {
  const bound = node.boundVariables as Record<string, unknown> | undefined;
  if (!bound) return [];
  const out: string[] = [];
  for (const [key, label] of BOUND_TEXT_PROP_LABELS) {
    const v = bound[key];
    const isBound = Array.isArray(v) ? v.some(Boolean) : !!v;
    if (isBound && out.indexOf(label) < 0) out.push(label);
  }
  return out;
}

function isMixedTextProps(node: TextNode): boolean {
  return (
    isMixed(node.fontName) ||
    isMixed(node.fontSize) ||
    isMixed(node.lineHeight) ||
    isMixed(node.letterSpacing)
  );
}

function textLineHeightToPx(lineHeight: LineHeight, fontSize: number): number | null {
  if (!lineHeight) return null;
  if (lineHeight.unit === "AUTO") return null;
  const value = lineHeight.value;
  if (typeof value !== "number") return null;
  if (lineHeight.unit === "PIXELS") return value;
  if (lineHeight.unit === "PERCENT") return fontSize * (value / 100);
  return null;
}

function letterSpacingToPx(letterSpacing: LetterSpacing, fontSize: number): number | null {
  if (!letterSpacing) return null;
  const value = letterSpacing.value;
  if (typeof value !== "number") return null;
  if (letterSpacing.unit === "PIXELS") return value;
  if (letterSpacing.unit === "PERCENT") return fontSize * (value / 100);
  return null;
}

function normalizeTextProps(node: TextNode): {
  fontName: FontName | null;
  fontSize: number | null;
  lineHeightPx: number | null;
  lineHeightAuto: boolean;
  letterSpacingPx: number | null;
} {
  const hasChars = typeof node.characters === "string" && node.characters.length > 0;
  const rangeStart = 0;
  const rangeEnd = hasChars ? 1 : 0;
  const fontName = isMixed(node.fontName) && hasChars ? node.getRangeFontName(rangeStart, rangeEnd) as FontName : node.fontName as FontName;
  const fontSize = isMixed(node.fontSize) && hasChars ? node.getRangeFontSize(rangeStart, rangeEnd) as number : node.fontSize as number;
  const lineHeight = isMixed(node.lineHeight) && hasChars ? node.getRangeLineHeight(rangeStart, rangeEnd) as LineHeight : node.lineHeight as LineHeight;
  const letterSpacing = isMixed(node.letterSpacing) && hasChars ? node.getRangeLetterSpacing(rangeStart, rangeEnd) as LetterSpacing : node.letterSpacing as LetterSpacing;

  const lineHeightAuto = !!(lineHeight && lineHeight.unit === "AUTO");
  const lineHeightPx = fontSize ? textLineHeightToPx(lineHeight as LineHeight, fontSize) : null;
  const letterSpacingPx = fontSize ? letterSpacingToPx(letterSpacing as LetterSpacing, fontSize) : null;

  return {
    fontName: fontName || null,
    fontSize: typeof fontSize === "number" ? fontSize : null,
    lineHeightPx,
    lineHeightAuto,
    letterSpacingPx,
  };
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function rgbaToKey(color: RGBA): string {
  return `${round4(color.r)}|${round4(color.g)}|${round4(color.b)}|${round4(color.a)}`;
}

function rgbaToCss(color: RGBA): string {
  const r = Math.round(color.r * 255);
  const g = Math.round(color.g * 255);
  const b = Math.round(color.b * 255);
  const a = Math.max(0, Math.min(1, typeof color.a === "number" ? color.a : 1));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

function alphaDiffOk(a: RGBA, b: RGBA): boolean {
  const alphaA = typeof a.a === "number" ? a.a : 1;
  const alphaB = typeof b.a === "number" ? b.a : 1;
  return Math.abs(alphaA - alphaB) <= 0.05;
}

function layerKeywordsForNode(node: SceneNode, kind: "fills" | "strokes"): string[] {
  if (kind === "strokes") return ["border", "stroke", "outline", "separator", "divider"];
  if (node.type === "TEXT") return ["text", "fg", "foreground", "font", "label", "typo"];
  if (
    node.type === "VECTOR" ||
    node.type === "BOOLEAN_OPERATION" ||
    node.type === "LINE" ||
    node.type === "STAR" ||
    node.type === "ELLIPSE" ||
    node.type === "POLYGON"
  ) {
    return ["icon", "glyph", "symbol", "graphic", "vector"];
  }
  return ["bg", "background", "surface", "fill", "container", "card"];
}

function nameMatchesKeywords(name: string, keywords: string[]): boolean {
  const lower = name.toLowerCase();
  return keywords.some((k) => {
    const re = new RegExp(`(^|[\\s/_-])${k}($|[\\s/_-])`);
    return re.test(lower);
  });
}

function shouldExcludeForStroke(name: string): boolean {
  const strokeKeywords = ["border", "stroke", "outline", "separator", "divider"];
  const backgroundKeywords = ["bg", "background", "surface", "fill", "container", "card"];
  const isStroke = nameMatchesKeywords(name, strokeKeywords);
  const isBackground = nameMatchesKeywords(name, backgroundKeywords);
  return !isStroke && isBackground;
}

const TEXT_SEMANTIC_GROUPS: Record<string, string[]> = {
  headings: ["h1", "h2", "h3", "heading", "title", "display"],
  body: ["body", "paragraph", "text", "main", "copy"],
  interface: ["label", "button", "input", "caption", "small"],
  code: ["mono", "code", "monospace", "technical"],
};

function textSemanticKeywordsForNode(node: TextNode): string[] {
  const content = `${node.name || ""} ${node.characters || ""}`.toLowerCase();
  const out: string[] = [];
  for (const key of Object.keys(TEXT_SEMANTIC_GROUPS)) {
    const group = TEXT_SEMANTIC_GROUPS[key];
    if (group.some((k) => content.includes(k))) {
      out.push(...group);
    }
  }
  return out;
}

function textSemanticScore(styleName: string, keywords: string[]): number {
  if (!keywords.length) return 0;
  const lower = styleName.toLowerCase();
  return keywords.some((k) => lower.includes(k)) ? 1 : 0;
}

function textStyleHasVariableBindings(style: TextStyle): boolean {
  const bound = style.boundVariables as Record<string, unknown> | undefined;
  if (!bound) return false;
  return Object.keys(bound).some((k) => !!bound[k]);
}

// The text style the same layer has in its main component, for a text layer inside an instance.
// Instance sublayer ids are "I<instance>;…;<source>", and the last segment is the layer in the
// innermost main component. An override (say, Semi Bold → Bold) is what dropped the style.
// A sublayer's id is "I<instance>;<nested instance>;…;<layer>".
const sublayerSegments = (id: string) => id.startsWith("I") ? id.slice(1).split(";") : [id];
const joinSublayerId = (segments: readonly string[]) => segments.length > 1 ? "I" + segments.join(";") : segments[0];

type MainCache = Map<string, Promise<ComponentNode | null>>;

// The same layer in the main component of the instance that the first `depth` segments of its id
// name. In a component of this file that's the rest of the id. A library component's layers have
// other ids here, and the ones in the sublayer's id may belong to unrelated layers of this file,
// so there it's found by its position.
async function findLayerInMain(node: SceneNode, depth: number, mains: MainCache): Promise<BaseNode | null> {
  const segments = sublayerSegments(node.id);
  const instanceId = joinSublayerId(segments.slice(0, depth));
  const path: { index: number; name: string; type: string }[] = [];
  let n: BaseNode = node;
  while (n.id !== instanceId) {
    const parent: (BaseNode & ChildrenMixin) | null = n.parent;
    if (!parent) return null;
    path.unshift({ index: parent.children.findIndex((c) => c.id === n.id), name: n.name, type: n.type });
    n = parent;
  }
  if (n.type !== "INSTANCE") return null;
  let loading = mains.get(instanceId);
  if (!loading) mains.set(instanceId, loading = n.getMainComponentAsync());
  const main = await loading;
  if (!main) return null;
  if (!main.remote) return figma.getNodeByIdAsync(joinSublayerId(segments.slice(depth)));
  let layer: SceneNode = main;
  for (const step of path) {
    const next: SceneNode | undefined = "children" in layer ? layer.children[step.index] : undefined;
    // Something else is there when a nested instance was swapped or a slot was filled.
    if (!next || next.type !== step.type || next.name !== step.name) return null;
    layer = next;
  }
  return layer;
}

async function getMainComponentTextStyle(node: TextNode): Promise<TextStyle | null> {
  if (!node.id.startsWith("I") || node.id.indexOf(";") < 0) return null;
  try {
    const source = await findLayerInMain(node, sublayerSegments(node.id).length - 1, new Map());
    if (!source || source.type !== "TEXT") return null;
    const styleId = source.textStyleId;
    if (typeof styleId !== "string" || !styleId) return null;
    const style = await figma.getStyleByIdAsync(styleId);
    return style && style.type === "TEXT" ? (style as TextStyle) : null;
  } catch {
    return null;
  }
}

async function findTextCandidates(node: TextNode): Promise<{
  candidates: AutofixCandidate[];
  recommendedId: string | null;
  // Pre-selected in the row but never auto-applied by Fix all: the main component's style, which
  // may undo a deliberate override. null when there is none or it already is the recommendation.
  suggestedId: string | null;
  mixed: boolean;
}> {
  const mixed = isMixedTextProps(node);
  const props = normalizeTextProps(node);
  if (!props.fontName || !props.fontSize) {
    return { candidates: [], recommendedId: null, suggestedId: null, mixed };
  }

  const styles = await getTextStylesForMatching();
  const candidates: AutofixCandidate[] = [];
  const keywords = textSemanticKeywordsForNode(node);

  for (const style of styles) {
    const styleFont = style.fontName;
    if (!styleFont) continue;
    if (styleFont.family !== props.fontName.family) continue;
    if (styleFont.style !== props.fontName.style) continue;

    const sizeDiff = Math.abs(style.fontSize - props.fontSize);

    const styleLineHeight = style.lineHeight as LineHeight;
    const styleLineAuto = !!(styleLineHeight && styleLineHeight.unit === "AUTO");
    const styleLinePx = textLineHeightToPx(styleLineHeight, style.fontSize);

    const lineDiff = (props.lineHeightAuto && styleLineAuto)
      ? 0
      : (props.lineHeightPx != null && styleLinePx != null ? Math.abs(styleLinePx - props.lineHeightPx) : null);

    const styleLetterSpacing = style.letterSpacing as LetterSpacing;
    const styleLetterPx = letterSpacingToPx(styleLetterSpacing, style.fontSize);
    const letterDiff = (props.letterSpacingPx != null && styleLetterPx != null)
      ? Math.abs(styleLetterPx - props.letterSpacingPx)
      : null;

    let matchLevel: "perfect" | "near" | "partial" | null = null;

    const exactLine = (props.lineHeightAuto && styleLineAuto) || (lineDiff != null && lineDiff <= 0.01);
    const exactLetter = letterDiff != null && letterDiff <= 0.01;
    if (sizeDiff <= 0.01 && exactLine && exactLetter) {
      matchLevel = "perfect";
    } else if (sizeDiff <= 1 && (lineDiff != null && lineDiff <= 2)) {
      matchLevel = "near";
    } else {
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

  const sourceStyle = await getMainComponentTextStyle(node);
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
  const levelRank = (c: AutofixCandidate) => (c.matchLevel === "perfect" ? 3 : c.matchLevel === "near" ? 2 : 1);
  const sorted = candidates.sort((a, b) => {
    const dm = Number(!!b.fromMainComponent) - Number(!!a.fromMainComponent);
    if (dm !== 0) return dm;
    const dl = levelRank(b) - levelRank(a);
    if (dl !== 0) return dl;
    const ds = (b.score || 0) - (a.score || 0);
    if (ds !== 0) return ds;
    return (a.displayName || a.name).localeCompare(b.displayName || b.name);
  });

  const source = sorted.find((c) => c.fromMainComponent);
  const exact = (c: AutofixCandidate) => c.matchLevel === "perfect" || c.matchLevel === "near";
  const perfect = sorted.find((c) => c.matchLevel === "perfect");
  const near = sorted.find((c) => c.matchLevel === "near");
  // A main-component style that also matches the layer's properties is safe to auto-apply.
  const recommended = (source && exact(source) ? source : null) || perfect || near || null;
  const suggestedId = source && source !== recommended ? source.id : null;

  return { candidates: sorted, recommendedId: recommended ? recommended.id : null, suggestedId, mixed };
}

type Lab = { l: number; a: number; b: number };

function nodeScopeForVariable(node: SceneNode, kind: "fills" | "strokes"): string[] {
  const scopes: string[] = ["ALL_SCOPES"];
  if (kind === "strokes") {
    scopes.push("STROKE_COLOR");
    return scopes;
  }

  scopes.push("ALL_FILLS");
  if (node.type === "TEXT") {
    scopes.push("TEXT_FILL");
    return scopes;
  }
  if (
    node.type === "FRAME" ||
    node.type === "COMPONENT" ||
    node.type === "COMPONENT_SET" ||
    node.type === "INSTANCE"
  ) {
    scopes.push("FRAME_FILL");
    scopes.push("SHAPE_FILL");
    return scopes;
  }
  scopes.push("SHAPE_FILL");
  return scopes;
}

function variableMatchesScope(variable: Variable, node: SceneNode, kind: "fills" | "strokes"): boolean {
  const scopes: string[] = Array.isArray(variable.scopes) ? variable.scopes.map(String) : [];
  if (scopes.length === 0) return true;
  if (scopes.indexOf("ALL_SCOPES") >= 0) return true;
  const targetScopes = nodeScopeForVariable(node, kind);
  return targetScopes.some((s) => scopes.indexOf(s) >= 0);
}

function nameIntentScore(name: string): number {
  const lower = String(name || "").toLowerCase();
  const token = (t: string) => new RegExp(`(^|[\\s/_-])${t}(?=$|[\\s/_-])`, "i").test(lower);
  let score = 0;
  if (token("primary")) score += 1.5;
  else if (token("secondary")) score += 1;
  else if (token("tertiary")) score += 0.5;
  if (token("inverse")) score -= 0.5;
  if (token("disabled")) score -= 0.5;
  return score;
}

function getModeIdForCollection(node: SceneNode, collection: VariableCollection | null | undefined): string | null {
  if (!collection || !collection.id) return null;
  const modes = node as unknown as { resolvedVariableModes?: Record<string, string>; explicitVariableModes?: Record<string, string> };
  const resolved = modes.resolvedVariableModes;
  if (resolved && resolved[collection.id]) return resolved[collection.id];
  const explicit = modes.explicitVariableModes;
  if (explicit && explicit[collection.id]) return explicit[collection.id];
  if (collection.defaultModeId) return collection.defaultModeId;
  if (Array.isArray(collection.modes) && collection.modes[0]?.modeId) return collection.modes[0].modeId;
  return null;
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function rgbToLab(color: RGBA): Lab {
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

function xyzToLabHelper(t: number): number {
  const delta = 6 / 29;
  return t > Math.pow(delta, 3) ? Math.cbrt(t) : t / (3 * delta * delta) + 4 / 29;
}

function deg2rad(deg: number): number {
  return (deg * Math.PI) / 180;
}

function rad2deg(rad: number): number {
  return (rad * 180) / Math.PI;
}

function deltaE2000(lab1: Lab, lab2: Lab): number {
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
  } else if (dhp > 180) {
    dhp -= 360;
  } else if (dhp < -180) {
    dhp += 360;
  }

  const dLp = L2 - L1;
  const dCp = C2p - C1p;
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(deg2rad(dhp / 2));

  let avgHp = h1p + h2p;
  if (C1p * C2p === 0) {
    avgHp = h1p + h2p;
  } else if (Math.abs(h1p - h2p) > 180) {
    avgHp = h1p + h2p + (h1p + h2p < 360 ? 360 : -360);
  }
  avgHp /= 2;

  const T =
    1 -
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

  const dE = Math.sqrt(
    Math.pow(dLp / SL, 2) +
      Math.pow(dCp / SC, 2) +
      Math.pow(dHp / SH, 2) +
      RT * (dCp / SC) * (dHp / SH)
  );
  return dE;
}

function paintToRgba(paint: Paint): RGBA | null {
  if (!paint || paint.type !== "SOLID") return null;
  const opacity = typeof paint.opacity === "number" ? paint.opacity : 1;
  return {
    r: paint.color.r,
    g: paint.color.g,
    b: paint.color.b,
    a: opacity,
  };
}

function describeIssueValue(node: SceneNode, type: IssueType): string {
  if (type === "ROGUE_FILL" || type === "ROGUE_STROKE") {
    const color = getSolidPaintColor(node, type === "ROGUE_FILL" ? "fills" : "strokes");
    if (!color) return "non-solid paint";
    const hex = [color.r, color.g, color.b].map((c) => ("0" + Math.round(c * 255).toString(16)).slice(-2)).join("").toUpperCase();
    return `#${hex} ${Math.round((typeof color.a === "number" ? color.a : 1) * 100)}%`;
  }
  if (type === "UNSTYLED_TEXT" && node.type === "TEXT") {
    const { fontName, fontSize } = node;
    if (isMixed(fontName) || isMixed(fontSize)) return "mixed";
    return `${fontName.family} ${fontName.style} ${fontSize}`;
  }
  return "";
}

function getSolidPaintColor(node: SceneNode, kind: "fills" | "strokes"): RGBA | null {
  const paints = (node as unknown as PaintHolder)[kind];
  if (!paints || paints === figma.mixed || !Array.isArray(paints)) return null;
  // Same paint the bind step targets: the first visible SOLID paint.
  const paint = paints.find((p) => p && p.type === "SOLID" && p.visible !== false);
  if (!paint) return null;
  return paintToRgba(paint);
}

function isVariableAlias(value: unknown): value is { type: "VARIABLE_ALIAS"; id: string } {
  const v = value as { type?: unknown; id?: unknown } | null | undefined;
  return !!v && typeof v === "object" && v.type === "VARIABLE_ALIAS" && typeof v.id === "string";
}

function pickModeIdForVariable(variable: Variable | null | undefined, preferredModeId?: string | null): string | null {
  if (!variable) return null;
  const valuesByMode = variable.valuesByMode || {};
  if (preferredModeId && valuesByMode[preferredModeId] != null) return preferredModeId;
  const keys = Object.keys(valuesByMode);
  return keys.length ? keys[0] : null;
}

async function resolveVariableColor(variable: Variable | null | undefined, modeId: string, seen: Set<string>): Promise<RGBA | null> {
  if (!variable) return null;
  if (seen.has(variable.id)) return null;
  seen.add(variable.id);

  const preferredModeId = modeId || null;
  const valuesByMode = variable.valuesByMode || {};
  const resolvedModeId = pickModeIdForVariable(variable, preferredModeId);
  if (!resolvedModeId) return null;

  const value = valuesByMode[resolvedModeId];
  if (!value) return null;

  if (isVariableAlias(value)) {
    const aliasVar = await figma.variables.getVariableByIdAsync(value.id);
    if (!aliasVar) return null;
    const aliasModeId = pickModeIdForVariable(aliasVar, resolvedModeId);
    return resolveVariableColor(aliasVar, aliasModeId || resolvedModeId, seen);
  }

  if (typeof value === "object" && value && "r" in value && "g" in value && "b" in value) {
    const rgba = value as RGBA;
    const alpha = typeof rgba.a === "number" ? rgba.a : 1;
    return { r: rgba.r, g: rgba.g, b: rgba.b, a: alpha };
  }

  return null;
}

async function getLocalVariablesCached(source: VariableSource): Promise<{ collections: VariableCollection[]; vars: Variable[] }> {
  const cached = source.local;
  if (cached && Date.now() - cached.ts < LOCAL_VARS_CACHE_TTL_MS) {
    return { collections: cached.collections, vars: cached.vars };
  }
  // A fetch is already in flight: share it instead of racing several concurrent candidate
  // requests (maxConcurrent=3 on the UI side) into duplicate Figma API calls before the first
  // one has a chance to populate the cache above.
  if (source.localPromise) return source.localPromise;
  source.localPromise = (async () => {
    try {
      const collections = await figma.variables.getLocalVariableCollectionsAsync();
      const vars = await figma.variables.getLocalVariablesAsync(source.type);
      source.local = { collections, vars, ts: Date.now() };
      return { collections, vars };
    } finally {
      source.localPromise = null;
    }
  })();
  return source.localPromise;
}

async function findColorCandidates(target: RGBA, consumer: SceneNode, kind: "fills" | "strokes"): Promise<{
  candidates: AutofixCandidate[];
  recommendedId: string | null;
  debug: {
    totalVariables: number;
    totalCollections: number;
    localVariables: number;
    libraryVariables: number;
    libraryCollections: number;
    libraryImportErrors: number;
    libraryImporting: boolean;
    targetKey: string;
  };
}> {
  const candidates: AutofixCandidate[] = [];
  const targetKey = rgbaToKey(target);

  const varsApi = figma.variables;
  const { collections, vars: localVars } = await getLocalVariablesCached(colorVariables);
  // Throttled (5s) when nothing is cached yet, so an empty or failing library isn't re-imported per row.
  const libraryVars = await loadLibraryVariables(varsApi, colorVariables);
  const variableMap = new Map<string, Variable>();
  for (const v of localVars) variableMap.set(v.id, v);
  for (const v of libraryVars) variableMap.set(v.id, v);
  const variables = Array.from(variableMap.values());
  const collectionById = new Map<string, VariableCollection>();
  for (const c of collections) collectionById.set(c.id, c);

  for (const v of variables) {
    const variable = v;
    if (variable.resolvedType !== "COLOR") continue;
    const name = String(variable.name || "");
    const isHidden = name.startsWith(".") || name.startsWith("-");
    if (name.startsWith("_")) continue;
    if (kind === "strokes" && shouldExcludeForStroke(name)) continue;

    let collection: VariableCollection | null | undefined = collectionById.get(variable.variableCollectionId);
    if (!collection && variable.variableCollectionId) {
      try {
        collection = await figma.variables.getVariableCollectionByIdAsync(variable.variableCollectionId);
      } catch {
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
    let resolvedColor: RGBA | null = null;
    let deltaE: number | null = null;
    let layerScore = 0;
    let resolvedForConsumer = false;
    const keywords = layerKeywordsForNode(consumer, kind);
    try {
      const resolved = (variable as Variable).resolveForConsumer(consumer);
      if (resolved && resolved.resolvedType === "COLOR" && typeof resolved.value === "object" && resolved.value) {
        resolvedForConsumer = true;
        const v = resolved.value as RGBA;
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
    } catch (_e) {
      // fallback below
    }
    // resolveForConsumer already gave a definitive color: a miss is a miss, no async re-resolution.
    if (!matched && resolvedForConsumer) continue;
    if (!matched) {
      const rawValue = modeId ? valuesByMode[modeId] : null;
      if (rawValue && isVariableAlias(rawValue)) aliasHit = true;
      const cacheKey = `${variable.id}|${modeId || ""}`;
      let resolved: RGBA | null;
      if (variableColorCache.has(cacheKey)) {
        resolved = variableColorCache.get(cacheKey) ?? null;
      } else {
        resolved = await resolveVariableColor(variable, modeId || "", new Set<string>());
        variableColorCache.set(cacheKey, resolved);
      }
      if (!resolved) continue;
      if (!alphaDiffOk(target, resolved)) continue;
      const d = deltaE2000(rgbToLab(target), rgbToLab(resolved));
      if (d >= 5) continue;
      matched = true;
      resolvedColor = resolved;
      deltaE = d;
      layerScore = nameMatchesKeywords(name, keywords) ? 3 : 0;
    }
    if (!matched) continue;

    const collectionName = String(collection?.name || "Variables");
    const isSemantic = /semantic|ui|theme|token/i.test(collectionName);
    const isLocal = !(collection?.remote === true) && !(variable.remote === true);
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
    const styles = await figma.getLocalPaintStylesAsync();
    for (const style of styles) {
      const paints = style.paints || [];
      const paint = paints.find((p) => p && p.visible !== false) || paints[0];
      const color = paintToRgba(paint as Paint);
      if (!color) continue;
      if (rgbaToKey(color) !== targetKey) continue;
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
    if (c.source !== "variable") return true;
    const variable = variables.find((v) => v.id === c.id);
    if (!variable) return true;
    return variableMatchesScope(variable, consumer, kind);
  });

  const activeList = scoped.length > 0 ? scoped : (kind === "strokes" ? [] : candidates);

  activeList.sort((a, b) => {
    const deltaA = typeof a.deltaE === "number" ? a.deltaE : 999;
    const deltaB = typeof b.deltaE === "number" ? b.deltaE : 999;
    if (deltaA !== deltaB) return deltaA - deltaB;
    const scoreDelta = (b.score || 0) - (a.score || 0);
    if (scoreDelta !== 0) return scoreDelta;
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
}

// ---------- Token matching for spacing, radius and effects ----------

const NUMBER_USE_NAMES: Record<"GAP" | "CORNER_RADIUS", RegExp> = {
  GAP: /spac(e|ing)|gap|padding|inset|gutter|margin|stack|inline/i,
  CORNER_RADIUS: /radius|radii|corner|round/i,
};
const OTHER_NUMBER_NAMES = /font|text|type|typography|line-?height|leading|letter|tracking|paragraph|weight|opacity|alpha|duration|delay|motion|z-?index|breakpoint|viewport|screen|border|stroke|outline|icon|blur|shadow|elevation|column/i;

// A variable whose name says it's for something else (font/size/14) shouldn't be offered as a gap,
// even when its scope allows every use, which is Figma's default.
function nameFitsNumberUse(name: string, scope: "GAP" | "CORNER_RADIUS"): boolean {
  if (NUMBER_USE_NAMES[scope].test(name)) return true;
  if (NUMBER_USE_NAMES[scope === "GAP" ? "CORNER_RADIUS" : "GAP"].test(name)) return false;
  return !OTHER_NUMBER_NAMES.test(name);
}

type NumberToken = { variable: Variable; value: number; collectionName: string; score: number };

async function getNumberTokens(node: SceneNode, scope: "GAP" | "CORNER_RADIUS"): Promise<NumberToken[]> {
  const { collections, vars } = await getLocalVariablesCached(numberVariables);
  const libraryVars = await loadLibraryVariables(figma.variables, numberVariables);
  const byId = new Map<string, Variable>();
  for (const v of [...vars, ...libraryVars]) byId.set(v.id, v);
  const collectionById = new Map(collections.map((c): [string, VariableCollection] => [c.id, c]));

  const tokens: NumberToken[] = [];
  for (const variable of byId.values()) {
    const name = String(variable.name || "");
    // Private or hidden by naming convention, same as for colors.
    if (/^[_.-]/.test(name)) continue;
    const scopes: string[] = Array.isArray(variable.scopes) ? variable.scopes.map(String) : [];
    const scoped = scopes.indexOf(scope) >= 0;
    // No scopes at all means the author hid it from every picker (usually primitives).
    if (!scoped && (scopes.indexOf("ALL_SCOPES") < 0 || !nameFitsNumberUse(name, scope))) continue;

    let value: number;
    try {
      const resolved = variable.resolveForConsumer(node);
      if (!resolved || typeof resolved.value !== "number") continue;
      value = resolved.value;
    } catch {
      continue;
    }

    let collection: VariableCollection | null = collectionById.get(variable.variableCollectionId) || null;
    if (!collection) {
      try {
        collection = await figma.variables.getVariableCollectionByIdAsync(variable.variableCollectionId);
        if (collection) collectionById.set(collection.id, collection);
      } catch {
        collection = null;
      }
    }
    const collectionName = String(collection?.name || "Variables");
    if (/^[_.-]/.test(collectionName)) continue;
    const isAlias = Object.keys(variable.valuesByMode || {}).some((m) => isVariableAlias(variable.valuesByMode[m]));
    const score = (scoped ? 2 : 0) + (isAlias ? 2 : 0) + (NUMBER_USE_NAMES[scope].test(name) ? 1 : 0)
      + (/semantic|ui|theme|token/i.test(collectionName) ? 1 : 0) + (variable.remote ? 0 : 0.5);
    tokens.push({ variable, value, collectionName, score });
  }
  return tokens;
}

const MAX_EXACT_TOKENS = 8;

// Every token with exactly this value, best first; then the closest one below and above, for the
// user to choose. A nearest match changes the layout, so it's never recommended.
function matchNumber(text: string, line: TokenLine, tokens: readonly NumberToken[], fullRadius: number): TokenCandidate[] {
  const value = text === FULL_TEXT ? FULL_VALUE : Number(text);
  // "Padding" or "Gap" in the token name when the line is about the same thing.
  const intent = (t: NumberToken) => {
    const isPadding = /^Padding/.test(line.label);
    const isGap = /gap$/i.test(line.label);
    const n = t.variable.name;
    if (isPadding) return /padding|inset/i.test(n) ? 3 : /gap/i.test(n) ? -3 : 0;
    if (isGap) return /gap/i.test(n) ? 3 : /padding|inset/i.test(n) ? -3 : 0;
    return 0;
  };
  const rank = (a: NumberToken, b: NumberToken) =>
    (b.score + intent(b)) - (a.score + intent(a)) || a.variable.name.localeCompare(b.variable.name);
  // 999, 1000 and 9999 all mean "fully round" once they pass half the layer's shorter side.
  const isFull = (n: number) => fullRadius > 0 && n >= 99 && n >= fullRadius;
  const isExact = (t: NumberToken) => formatNumber(t.value) === text || (isFull(value) && isFull(t.value));
  const toCandidate = (t: NumberToken, exact: boolean): TokenCandidate => {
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
  if (exact.length) return exact.map((t) => toCandidate(t, true));
  if (text === FULL_TEXT) return [];

  // Offering 999 for a radius of 60 isn't a suggestion: past the value's own size, nothing is near.
  const reach = Math.max(value, 8);
  const nearestOf = (list: NumberToken[]) =>
    list.filter((t) => Math.abs(t.value - value) <= reach).sort((a, b) => Math.abs(a.value - value) - Math.abs(b.value - value) || rank(a, b))[0];
  return [
    // 0 is "no spacing", which is never what someone who typed 2 was after.
    nearestOf(tokens.filter((t) => t.value < value && t.value > 0)),
    nearestOf(tokens.filter((t) => t.value > value)),
  ]
    .filter((t): t is NumberToken => !!t)
    .sort((a, b) => Math.abs(a.value - value) - Math.abs(b.value - value))
    .map((t) => toCandidate(t, false));
}

let effectStyleCache: { pageId: string; styles: EffectStyle[] } | null = null;

// Local effect styles plus the ones already used on this page: Figma has no API to list the styles
// of a library, so a library style is known only where it's in use (same as text styles).
async function getEffectStylesForMatching(): Promise<EffectStyle[]> {
  const page = figma.currentPage;
  if (effectStyleCache && effectStyleCache.pageId === page.id) return effectStyleCache.styles;
  const byId = new Map<string, EffectStyle>();
  for (const style of await figma.getLocalEffectStylesAsync()) byId.set(style.id, style);
  const used = new Set<string>();
  const stack: SceneNode[] = [...page.children];
  while (stack.length) {
    const node = stack.pop() as SceneNode;
    const id = (node as unknown as LayoutHolder).effectStyleId;
    if (typeof id === "string" && id) used.add(id);
    if (hasChildren(node)) stack.push(...node.children);
  }
  for (const id of used) {
    if (byId.has(id)) continue;
    try {
      const style = await figma.getStyleByIdAsync(id);
      if (style && style.type === "EFFECT") byId.set(id, style as EffectStyle);
    } catch {
      // ignore missing styles (e.g., removed library)
    }
  }
  const styles = Array.from(byId.values()).filter((s) => !/^[_.-]/.test(s.name));
  effectStyleCache = { pageId: page.id, styles };
  return styles;
}

// How far apart two effect stacks are, in pixels plus color. null when they aren't the same kind.
function effectDistance(a: ReadonlyArray<Effect>, b: ReadonlyArray<Effect>): number | null {
  if (a.length !== b.length) return null;
  type Shape = { offset?: { x: number; y: number }; radius?: number; spread?: number; color?: RGBA; blendMode?: string };
  let total = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i].type !== b[i].type) return null;
    // Noise, texture and glass have settings this doesn't compare, so they can't be called a match.
    if (!/SHADOW|BLUR/.test(a[i].type)) return null;
    const x = a[i] as unknown as Shape;
    const y = b[i] as unknown as Shape;
    total += Math.abs((x.radius || 0) - (y.radius || 0)) + Math.abs((x.spread || 0) - (y.spread || 0));
    if (x.offset && y.offset) total += Math.abs(x.offset.x - y.offset.x) + Math.abs(x.offset.y - y.offset.y);
    if (x.color && y.color) {
      total += 20 * (Math.abs(x.color.r - y.color.r) + Math.abs(x.color.g - y.color.g) + Math.abs(x.color.b - y.color.b) + Math.abs(x.color.a - y.color.a));
    }
    if ((x.blendMode || "NORMAL") !== (y.blendMode || "NORMAL")) total += 1;
  }
  return total;
}

async function matchEffects(effects: ReadonlyArray<Effect>): Promise<TokenCandidate[]> {
  const matches: Array<{ style: EffectStyle; distance: number }> = [];
  for (const style of await getEffectStylesForMatching()) {
    const distance = effectDistance(effects, style.effects.filter((e) => e.visible !== false));
    if (distance !== null) matches.push({ style, distance });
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
}

async function findTokenLineCandidates(node: SceneNode, type: TokenIssueType): Promise<Record<string, unknown>> {
  const { issue } = getTokenIssueState(node, type);
  const lines = issue && issue.lines ? issue.lines : [];
  if (type === "UNSTYLED_EFFECT") {
    const candidates = lines.length ? await matchEffects(visibleEffects(node)) : [];
    return { lines: lines.map((l) => ({ key: l.key, text: l.text, candidates })) };
  }
  const tokens = await getNumberTokens(node, type === "HARDCODED_SPACING" ? "GAP" : "CORNER_RADIUS");
  const box = node as unknown as { width?: number; height?: number };
  const fullRadius = type === "HARDCODED_RADIUS" ? Math.min(box.width || 0, box.height || 0) / 2 : 0;
  return {
    lines: lines.map((l) => ({ key: l.key, text: l.text, candidates: matchNumber(l.text, l, tokens, fullRadius) })),
    debug: {
      libraryVariables: numberVariables.library.size,
      libraryCollections: libraryCollectionsCount,
      libraryImporting: numberVariables.loading,
    },
  };
}

// ---- Issues that come from a main component ----

type SourceLayer = {
  // null: the layer doesn't have this issue (or it's ignored there).
  match: string | null;
  text: string;
  componentId: string;
  name: string;
  editable: boolean;
};

function owningComponent(node: BaseNode): ComponentNode | null {
  for (let n: BaseNode | null = node; n && n.type !== "PAGE" && n.type !== "DOCUMENT"; n = n.parent) {
    if (n.type === "COMPONENT") return n;
  }
  return null;
}

// A component deleted from the file still answers through its instances, but has no page.
function isOnPage(node: BaseNode): boolean {
  let n: BaseNode | null = node;
  while (n && n.type !== "PAGE") n = n.parent;
  return !!n;
}

// What must be equal for two layers to have "the same issue", or null when there's no open issue.
function issueMatch(node: SceneNode, type: IssueType): string | null {
  if (isTokenIssueType(type)) {
    const { issue } = getTokenIssueState(node, type);
    if (!issue) return null;
    // Two shadows can read the same ("0 4 8") and differ in color.
    if (type === "UNSTYLED_EFFECT") return JSON.stringify(visibleEffects(node));
    return (issue.lines || []).map((l) => `${l.key}=${l.text}`).join(";");
  }
  if (isIssueIgnored(node, type)) return null;
  if (type === "ROGUE_FILL") return hasRogueFill(node) ? describeIssueValue(node, type) : null;
  if (type === "ROGUE_STROKE") return hasRogueStroke(node) ? describeIssueValue(node, type) : null;
  if (type === "UNSTYLED_TEXT" && node.type === "TEXT" && hasUnstyledText(node)) {
    return JSON.stringify([normalizeTextProps(node), isMixedTextProps(node)]);
  }
  return null;
}

function issueText(node: SceneNode, type: IssueType): string {
  if (type === "UNSTYLED_TEXT" && node.type === "TEXT") {
    const { fontName, fontSize } = node;
    return isMixed(fontName) || isMixed(fontSize) ? "Mixed" : `${fontName.style} ${formatNumber(fontSize)}`;
  }
  return describeIssueValue(node, type).replace(/ 100%$/, "").replace(/^non-solid paint$/, "Not solid");
}

function readSourceLayer(node: SceneNode, type: IssueType): SourceLayer | null {
  const component = owningComponent(node);
  if (!component) return null;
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
async function findIssueSource(node: SceneNode, type: IssueType, cache: Map<string, SourceLayer | null>, mains: MainCache): Promise<Pick<Issue, "source" | "overrideOf">> {
  const match = issueMatch(node, type);
  if (match === null) return {};
  const segments = sublayerSegments(node.id);
  const read = (found: BaseNode | null): SourceLayer | null => {
    if (!found || found.type === "PAGE" || found.type === "DOCUMENT") return null;
    const key = `${found.id}|${type}`;
    let layer = cache.get(key);
    if (layer === undefined) cache.set(key, layer = readSourceLayer(found as SceneNode, type));
    return layer;
  };

  let source: IssueSource | undefined;
  const use = (layer: SourceLayer, layerId: string, instanceId: string) => {
    source = { layerId, componentId: layer.componentId, name: layer.name, editable: layer.editable, instanceId, match, text: layer.text };
  };

  // Scanned directly: a layer of a main component is its own source, unless it's an instance in
  // there that got the value from its own component.
  if (segments.length === 1) {
    const own = read(node);
    if (own) use(own, node.id, "");
  }
  for (let k = 1; k < segments.length; k++) {
    const found = await findLayerInMain(node, k, mains);
    const layer = read(found);
    // Not there when a nested instance was swapped for another component: look further in.
    if (!found || !layer) continue;
    const instanceId = joinSublayerId(segments.slice(0, k));
    if (layer.match !== match) {
      return source ? { source } : { overrideOf: { componentId: layer.componentId, instanceId } };
    }
    use(layer, found.id, instanceId);
  }
  // The instance's own padding, fill or radius: compare with its main component.
  if (node.type === "INSTANCE") {
    const main = await node.getMainComponentAsync();
    const layer = read(main);
    if (main && layer) {
      if (layer.match === match) use(layer, main.id, node.id);
      else if (!source) return { overrideOf: { componentId: layer.componentId, instanceId: node.id } };
    }
  }
  return source ? { source } : {};
}

async function addIssueSources(issues: readonly Issue[], nodesById: ReadonlyMap<string, SceneNode>): Promise<void> {
  const cache = new Map<string, SourceLayer | null>();
  const mains: MainCache = new Map();
  let done = 0;
  for (const issue of issues) {
    const node = issue.type === "DETACHED_INSTANCE" ? undefined : nodesById.get(issue.id);
    if (!node) continue;
    try {
      Object.assign(issue, await findIssueSource(node, issue.type, cache, mains));
    } catch {
      // Without a source the issue is simply listed on its own.
    }
    if (++done % 200 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

// ---- Values changed by hand on instances ----
//
// When a layer of a main component gets a token or a style, Figma drops the instances' own value
// for it: a gap of 20 on one card becomes the component's space/300. (Only paints bound to a
// variable leave an instance's own paint alone. Checked in a real file, 2026-12-23.) So a fix
// reads those values first, and puts back the ones that changed.

type InstanceLists = Map<string, Promise<InstanceNode[]>>;
type LayerValue = { key: string; fonts?: FontName[]; restore: () => Promise<void> };

const TEXT_STYLE_FIELDS = [
  "textStyleId", "fontName", "fontSize", "lineHeight", "letterSpacing", "textCase", "textDecoration",
  "paragraphSpacing", "paragraphIndent", "listSpacing", "boundVariables",
] as const;

// The same layer in every instance, going out from the component: an instance inside another
// component comes before that component's own instances, which follow it.
async function layersInInstances(node: SceneNode, lists: InstanceLists): Promise<SceneNode[]> {
  const found: SceneNode[] = [];
  const seen = new Set([node.id]);
  const queue: SceneNode[] = [node];
  for (let i = 0; i < queue.length; i++) {
    const layer = queue[i];
    const component = owningComponent(layer);
    if (!component || component.remote) continue;
    let list = lists.get(component.id);
    if (!list) lists.set(component.id, list = component.getInstancesAsync());
    for (const instance of await list) {
      const id = layer.id === component.id ? instance.id
        : joinSublayerId([...sublayerSegments(instance.id), ...sublayerSegments(layer.id)]);
      if (seen.has(id)) continue;
      seen.add(id);
      // Not there when a nested instance was swapped.
      const same = await figma.getNodeByIdAsync(id);
      if (!same) continue;
      found.push(same as SceneNode);
      queue.push(same as SceneNode);
    }
  }
  return found;
}

function readNumberValues(node: SceneNode, type: TokenIssueType): Record<string, LayerValue> {
  const out: Record<string, LayerValue> = {};
  const holder = node as unknown as Record<string, unknown> & { boundVariables?: Record<string, VariableAlias | undefined> };
  const gaps: NumberField[] = holder.layoutMode === "GRID" ? ["gridRowGap", "gridColumnGap"] : ["itemSpacing", "counterAxisSpacing"];
  for (const field of type === "HARDCODED_RADIUS" ? RADIUS_FIELDS : [...gaps, ...PADDING_FIELDS]) {
    const value = holder[field];
    if (value === undefined) continue;
    const alias = holder.boundVariables && holder.boundVariables[field];
    out[field] = {
      key: alias ? alias.id : String(value),
      restore: async () => {
        const variable = alias ? await figma.variables.getVariableByIdAsync(alias.id) : null;
        node.setBoundVariable(field, variable);
        if (!variable) holder[field] = value;
      },
    };
  }
  return out;
}

function readEffectValue(node: SceneNode): Record<string, LayerValue> {
  if (!("effects" in node) || !("setEffectStyleIdAsync" in node)) return {};
  const { effects, effectStyleId } = node;
  return {
    effects: {
      key: JSON.stringify([effects, effectStyleId]),
      restore: async () => {
        await node.setEffectStyleIdAsync(effectStyleId);
        if (!effectStyleId) node.effects = effects;
      },
    },
  };
}

function readPaintValue(node: SceneNode, kind: "fills" | "strokes"): Record<string, LayerValue> {
  if (kind === "fills" && node.type === "TEXT" && node.characters.length > 0) {
    const segments = node.getStyledTextSegments(["fills", "fillStyleId"]);
    return {
      fills: {
        key: distinctKeys(segments.map((s) => JSON.stringify([s.fills, s.fillStyleId]))),
        restore: async () => {
          for (const s of segments) {
            await node.setRangeFillStyleIdAsync(s.start, s.end, s.fillStyleId);
            if (!s.fillStyleId) node.setRangeFills(s.start, s.end, s.fills);
          }
        },
      },
    };
  }
  const holder = node as unknown as PaintHolder & { fillStyleId?: unknown; strokeStyleId?: unknown };
  const paints = holder[kind];
  const styleId = kind === "fills" ? holder.fillStyleId : holder.strokeStyleId;
  if (!Array.isArray(paints) || typeof styleId !== "string") return {};
  return {
    [kind]: {
      key: JSON.stringify([paints, styleId]),
      restore: async () => {
        if (kind === "fills" && holder.setFillStyleIdAsync) await holder.setFillStyleIdAsync(styleId);
        if (kind === "strokes" && holder.setStrokeStyleIdAsync) await holder.setStrokeStyleIdAsync(styleId);
        if (!styleId) holder[kind] = paints;
      },
    },
  };
}

// The text itself often differs between instances; only its formatting is compared.
function distinctKeys(keys: readonly string[]): string {
  return Array.from(new Set(keys)).join("|");
}

function readTextValue(node: SceneNode): Record<string, LayerValue> {
  if (node.type !== "TEXT" || node.characters.length === 0) return {};
  const segments = node.getStyledTextSegments([...TEXT_STYLE_FIELDS]);
  return {
    text: {
      key: distinctKeys(segments.map((s) => JSON.stringify(TEXT_STYLE_FIELDS.map((f) => s[f])))),
      fonts: segments.map((s) => s.fontName),
      restore: async () => {
        for (const s of segments) {
          await node.setRangeTextStyleIdAsync(s.start, s.end, s.textStyleId);
          if (s.textStyleId) continue;
          node.setRangeFontName(s.start, s.end, s.fontName);
          node.setRangeFontSize(s.start, s.end, s.fontSize);
          node.setRangeLineHeight(s.start, s.end, s.lineHeight);
          node.setRangeLetterSpacing(s.start, s.end, s.letterSpacing);
          node.setRangeTextCase(s.start, s.end, s.textCase);
          node.setRangeTextDecoration(s.start, s.end, s.textDecoration);
          node.setRangeParagraphSpacing(s.start, s.end, s.paragraphSpacing);
          node.setRangeParagraphIndent(s.start, s.end, s.paragraphIndent);
          node.setRangeListSpacing(s.start, s.end, s.listSpacing);
          const bound = (s.boundVariables || {}) as Partial<Record<VariableBindableTextField, VariableAlias>>;
          for (const field of Object.keys(bound) as VariableBindableTextField[]) {
            const alias = bound[field];
            const variable = alias ? await figma.variables.getVariableByIdAsync(alias.id) : null;
            if (variable) node.setRangeBoundVariable(s.start, s.end, field, variable);
          }
        }
      },
    },
  };
}

function readLayerValues(node: SceneNode, type: string): Record<string, LayerValue> {
  if (type === "HARDCODED_SPACING" || type === "HARDCODED_RADIUS") return readNumberValues(node, type);
  if (type === "UNSTYLED_EFFECT") return readEffectValue(node);
  if (type === "UNSTYLED_TEXT") return readTextValue(node);
  if (type === "ROGUE_FILL") return readPaintValue(node, "fills");
  if (type === "ROGUE_STROKE") return readPaintValue(node, "strokes");
  return {};
}

async function keepingInstanceValues(node: SceneNode, type: string, lists: InstanceLists, apply: () => Promise<FixResult>): Promise<FixResult> {
  if (type === "DETACHED_INSTANCE" || !owningComponent(node)) return apply();
  const before = readLayerValues(node, type);
  const own: { layer: SceneNode; field: string; value: LayerValue }[] = [];
  for (const layer of await layersInInstances(node, lists)) {
    const values = readLayerValues(layer, type);
    for (const field of Object.keys(values)) {
      if (before[field] && values[field].key !== before[field].key) own.push({ layer, field, value: values[field] });
    }
  }
  // Loaded first: with a font missing, the text couldn't be put back afterwards.
  try {
    for (const { value } of own) await Promise.all((value.fonts || []).map((f) => figma.loadFontAsync(f)));
  } catch {
    return { ok: false, error: "An instance uses a font that isn't available here, so its own text style would be lost." };
  }

  const result = await apply();
  let lost = 0;
  for (const { layer, field, value } of own) {
    try {
      const now = readLayerValues(layer, type)[field];
      if (now && now.key !== value.key) await value.restore();
    } catch {
      lost += 1;
    }
  }
  if (lost > 0) figma.notify(`Couldn’t keep ${lost} value${lost === 1 ? "" : "s"} changed on instances. Press Cmd+Z to undo.`, { error: true });
  return result;
}

// How many instances change when a component changes, and how many of those are outside the area
// that was scanned. getInstancesAsync() leaves out instances nested in other instances on pages
// that aren't loaded, so those are added up through the components that contain them.
async function countInstances(componentId: string, totals: Map<string, number>): Promise<{ total: number; outside: number }> {
  const listInstances = async (id: string): Promise<InstanceNode[]> => {
    const node = await figma.getNodeByIdAsync(id);
    return node && node.type === "COMPONENT" ? node.getInstancesAsync() : [];
  };
  const total = async (id: string, instances?: InstanceNode[]): Promise<number> => {
    const known = totals.get(id);
    if (known !== undefined) return known;
    totals.set(id, 0); // components can't contain themselves, but never loop on a broken file
    const all = instances || await listInstances(id);
    let sum = 0;
    for (const instance of all) {
      if (instance.id.startsWith("I")) continue;
      sum += 1;
      const container = owningComponent(instance);
      if (container) sum += await total(container.id);
    }
    // More than that are found on loaded pages when nested instances were swapped for this one.
    const result = Math.max(sum, all.length);
    totals.set(id, result);
    return result;
  };

  const instances = await listInstances(componentId);
  const scanned = new Set(lastAuditSelectionIds);
  const isScanned = (node: BaseNode): boolean => {
    for (let n: BaseNode | null = node; n && n.type !== "PAGE"; n = n.parent) {
      if (scanned.has(n.id)) return true;
    }
    return false;
  };
  const all = await total(componentId, instances);
  return { total: all, outside: Math.max(0, all - instances.filter(isScanned).length) };
}

async function runAudit(selection: readonly SceneNode[], options: AuditOptions) {
  let docLayers = 0;
  const skipDocs = options.ignoreDocLayers !== false;
  const nodes = collectNodes(selection, options.scanChildren, (n) => {
    if (!skipDocs || !isDocumentationLayer(n)) return false;
    docLayers++;
    return true;
  });
  const issues: Issue[] = [];
  // Issues the user marked "not a problem": kept (not counted) so the UI can list and restore them.
  const ignoredIssues: Issue[] = [];
  const totalNodes = nodes.length;
  let processed = 0;
  let lastProgress = 0;
  let canceled = false;
  const YIELD_EVERY = 200;

  const auditedElementIds = new Set<string>();
  const elementsWithIssuesSet = new Set<string>();

  const markAudited = (n: SceneNode) => {
    auditedElementIds.add(n.id);
  };

  let scannedElements = 0;

  let rogueFills = 0;
  let rogueStrokes = 0;
  let unstyledText = 0;
  let detached = 0;
  let ignored = 0;
  let gradients = 0;
  const tokenCounts: Record<TokenIssueType, number> = { HARDCODED_SPACING: 0, HARDCODED_RADIUS: 0, UNSTYLED_EFFECT: 0 };
  const tokenChecks = TOKEN_ISSUE_TYPES.filter((type) => isTokenCheckOn(options, type));
  // Top-level detached issues by node id (ignored ones too), so a detached frame nested inside
  // one of them is attached to it instead of becoming its own row.
  const detachedById = new Map<string, Issue>();

  // Returns the issue (ignored or not) so callers can keep a handle on it.
  const addIssue = (node: SceneNode, type: IssueType, extra: Partial<Issue> = {}): Issue => {
    const issue: Issue = { id: node.id, name: node.name, type, path: getNodePath(node), nodeType: node.type, value: describeIssueValue(node, type), ...extra };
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
  const outermostDetachedAncestor = (node: SceneNode): Issue | null => {
    let found: Issue | null = null;
    for (let p: BaseNode | null = node.parent; p && p.type !== "PAGE"; p = p.parent) {
      const hit = detachedById.get(p.id);
      if (hit) found = hit;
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
          } else {
            const info = (node as unknown as DetachedInfoHolder).detachedInfo ?? null;
            const source = info ? await getDetachedSource(info) : null;
            const before = issues.length;
            const issue = addIssue(node, "DETACHED_INSTANCE", source ? {
              detachedComponentName: source.label || undefined,
              detachedSourceKey: source.key,
              detachedSourceMissing: !source.available,
            } : {});
            detachedById.set(node.id, issue);
            if (issues.length > before) detached++;
          }
        }
      }

      if (options.checkTextStyles && node.type === "TEXT") {
        markAudited(node);
        if (hasUnstyledText(node)) {
          const mixedText = isMixedTextProps(node as TextNode);
          const boundTextProps = getBoundTextProps(node as TextNode);
          const before = issues.length;
          addIssue(node, "UNSTYLED_TEXT", boundTextProps.length ? { mixedText, boundTextProps } : { mixedText });
          if (issues.length > before) unstyledText++;
        }
      }

      if (options.checkRogueFills && ("fills" in node)) {
        markAudited(node);
        if (hasRogueFill(node)) {
          const before = issues.length;
          addIssue(node, "ROGUE_FILL");
          if (issues.length > before) rogueFills++;
        } else if (isUntokenizedGradient(node, "fills")) {
          gradients++;
        }
      }

      if (options.checkRogueStrokes && ("strokes" in node)) {
        markAudited(node);
        if (hasRogueStroke(node)) {
          const before = issues.length;
          addIssue(node, "ROGUE_STROKE");
          if (issues.length > before) rogueStrokes++;
        } else if (isUntokenizedGradient(node, "strokes")) {
          gradients++;
        }
      }

      for (const type of tokenChecks) {
        if (!usesTokenProperty(node, type)) continue;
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
    } catch {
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
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  scannedElements = auditedElementIds.size;
  const elementsWithIssues = elementsWithIssuesSet.size;

  // Frames detached from an unreachable component get the name their frames share
  // ("Card · 38 frames") instead of a generic "Library component".
  const missingByKey = new Map<string, Issue[]>();
  for (const issue of detachedById.values()) {
    if (!issue.detachedSourceMissing || !issue.detachedSourceKey) continue;
    const group = missingByKey.get(issue.detachedSourceKey) || [];
    group.push(issue);
    missingByKey.set(issue.detachedSourceKey, group);
  }
  for (const group of missingByKey.values()) {
    const label = commonFrameName(group.map((i) => i.name));
    for (const issue of group) issue.detachedComponentName = label;
  }
  await addIssueSources(issues, new Map(nodes.map((n): [string, SceneNode] => [n.id, n])));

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
}

// Nodes the last scan covered, so a re-audit keeps its scope even if the user has since
// clicked a row (which selects that single layer). Falls back to the current selection.
async function resolveAuditTargets(): Promise<SceneNode[]> {
  const page = lastAuditPageId ? await figma.getNodeByIdAsync(lastAuditPageId) : null;
  if (page && page.type === "PAGE") {
    await page.loadAsync();
    if (page.children.length) lastAuditSelectionIds = page.children.map((node) => node.id);
    return Array.from(page.children);
  }
  const restored: SceneNode[] = [];
  for (const id of lastAuditSelectionIds) {
    const node = await figma.getNodeByIdAsync(id);
    if (!node || !("id" in node)) continue;
    if (node.type === "PAGE" || node.type === "DOCUMENT") continue;
    if (!("x" in node)) continue;
    restored.push(node as SceneNode);
  }
  if (restored.length > 0) return restored;
  return Array.from(figma.currentPage.selection);
}

// After a fix: scans the area the user originally scanned, not whatever "locate" last selected.
// refresh: the same results minus what was fixed, so the UI keeps its filter and scroll position.
async function repeatLastAudit(refresh = false): Promise<void> {
  if (!lastAuditOptions) return;
  // A cancellation belongs to the scan the user canceled, not to this one.
  scanCancelRequested = false;
  const targets = await resolveAuditTargets();
  if (targets.length > 0) {
    const { issues, ignoredIssues, summary, canceled } = await runAudit(targets, lastAuditOptions);
    figma.ui.postMessage({ type: "audit-result", issues, ignoredIssues, summary, canceled, refresh });
  } else if (lastAuditSelectionIds.length > 0) {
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
}

// ---- What's selected on the canvas, for the start screen ----

const SELECTION_NAMES = 3;
const SELECTION_NOUNS: { [type: string]: string } = {
  FRAME: "frame", SECTION: "section", INSTANCE: "instance", COMPONENT: "component", COMPONENT_SET: "component",
};

// Only the top level is read: counting what's inside would stall Figma on every click.
function postSelection(): void {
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
let selectionTimer: ReturnType<typeof setTimeout> | null = null;
function selectionChanged(): void {
  if (selectionTimer) return;
  selectionTimer = setTimeout(() => {
    selectionTimer = null;
    postSelection();
  }, 60);
}
figma.on("selectionchange", selectionChanged);
figma.on("currentpagechange", selectionChanged);

let resizeSaveTimer: ReturnType<typeof setTimeout> | null = null;
let optionsSaveTimer: ReturnType<typeof setTimeout> | null = null;

figma.ui.onmessage = async (msg) => {
  try {
    await handleMessage(msg);
  } catch (e) {
    figma.notify("Something went wrong: " + (stringifyMessage(e) || "unknown error"));
  }
};

// Messages from ui.html: fields are untyped on the wire, so each handler narrows what it reads.
type UiMessage = { type?: string; [field: string]: unknown };

async function handleMessage(msg: UiMessage): Promise<void> {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "resize") {
    const w = Math.max(MIN_W, Math.round(Number(msg.width) || DEFAULT_W));
    const h = Math.max(MIN_H, Math.round(Number(msg.height) || DEFAULT_H));

    figma.ui.resize(w, h);
    // Dragging the window edge sends a resize per pointer move: persist only the final size.
    if (resizeSaveTimer) clearTimeout(resizeSaveTimer);
    resizeSaveTimer = setTimeout(() => {
      resizeSaveTimer = null;
      figma.clientStorage.setAsync(UI_SIZE_KEY, { width: w, height: h }).catch(() => {
        /* ignore storage failures */
      });
    }, 300);
    return;
  }

  if (msg.type === "options:save") {
    const options = msg.options as Partial<AuditOptions> | null | undefined;
    if (options && typeof options === "object") {
      if (optionsSaveTimer) clearTimeout(optionsSaveTimer);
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
    const saved = await figma.clientStorage.getAsync(SCANNER_OPTIONS_STORAGE_KEY);
    figma.ui.postMessage({ type: "saved-options", options: saved && typeof saved === "object" ? saved : null });
    return;
  }

  if (msg.type === "autofix") {
    const skipped = msg.skipped || {};
    if (autofixRunning) return;
    autofixCancelRequested = false;

    const items = Array.isArray(msg.items) ? msg.items as AutofixAllItem[] : [];
    if (!items.length) {
      figma.ui.postMessage({ type: "autofix:done", total: 0, resolved: 0, failed: 0, skipped, resolvedItems: [] });
      return;
    }
    autofixRunning = true;

    const ordered = items.slice().sort((a, b) => {
      const rank = (i: AutofixAllItem) => (i.issueType === "DETACHED_INSTANCE" || i.kind === "detached") ? 2 : 1;
      return rank(a) - rank(b);
    });

    const total = ordered.length;
    let resolved = 0;
    let failed = 0;
    let processed = 0;
    let canceled = false;
    const resolvedItems: Array<{ id: string; issueType: IssueType }> = [];
    const lists: InstanceLists = new Map();

    // Each message carries what was fixed since the last one, so the UI can mark those rows.
    let reported = 0;
    const reportProgress = () => {
      const resolvedNow = resolvedItems.slice(reported);
      reported = resolvedItems.length;
      figma.ui.postMessage({ type: "autofix:progress", phase: "batch", processed, total, resolved, failed, resolvedNow });
    };

    figma.ui.postMessage({ type: "autofix:progress", phase: "start", total });
    await new Promise((r) => setTimeout(r, 0));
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
            const result = await applyAutofixItem(item, lists);
            if (result.ok) {
              resolved += 1;
              resolvedItems.push({ id: item.id, issueType: item.issueType });
            } else {
              failed += 1;
            }
          } catch {
            failed += 1;
          }
          processed += 1;
          if (processed % 10 === 0) {
            reportProgress();
            await new Promise((r) => setTimeout(r, 0));
          }
        }
        reportProgress();
        await new Promise((r) => setTimeout(r, 20));
      }
    } catch {
      failed += Math.max(0, total - processed);
    } finally {
      figma.ui.postMessage({ type: "autofix:done", total, resolved, failed, skipped, resolvedItems, canceled });
      if (canceled) {
        figma.notify("Auto-fix canceled. Press Cmd+Z to undo any changes.");
      }
      autofixCancelRequested = false;
      autofixRunning = false;
      try {
        await repeatLastAudit();
      } catch (e) {
        // The UI waits for this scan.
        figma.ui.postMessage({ type: "audit-error", message: stringifyMessage(e) || "Scan failed." });
      }
    }
    return;
  }

  // How far a fix at source reaches, for the confirmation.
  if (msg.type === "source:usage") {
    const ids = Array.isArray(msg.ids) ? msg.ids.map(String) : [];
    const totals = new Map<string, number>();
    let total = 0;
    let outside = 0;
    let ok = true;
    for (const id of ids) {
      try {
        const usage = await countInstances(id, totals);
        total += usage.total;
        outside += usage.outside;
      } catch {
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
    const items = Array.isArray(msg.items) ? msg.items as AutofixAllItem[] : [];
    if (autofixRunning) {
      figma.ui.postMessage({ type: "source:result", key, ok: false, fixed: 0 });
      return;
    }
    autofixRunning = true;
    let fixed = 0;
    let error = "";
    const lists: InstanceLists = new Map();
    try {
      for (let i = 0; i < items.length; i++) {
        try {
          const result = await applyAutofixItem(items[i], lists);
          if (result.ok) fixed += 1;
          else error = result.error || error;
        } catch (e) {
          error = stringifyMessage(e) || error;
        }
        if ((i + 1) % 20 === 0) await new Promise((r) => setTimeout(r, 0));
      }
    } finally {
      autofixRunning = false;
    }
    const failed = items.length - fixed;
    if (failed > 0) figma.notify(`Couldn’t fix ${failed} of ${items.length} layer${items.length === 1 ? "" : "s"}. ${error}`.trim(), { error: true });
    figma.ui.postMessage({ type: "source:result", key, ok: fixed > 0 && failed === 0, fixed });
    if (fixed > 0) {
      try {
        await repeatLastAudit(true);
      } catch (e) {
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
    const reply = (extra: Record<string, unknown>) =>
      figma.ui.postMessage({ type: "autofix:candidates", key, ...extra });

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

      const node = await figma.getNodeByIdAsync(id);
      if (!node || !("id" in node)) {
        reply({ candidates: [], recommendedId: null });
        return;
      }

      const tokenType = TOKEN_KIND_TYPES[String(msg.kind || "")];
      if (tokenType) {
        reply(await findTokenLineCandidates(node as SceneNode, tokenType));
        return;
      }

      if (kind === "text") {
        if (node.type !== "TEXT") {
          reply({ candidates: [], recommendedId: null });
          return;
        }
        const { candidates, recommendedId, suggestedId, mixed } = await findTextCandidates(node as TextNode);
        reply({ candidates, recommendedId, suggestedId, mixed });
        return;
      }

      const color = getSolidPaintColor(node as SceneNode, kind as "fills" | "strokes");
      if (!color) {
        reply({ candidates: [], recommendedId: null });
        return;
      }

      const { candidates, recommendedId, debug } = await findColorCandidates(color, node as SceneNode, kind as "fills" | "strokes");
      reply({ candidates, recommendedId, debug });
    } catch {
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
    const reply = (ok: boolean, error?: string) =>
      figma.ui.postMessage({ type: "autofix:result", id, issueType, kind, ok, error });

    if (id && isTokenIssueType(issueType)) {
      try {
        const node = await figma.getNodeByIdAsync(id);
        if (!node || !("id" in node)) {
          reply(false, "Node not found.");
          return;
        }
        const bindings = Array.isArray(msg.bindings) ? msg.bindings as TokenBinding[] : [];
        const result = await keepingInstanceValues(node as SceneNode, issueType, new Map(), () => applyTokenBindings(node as SceneNode, issueType, bindings));
        reply(result.ok, result.error);
        // Off-scale values stay behind, so the row may have lines left.
        postTokenIssueState(node as SceneNode, issueType);
      } catch (e) {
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
      const result = await applyAutofixItem({
        id,
        issueType: issueType as IssueType,
        kind: kind as AutofixAllItem["kind"],
        candidateId,
      });
      reply(result.ok, result.error);
    } catch (e) {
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
      const opts = msg.options as AuditOptions | undefined;
      const needsNumbers = !opts || isTokenCheckOn(opts, "HARDCODED_SPACING") || isTokenCheckOn(opts, "HARDCODED_RADIUS");
      loadLibraryVariables(varsApi, colorVariables, true)
        .then(() => needsNumbers ? loadLibraryVariables(varsApi, numberVariables, true) : [])
        .catch(() => {
          /* library variables are optional */
        });
    }
    // page: everything on it. last: the area of the last scan. Otherwise, what's selected.
    const selection = msg.scope === "page" ? figma.currentPage.children
      : msg.scope === "last" ? await resolveAuditTargets()
      : figma.currentPage.selection;

    if (selection.length === 0) {
      figma.ui.postMessage({ type: "no-selection" });
      figma.notify("Nothing selected. Choose a frame, layer, or element, then scan again.");
      return;
    }

    const options: AuditOptions = (msg.options as AuditOptions | undefined) ?? {
      scanChildren: true,
      checkRogueFills: true,
      checkRogueStrokes: true,
      checkDetached: true,
      checkTextStyles: true,
      ignoreDocLayers: true,
    };
    lastAuditOptions = options;
    lastAuditSelectionIds = selection.map((node) => node.id);
    if (msg.scope !== "last") lastAuditPageId = msg.scope === "page" ? figma.currentPage.id : "";
    // Reset here, not inside runAudit itself — runAudit is also called from the autofix
    // finally block to re-run the last audit, and that re-audit must never inherit a
    // cancellation meant for this user-initiated scan.
    scanCancelRequested = false;
    // A library enabled since the last scan should make its detached frames relinkable again.
    detachedSourceCache.clear();

    try {
      const { issues, ignoredIssues, summary, canceled } = await runAudit(selection, options);
      figma.ui.postMessage({ type: "audit-result", issues, ignoredIssues, summary, canceled });
      if (canceled) {
        figma.notify("Scan canceled.");
      } else {
        figma.notify(`Audit complete: ${summary.total} issue${summary.total === 1 ? "" : "s"} found.`);
      }
    } catch (e) {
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

      const found = await figma.getNodeByIdAsync(id);
      if (!found) {
        figma.notify("Couldn’t find that layer (it may have been deleted or is in another file).");
        figma.ui.postMessage({ type: "locate-status", status: "error", id, message: "Node not found" });
        return;
      }

      // Switch to the page containing the node
      let p: BaseNode | null = found;
      while (p && p.type !== "PAGE" && p.type !== "DOCUMENT") {
        p = p.parent;
      }
      if (p && p.type === "PAGE") {
        await figma.setCurrentPageAsync(p as PageNode);
      }

      if (!("x" in found)) {
        figma.notify("That item isn’t a canvas layer I can zoom to.");
        figma.ui.postMessage({ type: "locate-status", status: "error", id, message: "Not a canvas node" });
        return;
      }

      const node = found as SceneNode;
      figma.currentPage.selection = [node];
      figma.viewport.scrollAndZoomIntoView([node]);

      figma.ui.postMessage({
        type: "locate-status",
        status: "done",
        id,
        name: node.name,
        page: figma.currentPage.name,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      figma.notify("Locate failed: " + message);
      figma.ui.postMessage({ type: "locate-status", status: "error", id, message });
    }

    return;
  }

  if (msg.type === "select-nodes") {
    const ids = Array.isArray(msg.ids) ? msg.ids.map((v: unknown) => String(v)).filter(Boolean) : [];
    if (!ids.length) {
      figma.ui.postMessage({ type: "select-nodes:status", status: "error", count: 0, message: "No node ids received" });
      return;
    }

    try {
      // A single scan is always scoped to one selection, so every node should share a page.
      // Resolve nodes and their page in one pass; the first node found decides the target page,
      // and anything on a different page (shouldn't normally happen) is skipped.
      const found: SceneNode[] = [];
      let targetPageId: string | null = null;
      for (const id of ids) {
        const node = await figma.getNodeByIdAsync(id);
        if (!node || !("x" in node)) continue;
        let p: BaseNode | null = node;
        while (p && p.type !== "PAGE" && p.type !== "DOCUMENT") p = p.parent;
        const pageId = p && p.type === "PAGE" ? p.id : null;
        if (targetPageId === null) targetPageId = pageId;
        else if (pageId !== targetPageId) continue;
        found.push(node as SceneNode);
      }
      if (!found.length) {
        figma.notify("Couldn’t find any of those layers (they may have been deleted).");
        figma.ui.postMessage({ type: "select-nodes:status", status: "error", count: 0, message: "No nodes found" });
        return;
      }

      if (targetPageId) {
        const targetPage = await figma.getNodeByIdAsync(targetPageId);
        if (targetPage && targetPage.type === "PAGE") {
          await figma.setCurrentPageAsync(targetPage as PageNode);
        }
      }

      figma.currentPage.selection = found;
      figma.viewport.scrollAndZoomIntoView(found);

      figma.ui.postMessage({ type: "select-nodes:status", status: "done", count: found.length });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      figma.notify("Select failed: " + message);
      figma.ui.postMessage({ type: "select-nodes:status", status: "error", count: 0, message });
    }

    return;
  }

  if (msg.type === "issues:validate") {
    const items = Array.isArray(msg.items) ? msg.items : [];
    const resolvedIds: string[] = [];
    // One node can carry several issues; "resolved" is about this one.
    const resolvedItems: Array<{ id: string; issueType: string }> = [];
    for (const item of items) {
      const id = String(item?.id || "");
      const issueType = String(item?.issueType || "");
      if (!id || !issueType) continue;
      const resolve = () => {
        resolvedIds.push(id);
        resolvedItems.push({ id, issueType });
      };
      try {
        const node = await figma.getNodeByIdAsync(id);
        if (!node || !("id" in node)) {
          resolve();
          continue;
        }
        const scene = node as SceneNode;
        if (isTokenIssueType(issueType)) {
          if (!getTokenIssueState(scene, issueType).issue) resolve();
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
      } catch {
        resolve();
      }
    }
    figma.ui.postMessage({ type: "issues:resolved", resolvedIds, resolvedItems });
    return;
  }

  if (msg.type === "issue:ignore") {
    const id = String(msg.id || "");
    const issueType = String(msg.issueType || "");
    if (!id || !isIssueType(issueType)) return;
    try {
      const node = await figma.getNodeByIdAsync(id);
      if (node && "setPluginData" in node) {
        (node as SceneNode).setPluginData(ignoreDataKey(issueType), "1");
        if (isTokenIssueType(issueType)) {
          postTokenIssueState(node as SceneNode, issueType);
          return;
        }
      }
    } catch {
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
    if (!isTokenIssueType(issueType)) return;
    const node = await figma.getNodeByIdAsync(String(msg.id || ""));
    if (!node || !("setPluginData" in node)) return;
    keepTokenLine(node as SceneNode, issueType, String(msg.line || ""));
    postTokenIssueState(node as SceneNode, issueType);
    return;
  }

  if (msg.type === "issue:unignore") {
    const id = String(msg.id || "");
    const issueType = String(msg.issueType || "");
    if (!id || !isIssueType(issueType)) return;
    let ok = false;
    try {
      const node = await figma.getNodeByIdAsync(id);
      if (node && "setPluginData" in node) {
        (node as SceneNode).setPluginData(ignoreDataKey(issueType), "");
        if (isTokenIssueType(issueType)) {
          (node as SceneNode).setPluginData(keepDataKey(issueType), "");
          postTokenIssueState(node as SceneNode, issueType);
          return;
        }
        ok = true;
      }
    } catch {
      ok = false;
    }
    figma.ui.postMessage({ type: "issue:unignored", id, issueType, ok });
    return;
  }

  if (msg.type === "issue:unignoreAll") {
    try {
      const targets = await resolveAuditTargets();
      const nodes = collectNodes(targets, true);
      for (const node of nodes) {
        for (const type of ISSUE_TYPES) {
          try {
            node.setPluginData(ignoreDataKey(type), "");
            if (isTokenIssueType(type)) node.setPluginData(keepDataKey(type), "");
          } catch {
            /* ignore */
          }
        }
      }
      if (lastAuditOptions && targets.length > 0) {
        const { issues, ignoredIssues, summary, canceled } = await runAudit(targets, lastAuditOptions);
        figma.ui.postMessage({ type: "audit-result", issues, ignoredIssues, summary, canceled });
      }
    } catch (e) {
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
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      figma.notify("Couldn’t open link: " + message);
    }

    return;
  }

  if (msg.type === "close") {
    figma.closePlugin();
  }
}
