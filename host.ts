import type { CanvasHost } from "./mirador/api.ts";
import { JiraTab } from "./jira/tab.ts";
import { applyJiraWorkspaceImport, exportJiraWorkspace, planJiraWorkspaceImport } from "./jira/transfer.ts";

const tab = new JiraTab();

/** The workspace's Jira project in a tab of its canvas, through the acli signed in on this computer. */
const host: CanvasHost = {
  items: {},
  tools: {},
  workspaceTab: tab,
  workspaceTransfer: {
    exportWorkspace: (context) => exportJiraWorkspace(context),
    planImportWorkspace: (data, context) => planJiraWorkspaceImport(data, context),
    importWorkspace: (data, context) => applyJiraWorkspaceImport(data, context, (id) => tab.resetWorkspace(id)),
  },
};

export default host;
