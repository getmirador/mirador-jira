import type { PluginWorkspaceTransferContext, PluginWorkspaceTransferPlan } from "../mirador/api.ts";
import { BUILT_IN_VIEWS } from "./jql.ts";
import { DEFAULT_PREFS, type Connection, type Prefs, type SavedView, type Sort, type Source, type ViewId } from "./model.ts";
import { PROMPTS, promptLevelOf, type PromptKind } from "./prompts.ts";

export type PortableJiraPrefs = Omit<Prefs, "detailWidth">;

export interface JiraExportData {
  version: 1;
  connection?: Connection;
  savedViews?: SavedView[];
  prefs?: PortableJiraPrefs;
  prompts?: Partial<Record<PromptKind, string>>;
  sharedPrompts?: Partial<Record<PromptKind, string>>;
}

const VALID_SORTS = new Set<Sort>(["updated", "priority", "created"]);
const BUILTIN_VIEW_IDS = new Set<string>(BUILT_IN_VIEWS.map((view) => view.id));
const BUILTIN_VIEW_NAMES = new Set<string>(BUILT_IN_VIEWS.map((view) => view.name.toLowerCase()));
const PROJECT_KEY = /^[A-Z][A-Z0-9_]*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isViewId(value: unknown): value is ViewId {
  return typeof value === "string" && (BUILTIN_VIEW_IDS.has(value) || value.startsWith("source:") || value.startsWith("saved:"));
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

function isSource(value: unknown): value is Source {
  return (
    isPlainObject(value) &&
    typeof value.name === "string" &&
    value.name.trim() !== "" &&
    typeof value.project === "string" &&
    value.project.trim() !== "" &&
    typeof value.projectName === "string" &&
    typeof value.filter === "string"
  );
}

function connectionFrom(value: unknown): Connection | null {
  if (!isPlainObject(value)) return null;
  if (
    typeof value.site !== "string" ||
    !value.site.trim() ||
    typeof value.project !== "string" ||
    !value.project.trim() ||
    typeof value.projectName !== "string"
  ) {
    return null;
  }
  const sources = Array.isArray(value.sources)
    ? value.sources
        .filter(isSource)
        .map((s) => ({ name: s.name.trim(), project: s.project.trim(), projectName: s.projectName, filter: s.filter }))
    : [];
  return { site: value.site.trim(), project: value.project.trim(), projectName: value.projectName, sources };
}

function savedViewsOf(value: unknown): SavedView[] {
  return Array.isArray(value)
    ? value.filter((view): view is SavedView => isPlainObject(view) && typeof view.name === "string" && typeof view.jql === "string")
    : [];
}

function portablePrefsOf(value: unknown): PortableJiraPrefs {
  const stored = isPlainObject(value) ? (value as Partial<Prefs>) : {};
  const sorts: Partial<Record<ViewId, Sort>> = {};
  if (isPlainObject(stored.sorts)) {
    for (const [k, v] of Object.entries(stored.sorts)) {
      if (isViewId(k) && typeof v === "string" && VALID_SORTS.has(v as Sort)) {
        sorts[k] = v as Sort;
      }
    }
  }
  return {
    view: isViewId(stored.view) ? stored.view : DEFAULT_PREFS.view,
    search: typeof stored.search === "string" ? stored.search : DEFAULT_PREFS.search,
    sprint: typeof stored.sprint === "number" && Number.isInteger(stored.sprint) ? stored.sprint : null,
    layout: stored.layout === "list" ? "list" : "board",
    sorts,
  };
}

const DEFAULT_PORTABLE_PREFS: PortableJiraPrefs = {
  view: DEFAULT_PREFS.view,
  search: DEFAULT_PREFS.search,
  sprint: DEFAULT_PREFS.sprint,
  layout: DEFAULT_PREFS.layout,
  sorts: {},
};

function hasNonDefaultPrefs(prefs: PortableJiraPrefs): boolean {
  return JSON.stringify(prefs) !== JSON.stringify(DEFAULT_PORTABLE_PREFS);
}

function parsePromptMap(raw: unknown, field: string): Partial<Record<PromptKind, string>> {
  if (!isPlainObject(raw)) throw new Error(`Jira import: ${field} must be an object.`);
  const out: Partial<Record<PromptKind, string>> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!Object.hasOwn(PROMPTS, k)) throw new Error(`Jira import: ${field} has unknown prompt "${k}".`);
    if (typeof v !== "string") throw new Error(`Jira import: ${field}.${k} must be a string.`);
    out[k as PromptKind] = v;
  }
  return out;
}

