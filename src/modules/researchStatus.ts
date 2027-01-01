/**
 * 2.3e Unified read-only status for the five research tool integrations.
 * Gives MCP clients one stable discovery entry: capability availability,
 * optional plugin state, recent durable export jobs and retry guidance.
 * No library writes, filesystem writes, network or billing calls.
 */

import {
  assertStrictObject,
  RESEARCH_TOOL_VERSION,
  researchFail,
} from "./researchSupport";
import { detectBetterBibTeX } from "./citationKeys";
import { describePaperVault } from "./paperVault";

type Json = Record<string, any>;

export async function handleResearchStatus(input: unknown): Promise<Json> {
  const args = assertStrictObject(input, ["action"]);
  const action = args.action ?? "status";
  if (action !== "status") {
    researchFail("invalid_request", "action must be status");
  }
  const z = (globalThis as any).Zotero;
  const betterBibTeX = await detectBetterBibTeX(z);
  return {
    success: true,
    readOnly: true,
    executed: false,
    networkUsed: false,
    action: "status",
    version: RESEARCH_TOOL_VERSION,
    components: {
      zoteruMineru: {
        tool: "parse_resources",
        access: "read",
        mode: "local_resource_verification",
        autoParse: false,
        autoDownload: false,
        states: [
          "verified",
          "label_only",
          "missing_body",
          "empty_body",
          "missing_image",
          "corrupted",
          "renamed_file",
          "multiple_candidates",
          "path_invalid",
          "no_permission",
          "unknown_source",
          "unparsed",
        ],
      },
      paperVault: {
        tools: ["papervault", "papervault_export"],
        previewTool: "papervault",
        writeTool: "papervault_export",
        writeRequiresPermission: true,
        pathFromParameters: false,
        ...describePaperVault(z),
      },
      betterBibTeX: {
        tool: "citation_keys",
        ...betterBibTeX,
        nativeExportPreserved: true,
        keyMutation: false,
      },
      ai4paper: {
        tool: "handoff_candidates",
        access: "read",
        integration: "handoff_only",
        pluginRequired: false,
        externalCalls: false,
        billingTasks: false,
        protects: ["notes", "attachments", "statusTags"],
      },
      mcpClients: {
        structuredErrors: true,
        stableErrorCodes: true,
        retryAdvisory: true,
        durableExportJobs: true,
        idempotencyKeySupported: true,
        batchTasksTool: "batch_task",
        batchTaskControlTool: "batch_task_control",
      },
    },
    retryGuidance: {
      retryableCodes: ["lookup_failed", "preview_stale", "target_busy", "job_in_progress"],
      nonRetryableCodes: [
        "invalid_request",
        "vault_not_configured",
        "vault_not_found",
        "vault_root_invalid",
        "preview_required",
        "idempotency_conflict",
        "job_not_found",
        "store_corrupt",
      ],
      previewStale: "Re-run the read-only preview and submit its new previewDigest.",
      lookupFailed: "Retry the same read-only call later; no state was written.",
    },
  };
}
