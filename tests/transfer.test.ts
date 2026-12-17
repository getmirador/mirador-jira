import { describe, expect, test } from "bun:test";
import host from "../host.ts";
import type { CanvasPluginStorage, PluginWorkspaceTransferContext } from "../mirador/api.ts";

function memoryStorage(initial: Record<string, unknown> = {}): CanvasPluginStorage {
  const data = new Map<string, unknown>(Object.entries(initial));
  return {
    get: (key) => data.get(key),
    set: (key, value) => {
      if (value === undefined) data.delete(key);
      else data.set(key, structuredClone(value));
    },
  };
}

function readOnlyStorage(inner: CanvasPluginStorage): CanvasPluginStorage {
  return {
    get: (key) => inner.get(key),
    set: () => {
      throw new Error("read-only storage");
    },
  };
}

function ctx(
  storage: CanvasPluginStorage,
  sharedStorage: CanvasPluginStorage,
  onChanged?: () => void,
): PluginWorkspaceTransferContext {
  return {
    workspace: { id: "ws-1", name: "cloudbreak", folder: "/tmp/cb" },
    storage,
    sharedStorage,
    profiles: () => [],
    changed: () => onChanged?.(),
  };
}

describe("Jira workspaceTransfer (Plugin API 39)", () => {
  test("returns null when workspace has no stored Jira configuration", async () => {
    const exported = await host.workspaceTransfer!.exportWorkspace(
      ctx(readOnlyStorage(memoryStorage()), readOnlyStorage(memoryStorage())),
      { includeSecrets: false },
    );
    expect(exported).toBeNull();
  });

  test("exports project link, sources, saved views, portable prefs (excluding detailWidth), and prompts, and imports cleanly", async () => {
    const srcStorage = memoryStorage({
      connection: {
        site: "https://cloudera.atlassian.net",
        project: "CB",
        projectName: "Cloudbreak",
        sources: [{ name: "Escalations", project: "SUP", projectName: "Support", filter: 'component = "CB"' }],
      },
      savedViews: [{ name: "Release blockers", jql: "priority = Blocker AND statusCategory != Done" }],
      prefs: { view: "sprint", search: "", sprint: 42, layout: "list", sorts: { mine: "priority" }, detailWidth: 512 },
      prompts: { work: "Work on {key} carefully." },
    });
    const srcShared = memoryStorage({
      prompts: { plan: "Plan epic {key} with milestones." },
    });

    const exported = await host.workspaceTransfer!.exportWorkspace(
      ctx(readOnlyStorage(srcStorage), readOnlyStorage(srcShared)),
      { includeSecrets: false },
    );
    expect(exported).toEqual({
      version: 1,
      connection: {
        site: "https://cloudera.atlassian.net",
        project: "CB",
        projectName: "Cloudbreak",
        sources: [{ name: "Escalations", project: "SUP", projectName: "Support", filter: 'component = "CB"' }],
      },
      savedViews: [{ name: "Release blockers", jql: "priority = Blocker AND statusCategory != Done" }],
      prefs: { view: "sprint", search: "", sprint: 42, layout: "list", sorts: { mine: "priority" } },
      prompts: { work: "Work on {key} carefully." },
      sharedPrompts: { plan: "Plan epic {key} with milestones." },
    });
    expect(JSON.stringify(exported)).not.toContain("detailWidth");

    // Target has its own local detailWidth; import preserves it.
    const dstStorage = memoryStorage({
      prefs: { view: "mine", search: "", sprint: null, layout: "board", sorts: {}, detailWidth: 640 },
    });
    const dstShared = memoryStorage();
    const plan = await host.workspaceTransfer!.planImportWorkspace(
      exported!,
      ctx(readOnlyStorage(dstStorage), readOnlyStorage(dstShared)),
    );
    expect(plan).toEqual({
      state: "different",
      differs: ["preferences"],
      needs: [],
      cautions: ["Updates Jira prompts for every workspace"],
    });

    let changed = 0;
    await host.workspaceTransfer!.importWorkspace(
      exported!,
      ctx(dstStorage, dstShared, () => {
        changed++;
      }),
    );
    expect(changed).toBe(1);
    expect((dstStorage.get("prefs") as { detailWidth: number }).detailWidth).toBe(640);
    expect((dstStorage.get("prefs") as { layout: string }).layout).toBe("list");
    expect(dstShared.get("prompts")).toEqual({ plan: "Plan epic {key} with milestones." });

    // Re-planning the exact export reports "same" despite different detailWidth!
    expect(
      await host.workspaceTransfer!.planImportWorkspace(exported!, ctx(readOnlyStorage(dstStorage), readOnlyStorage(dstShared))),
    ).toEqual({ state: "same", needs: [] });

    // Changing saved view + connection reports "different" with exact labels.
    const modified = structuredClone(exported!) as Record<string, unknown>;
    (modified.connection as { sources: unknown[] }).sources = [];
    (modified.savedViews as { name: string; jql: string }[])[0]!.jql = "priority = Critical";
    expect(
      await host.workspaceTransfer!.planImportWorkspace(modified, ctx(readOnlyStorage(dstStorage), readOnlyStorage(dstShared))),
    ).toEqual({ state: "different", differs: ["project", "saved views"], needs: [] });
  });

  test("rejects malformed import payloads", async () => {
    const ro = readOnlyStorage(memoryStorage());
    await expect(
      Promise.resolve().then(() => host.workspaceTransfer!.planImportWorkspace({ version: 3 }, ctx(ro, ro))),
    ).rejects.toThrow(/unsupported data version/);
    await expect(
      Promise.resolve().then(() =>
        host.workspaceTransfer!.planImportWorkspace({ version: 1, connection: { site: "https://x", project: "", projectName: "X" } }, ctx(ro, ro)),
      ),
    ).rejects.toThrow(/non-empty site, project/);
    await expect(
      Promise.resolve().then(() =>
        host.workspaceTransfer!.planImportWorkspace({ version: 1, prompts: { bogus: "x" } }, ctx(ro, ro)),
      ),
    ).rejects.toThrow(/unknown prompt/);
    // Inherited Object.prototype keys are rejected.
    for (const key of ["toString", "constructor", "hasOwnProperty"]) {
      await expect(
        Promise.resolve().then(() =>
          host.workspaceTransfer!.planImportWorkspace({ version: 1, prompts: { [key]: "x" } }, ctx(ro, ro)),
        ),
      ).rejects.toThrow(/unknown prompt/);
    }
    // Invalid Jira project keys and non-http(s) site URLs are rejected.
    await expect(
      Promise.resolve().then(() =>
        host.workspaceTransfer!.planImportWorkspace(
          { version: 1, connection: { site: "https://acme.atlassian.net", project: "123-BAD", projectName: "Bad" } },
          ctx(ro, ro),
        ),
      ),
    ).rejects.toThrow(/not a valid Jira project key/);
    await expect(
      Promise.resolve().then(() =>
        host.workspaceTransfer!.planImportWorkspace(
          { version: 1, connection: { site: "javascript:alert(1)", project: "CB", projectName: "CB" } },
          ctx(ro, ro),
        ),
      ),
    ).rejects.toThrow(/http\(s\) URL/);
    // Built-in view names and source view names cannot be imported as saved views.
    await expect(
      Promise.resolve().then(() =>
        host.workspaceTransfer!.planImportWorkspace(
          { version: 1, savedViews: [{ name: "Sprint", jql: "project = CB" }] },
          ctx(ro, ro),
        ),
      ),
    ).rejects.toThrow(/built-in view name/);
    await expect(
      Promise.resolve().then(() =>
        host.workspaceTransfer!.planImportWorkspace(
          {
            version: 1,
            connection: {
              site: "https://acme.atlassian.net",
              project: "CB",
              projectName: "CB",
              sources: [{ name: "Escalations", project: "SUP", projectName: "Support", filter: "" }],
            },
            savedViews: [{ name: "escalations", jql: "project = SUP" }],
          },
          ctx(ro, ro),
        ),
      ),
    ).rejects.toThrow(/source view name/);
  });

  test("trims saved view JQL and labels shared prompt changes distinctly with a caution", async () => {
    const dstStorage = memoryStorage();
    const dstShared = memoryStorage({ prompts: { plan: "Original global plan" } });

    const payload = {
      version: 1,
      savedViews: [{ name: "Critical", jql: "  priority = Critical  " }],
      sharedPrompts: { plan: "Updated global plan" },
    };

    const plan = await host.workspaceTransfer!.planImportWorkspace(
      payload,
      ctx(readOnlyStorage(dstStorage), readOnlyStorage(dstShared)),
    );
    expect(plan).toEqual({
      state: "different",
      differs: ["prompts for every workspace"],
      needs: [],
      cautions: ["Updates Jira prompts for every workspace"],
    });

    await host.workspaceTransfer!.importWorkspace(payload, ctx(dstStorage, dstShared));
    expect(dstStorage.get("savedViews")).toEqual([{ name: "Critical", jql: "priority = Critical" }]);

    // Once shared prompts match, re-planning reports "same" with no caution.
    expect(
      await host.workspaceTransfer!.planImportWorkspace(payload, ctx(readOnlyStorage(dstStorage), readOnlyStorage(dstShared))),
    ).toEqual({ state: "same", needs: [] });
  });
});
