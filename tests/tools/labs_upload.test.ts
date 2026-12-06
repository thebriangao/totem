import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerLabsUpload } from "../../src/tools/v2/labs_upload.js";
import { WhoopRefreshUnavailableError } from "../../src/whoop/token_manager.js";
import { WhoopClient } from "../../src/whoop/client.js";
import { LAB_UPLOAD_PATH } from "../../src/lib/labs_upload.js";
import { call, connect } from "./health_plans_helpers.js";

const bytes = Buffer.from("%PDF-1.7\nSynthetic fixture only\n%%EOF");
const args = { filename: "synthetic.pdf", data_base64: bytes.toString("base64"), test_name: "Synthetic bloodwork", test_date_time: "2026-03-17T00:00:00+03:00" };

afterEach(() => vi.unstubAllGlobals());

async function setup(fetchMock = vi.fn()) {
  vi.stubGlobal("fetch", fetchMock);
  const whoop = new WhoopClient({ getToken: async () => "synthetic-token" });
  return { mcp: await connect((server) => registerLabsUpload(server, whoop)), fetchMock };
}

describe("whoop_labs_upload", () => {
  it("previews by default, without any WHOOP request or file contents in the answer", async () => {
    const { mcp, fetchMock } = await setup();
    const result = await call(mcp, "whoop_labs_upload", args);
    expect(result.isError).toBe(false);
    expect(result.out).toMatchObject({ preview: true, will_execute: { method: "POST", path: LAB_UPLOAD_PATH, body_summary: { file: { filename: "synthetic.pdf", bytes: bytes.length, content_type: "application/pdf" }, metadata: { test_name: "Synthetic bloodwork", test_date_time: "2026-03-16T21:00:00.000+00:00", test_source: null } } } });
    expect(result.text).not.toContain(args.data_base64);
    expect(result.text).not.toContain("Synthetic fixture only");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the verified file/metadata parts, without implying results were saved", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(`https://api.prod.whoop.com${LAB_UPLOAD_PATH}`);
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-token");
      const request = new Request(url, init);
      const wire = await request.clone().text();
      expect(wire).toContain('name="metadata"\r\nContent-Type: application/json\r\n');
      expect(wire).not.toContain('filename="blob"');
      expect(wire).toContain('name="files"; filename="synthetic.pdf"\r\nContent-Type: application/pdf\r\n');
      const form = await request.formData();
      expect([...form.keys()]).toEqual(["files", "metadata"]);
      const file = form.get("files");
      const metadata = form.get("metadata");
      if (!(file instanceof File) || typeof metadata !== "string") throw new Error("Missing multipart parts");
      expect(Buffer.from(await file.arrayBuffer())).toEqual(bytes);
      expect(JSON.parse(metadata)).toEqual({ test_name: "Synthetic bloodwork", test_date_time: "2026-03-16T21:00:00.000+00:00", test_source: null });
      return new Response(readFileSync(new URL("../fixtures/lab_upload_synthetic.json", import.meta.url), "utf8"), { status: 201 });
    });
    const { mcp } = await setup(fetchMock);
    const result = await call(mcp, "whoop_labs_upload", { ...args, confirm: true });
    expect(result.isError).toBe(false);
    expect(result.out).toMatchObject({ submitted: true, status: 201, test_id: "synthetic-id", verified: false });
    expect(result.out.warnings.join(" ")).toMatch(/Review and confirm extracted biomarkers/);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([401, 403, 404])("refuses unavailable accounts (%i) without auto-consent or other writes", async (status) => {
    const { mcp, fetchMock } = await setup(vi.fn(async () => new Response("synthetic sensitive response", { status })));
    const result = await call(mcp, "whoop_labs_upload", { ...args, confirm: true });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/eligibility and consent/);
    expect(result.text).not.toContain("synthetic sensitive response");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([400, 409, 412, 422])("does not leak upstream refusal %i or replay uploads", async (status) => {
    const { mcp, fetchMock } = await setup(vi.fn(async () => new Response(args.data_base64, { status })));
    const result = await call(mcp, "whoop_labs_upload", { ...args, confirm: true });
    expect(result.isError).toBe(true);
    expect(result.out.status).toBe(status);
    expect(result.text).not.toContain(args.data_base64);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([500, 503])("reports an unknown outcome after %i and never retries", async (status) => {
    const { mcp, fetchMock } = await setup(vi.fn(async () => new Response(args.data_base64, { status })));
    const result = await call(mcp, "whoop_labs_upload", { ...args, confirm: true });
    expect(result.isError).toBe(true);
    expect(result.out.outcome).toBe("unknown");
    expect(result.text).toMatch(/before retrying/);
    expect(result.text).not.toContain(args.data_base64);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("reports token unavailability before the upload", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const client = new WhoopClient({ getToken: async () => { throw new WhoopRefreshUnavailableError(new Error("private diagnostic")); } });
    const mcp = await connect((server) => registerLabsUpload(server, client));
    const result = await call(mcp, "whoop_labs_upload", { ...args, confirm: true });
    expect(result.out.submitted).toBe(false);
    expect(result.text).not.toContain("private diagnostic");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports an ambiguous network error without exposing details", async () => {
    const { mcp, fetchMock } = await setup(vi.fn(async () => { throw new Error(args.data_base64); }));
    const result = await call(mcp, "whoop_labs_upload", { ...args, confirm: true });
    expect(result.out.outcome).toBe("unknown");
    expect(result.text).not.toContain(args.data_base64);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([{ error: "synthetic rejection" }, { navigation: { screen: false, parameters: {} } }, false, null])("does not claim acceptance from unexpected 2xx response %j", async (body) => {
    const { mcp, fetchMock } = await setup(vi.fn(async () => Response.json(body)));
    const result = await call(mcp, "whoop_labs_upload", { ...args, confirm: true });
    expect(result.isError).toBe(true);
    expect(result.out.outcome).toBe("unknown");
    expect(result.out.submitted).toBeUndefined();
    expect(result.text).not.toContain("example.invalid");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(["MFA_CHALLENGE", "MFA_SETUP", "ADVANCED_LABS_MULTI_CONSENT_SCREEN", "ADVANCED_LABS_JOIN", "SYNTHETIC_NEXT_SCREEN"])("leaves submission unconfirmed when WHOOP directs the member to %s", async (screen) => {
    const { mcp, fetchMock } = await setup(vi.fn(async () => Response.json({
      navigation: { screen, parameters: { url: "https://example.invalid", test_id: "ignored-id" } },
    })));
    const result = await call(mcp, "whoop_labs_upload", { ...args, confirm: true });
    expect(result.out.submitted).toBeUndefined();
    expect(result.out.outcome).toBe("unknown");
    expect(result.text).not.toContain("ignored-id");
    expect(result.text).not.toContain("example.invalid");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([{}, { navigation: null }, { navigation: { screen: "ADVANCED_LABS_EDIT_BIOMARKERS" } }])("accepts documented optional review navigation %j", async (body) => {
    const { mcp } = await setup(vi.fn(async () => Response.json(body)));
    const result = await call(mcp, "whoop_labs_upload", { ...args, confirm: true });
    expect(result.isError).toBe(false);
    expect(result.out).toMatchObject({ submitted: true, verified: false });
    expect(result.out.test_id).toBeUndefined();
    expect(result.text).not.toContain("example.invalid");
    expect(result.text).not.toContain("ignored-id");
  });

  it("rejects unsafe files and future collection times locally", async () => {
    const { mcp, fetchMock } = await setup();
    for (const change of [{ filename: "../synthetic.pdf" }, { data_base64: "!!!!" }, { test_date_time: "2999-01-01T00:00:00Z" }]) {
      expect((await call(mcp, "whoop_labs_upload", { ...args, ...change, confirm: true })).isError).toBe(true);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requires a name and explicit collection-time offset", async () => {
    const { mcp, fetchMock } = await setup();
    for (const change of [{ test_name: " " }, { test_date_time: "2026-03-17T00:00:00" }]) {
      expect((await mcp.callTool({ name: "whoop_labs_upload", arguments: { ...args, ...change, confirm: true } })).isError).toBe(true);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
