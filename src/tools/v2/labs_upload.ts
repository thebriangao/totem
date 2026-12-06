import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WhoopClient } from "../../whoop/client.js";
import { defineTool, respond } from "../define.js";
import { projectLabUpload } from "../../projections/v2/lab_upload.js";
import { WRITE_ADDITIVE } from "../annotations.js";
import { previewWith, PreviewOut, toolError } from "../../lib/health_plans_write.js";
import { LAB_UPLOAD_PATH, MAX_LAB_BASE64_CHARS, parseLabFile } from "../../lib/labs_upload.js";
import { WhoopTokenOwnedError } from "../../whoop/token_lock.js";
import { WhoopRefreshUnavailableError, WhoopTokenPersistError, WhoopTokenUnwritableError } from "../../whoop/token_manager.js";
import { WhoopApiError, WhoopAuthExpiredError, WhoopEndpointUnauthorizedError, WhoopServerError } from "../../whoop/errors.js";

const NAME = "whoop_labs_upload";
const Out = z.union([PreviewOut, z.object({
  submitted: z.literal(true),
  status: z.number(),
  test_id: z.string().optional(),
  next_screen: z.string().optional(),
  verified: z.literal(false),
  warnings: z.array(z.string()),
})]);

export function registerLabsUpload(server: McpServer, client: WhoopClient): void {
  defineTool(server, {
    name: NAME,
    description: "Upload external bloodwork PDF/PNG/JPEG ≤10 MiB as base64. Requires WHOOP consent/eligibility; finish setup and review results in WHOOP. Untested live. Previews unless confirm:true.",
    input: {
      filename: z.string().min(1).max(200),
      data_base64: z.string().min(1).max(MAX_LAB_BASE64_CHARS),
      test_name: z.string().trim().min(1).max(200),
      test_date_time: z.iso.datetime({ offset: true }).describe("Collection time with explicit UTC offset"),
      confirm: z.boolean().default(false),
    },
    annotations: { ...WRITE_ADDITIVE, idempotentHint: false },
  }, async ({ filename, data_base64, test_name, test_date_time, confirm }) => {
    let file: ReturnType<typeof parseLabFile>;
    try {
      file = parseLabFile({ filename, data_base64 });
    } catch (error) {
      return toolError(error instanceof Error ? error.message : "Invalid lab file.");
    }
    if (Date.parse(test_date_time) > Date.now()) return toolError("Collection time cannot be in the future.");
    const metadata = { test_name, test_date_time: new Date(test_date_time).toISOString().replace(/Z$/, "+00:00"), test_source: null };
    const warnings = [
      "Requires existing Advanced Labs eligibility and consent in the WHOOP app. Confirming this upload does not give legal consent to WHOOP.",
      "WHOOP must process the report. Review and confirm extracted biomarkers in the WHOOP app; an upload does not verify results.",
    ];
    if (!confirm) return respond(NAME, Out, previewWith("POST", LAB_UPLOAD_PATH, { file: file.summary, metadata }, warnings));

    const form = new FormData();
    form.append("files", new Blob([file.bytes], { type: file.summary.content_type }), filename);
    form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }), "");
    try {
      const { status, body } = await client.write("POST", LAB_UPLOAD_PATH, form);
      const receipt = projectLabUpload(body);
      if (!receipt) {
        return toolError("Submission unconfirmed. Open Advanced Labs in WHOOP, complete any requested steps and check Lab History before retrying.", { outcome: "unknown", status });
      }
      return respond(NAME, Out, { submitted: true, status, verified: false, warnings, ...receipt });
    } catch (error) {
      if (error instanceof WhoopAuthExpiredError) throw error;
      if (error instanceof WhoopRefreshUnavailableError || error instanceof WhoopTokenOwnedError ||
          error instanceof WhoopTokenPersistError || error instanceof WhoopTokenUnwritableError) {
        return toolError("WHOOP authentication is unavailable. The report was not submitted.", { submitted: false });
      }
      if (error instanceof WhoopEndpointUnauthorizedError || error instanceof WhoopApiError && [401, 403, 404].includes(error.status)) {
        return toolError("WHOOP did not authorize this upload. Check the connected WHOOP account, eligibility and consent in the WHOOP app before confirming a new upload.");
      }
      if (error instanceof WhoopApiError && error.status < 500) {
        return toolError("WHOOP rejected the upload. Check the report and Advanced Labs setup in the WHOOP app.", { status: error.status });
      }
      return toolError("Upload outcome unknown. WHOOP may have received the report. Check Lab History in the WHOOP app before retrying to avoid duplicate uploads.", {
        outcome: "unknown", ...(error instanceof WhoopServerError ? { status: error.status } : {}),
      });
    }
  });
}