export function parseJiraExportData(raw: Record<string, unknown>): JiraExportData {
  if (!isPlainObject(raw)) throw new Error("Jira import: data must be an object.");
  if (raw.version !== 1) throw new Error(`Jira import: unsupported data version "${String(raw.version)}".`);

  let connection: Connection | undefined;
  if (raw.connection !== undefined) {
    if (!isPlainObject(raw.connection)) throw new Error("Jira import: connection must be an object.");
    if (raw.connection.sources !== undefined) {
      if (!Array.isArray(raw.connection.sources)) throw new Error("Jira import: connection.sources must be an array.");
      raw.connection.sources.forEach((src, idx) => {
        if (!isSource(src)) {
          throw new Error(`Jira import: connection.sources[${idx}] must have non-empty name, project, projectName, and string filter.`);
        }
        const key = src.project.trim().toUpperCase();
        if (!PROJECT_KEY.test(key)) {
          throw new Error(`Jira import: connection.sources[${idx}].project "${src.project}" is not a valid Jira project key.`);
        }
      });
    }
    const parsed = connectionFrom(raw.connection);
    if (!parsed) throw new Error("Jira import: connection must have non-empty site, project, and projectName.");
    if (!isHttpUrl(parsed.site)) {
      throw new Error(`Jira import: connection.site "${parsed.site}" must be an http(s) URL.`);
    }
    const project = parsed.project.toUpperCase();
    if (!PROJECT_KEY.test(project)) {
      throw new Error(`Jira import: connection.project "${parsed.project}" is not a valid Jira project key.`);
    }
    connection = {
      ...parsed,
      project,
      sources: parsed.sources.map((src) => ({ ...src, project: src.project.toUpperCase() })),
    };
  }

  const sourceNames = new Set((connection?.sources ?? []).map((src) => src.name.toLowerCase()));
  let savedViews: SavedView[] | undefined;
  if (raw.savedViews !== undefined) {
    if (!Array.isArray(raw.savedViews)) throw new Error("Jira import: savedViews must be an array.");
    savedViews = raw.savedViews.map((item, idx) => {
      if (!isPlainObject(item) || typeof item.name !== "string" || !item.name.trim() || typeof item.jql !== "string") {
        throw new Error(`Jira import: savedViews[${idx}] must have non-empty name and string jql.`);
      }
      const name = item.name.trim();
      if (BUILTIN_VIEW_NAMES.has(name.toLowerCase())) {
        throw new Error(`Jira import: savedViews[${idx}] uses built-in view name "${name}".`);
      }
      if (sourceNames.has(name.toLowerCase())) {
        throw new Error(`Jira import: savedViews[${idx}] uses source view name "${name}".`);
      }
      return { name, jql: item.jql.trim() };
    });
  }

  let prefs: PortableJiraPrefs | undefined;
  if (raw.prefs !== undefined) {
    if (!isPlainObject(raw.prefs)) throw new Error("Jira import: prefs must be an object.");
    if (raw.prefs.view !== undefined && !isViewId(raw.prefs.view)) {
      throw new Error(`Jira import: prefs.view "${String(raw.prefs.view)}" is not a valid view id.`);
    }
    if (raw.prefs.layout !== undefined && raw.prefs.layout !== "board" && raw.prefs.layout !== "list") {
      throw new Error(`Jira import: prefs.layout must be "board" or "list".`);
    }
    if (raw.prefs.sprint !== undefined && raw.prefs.sprint !== null && !(typeof raw.prefs.sprint === "number" && Number.isInteger(raw.prefs.sprint))) {
      throw new Error("Jira import: prefs.sprint must be an integer or null.");
    }
    prefs = portablePrefsOf(raw.prefs);
  }

  const prompts = raw.prompts !== undefined ? parsePromptMap(raw.prompts, "prompts") : undefined;
  const sharedPrompts = raw.sharedPrompts !== undefined ? parsePromptMap(raw.sharedPrompts, "sharedPrompts") : undefined;

  return {
    version: 1,
    ...(connection ? { connection } : {}),
    ...(savedViews && savedViews.length > 0 ? { savedViews } : {}),
    ...(prefs ? { prefs } : {}),
    ...(prompts && Object.keys(prompts).length > 0 ? { prompts } : {}),
    ...(sharedPrompts && Object.keys(sharedPrompts).length > 0 ? { sharedPrompts } : {}),
  };
}

export function exportJiraWorkspace(
  context: Pick<PluginWorkspaceTransferContext, "storage" | "sharedStorage">,
): Record<string, unknown> | null {
  const connection = connectionFrom(context.storage.get("connection")) ?? undefined;
  const savedViews = savedViewsOf(context.storage.get("savedViews"));
  const rawPrefs = context.storage.get("prefs");
  const prefs = rawPrefs !== undefined ? portablePrefsOf(rawPrefs) : undefined;
  const exportPrefs = prefs && hasNonDefaultPrefs(prefs) ? prefs : undefined;
  const prompts = promptLevelOf(context.storage.get("prompts"));
  const hasPrompts = Object.keys(prompts).length > 0;

  // Skip workspaces without any Jira data so global prompts aren't duplicated into every unrelated workspace.
  if (!connection && savedViews.length === 0 && !exportPrefs && !hasPrompts) return null;

  const sharedPrompts = promptLevelOf(context.sharedStorage.get("prompts"));
  const hasSharedPrompts = Object.keys(sharedPrompts).length > 0;

  const payload: JiraExportData = {
    version: 1,
    ...(connection ? { connection } : {}),
    ...(savedViews.length > 0 ? { savedViews } : {}),
    ...(exportPrefs ? { prefs: exportPrefs } : {}),
    ...(hasPrompts ? { prompts } : {}),
    ...(hasSharedPrompts ? { sharedPrompts } : {}),
  };
  return payload as unknown as Record<string, unknown>;
}

function comparePrompts(
  local: Partial<Record<PromptKind, string>>,
  incoming: Partial<Record<PromptKind, string>> | undefined,
): { hasNew: boolean; differs: boolean } {
  let hasNew = false;
  let differs = false;
  for (const [k, v] of Object.entries(incoming ?? {})) {
    const current = local[k as PromptKind];
    if (current === undefined) hasNew = true;
    else if (current !== v) differs = true;
  }
  return { hasNew, differs };
}

export function planJiraWorkspaceImport(
  rawData: Record<string, unknown>,
  context: Pick<PluginWorkspaceTransferContext, "storage" | "sharedStorage">,
): PluginWorkspaceTransferPlan {
  const data = parseJiraExportData(rawData);
  const differs = new Set<string>();
  const cautions: string[] = [];
  let hasNew = false;

  if (data.connection) {
    const localConn = connectionFrom(context.storage.get("connection"));
    if (!localConn) hasNew = true;
    else if (JSON.stringify(localConn) !== JSON.stringify(data.connection)) differs.add("project");
  }

  if (data.savedViews) {
    const localViews = savedViewsOf(context.storage.get("savedViews"));
    for (const view of data.savedViews) {
      const match = localViews.find((each) => each.name.toLowerCase() === view.name.toLowerCase());
      if (!match) hasNew = true;
      else if (match.jql.trim() !== view.jql) differs.add("saved views");
    }
  }

  if (data.prefs) {
    const rawLocal = context.storage.get("prefs");
    const localPrefs = portablePrefsOf(rawLocal);
    if (JSON.stringify(localPrefs) !== JSON.stringify(data.prefs)) {
      if (rawLocal === undefined) hasNew = true;
      else differs.add("preferences");
    }
  }

  if (data.prompts) {
    const res = comparePrompts(promptLevelOf(context.storage.get("prompts")), data.prompts);
    if (res.hasNew) hasNew = true;
    if (res.differs) differs.add("prompts");
  }

  if (data.sharedPrompts) {
    const res = comparePrompts(promptLevelOf(context.sharedStorage.get("prompts")), data.sharedPrompts);
    if (res.hasNew) hasNew = true;
    if (res.differs) differs.add("prompts for every workspace");
    if (res.hasNew || res.differs) cautions.push("Updates Jira prompts for every workspace");
  }

  if (differs.size > 0) {
    return { state: "different", differs: [...differs], needs: [], ...(cautions.length > 0 && { cautions }) };
  }
  return { state: hasNew ? "new" : "same", needs: [], ...(cautions.length > 0 && { cautions }) };
}

export function applyJiraWorkspaceImport(
  rawData: Record<string, unknown>,
  context: PluginWorkspaceTransferContext,
  resetWorkspace?: (workspaceId: string) => void,
): void {
  const data = parseJiraExportData(rawData);

  if (data.connection) {
    context.storage.set("connection", data.connection);
  }
  if (data.savedViews) {
    const merged = [...savedViewsOf(context.storage.get("savedViews"))];
    for (const view of data.savedViews) {
      const idx = merged.findIndex((each) => each.name.toLowerCase() === view.name.toLowerCase());
      if (idx !== -1) merged[idx] = view;
      else merged.push(view);
    }
    context.storage.set("savedViews", merged);
  }
  if (data.prefs) {
    const rawLocal = context.storage.get("prefs");
    const detailWidth =
      isPlainObject(rawLocal) && typeof rawLocal.detailWidth === "number" ? rawLocal.detailWidth : null;
    context.storage.set("prefs", { ...data.prefs, detailWidth } satisfies Prefs);
  }
  if (data.prompts) {
    const local = promptLevelOf(context.storage.get("prompts"));
    context.storage.set("prompts", { ...local, ...data.prompts });
  }
  if (data.sharedPrompts) {
    const local = promptLevelOf(context.sharedStorage.get("prompts"));
    context.sharedStorage.set("prompts", { ...local, ...data.sharedPrompts });
  }

  resetWorkspace?.(context.workspace.id);
  context.changed();
}
