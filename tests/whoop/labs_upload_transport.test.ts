import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startHttpServer } from "../../src/server-http.js";
import { WhoopClient } from "../../src/whoop/client.js";
import { LAB_UPLOAD_PATH, MAX_LAB_FILE_BYTES, MCP_JSON_BODY_LIMIT } from "../../src/lib/labs_upload.js";
import { BASE_URL } from "../../src/whoop/constants.js";

const token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const bytes = Buffer.alloc(MAX_LAB_FILE_BYTES);
bytes.fill(0xff, 1024, 128 * 1024);
bytes.write("%PDF-1.7\nSynthetic fixture only\n");
const args = { filename: "synthetic.pdf", data_base64: bytes.toString("base64"), test_name: "Synthetic bloodwork", test_date_time: "2026-03-17T00:00:00Z" };

function assertPrivatePreview(result: Awaited<ReturnType<Client["callTool"]>>) {
  expect(result.isError).not.toBe(true);
  const text = JSON.stringify(result.content);
  expect(text).toContain("preview");
  expect(text).toContain(String(MAX_LAB_FILE_BYTES));
  expect(text).not.toContain(args.data_base64);
  expect(text).not.toContain("Synthetic fixture only");
}

describe("lab upload size across real MCP transports", () => {
  it("previews a full 10 MiB synthetic report over stdio through the server entry point", async () => {
    const client = new Client({ name: "synthetic-test", version: "1" });
    const directory = await mkdtemp(join(tmpdir(), "totem-lab-preview-"));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "src/server.ts"],
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH ?? "",
        MCP_TRANSPORT: "stdio",
        TOTEM_TOKEN_FILE: join(directory, "tokens.json"),
        WHOOP_TOKEN_STORE: "file",
        WHOOP_IOS_BEARER_TOKEN: "",
        WHOOP_COGNITO_REFRESH_TOKEN: "",
        WHOOP_INSTALLATION_ID: "synthetic-installation",
        WHOOP_TIMEZONE: "UTC",
      },
      stderr: "pipe",
    });
    try {
      await client.connect(transport);
      assertPrivatePreview(await client.callTool({ name: "whoop_labs_upload", arguments: args }));
    } finally {
      await client.close();
      await transport.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("previews 10 MiB through authenticated HTTP, bounds larger bodies and checks auth before parsing", async () => {
    const whoop = new WhoopClient({ getToken: async () => { throw new Error("Synthetic tests must never request WHOOP tokens"); } });
    const server = await startHttpServer(whoop, { authToken: token, port: 0, host: "127.0.0.1" });
    const url = new URL(`http://127.0.0.1:${server.port}/mcp`);
    const client = new Client({ name: "synthetic-test", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
        fetch: (input, init) => typeof init?.body === "string"
          ? fetch(input, { ...init, body: init.body.replaceAll("/", "\\/") })
          : fetch(input, init),
      }));
      assertPrivatePreview(await client.callTool({ name: "whoop_labs_upload", arguments: args }));
      const body = JSON.stringify("x".repeat(MCP_JSON_BODY_LIMIT));
      const unauthorized = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
      expect(unauthorized.status).toBe(401);
      const oversized = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body });
      expect(oversized.status).toBe(413);
      expect(await oversized.text()).toContain("Request body too large");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("confirms a synthetic report through HTTP MCP and the real multipart client without contacting WHOOP", async () => {
    const nativeFetch = globalThis.fetch;
    const upstream: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(BASE_URL)) {
        upstream.push({ url, ...(init ? { init } : {}) });
        return Response.json({ navigation: { screen: "ADVANCED_LABS_EDIT_BIOMARKERS", parameters: { test_id: "synthetic-test-id" } } });
      }
      return nativeFetch(input, init);
    });
    const whoop = new WhoopClient({ getToken: async () => "synthetic-token" });
    const server = await startHttpServer(whoop, { authToken: token, port: 0, host: "127.0.0.1" });
    const client = new Client({ name: "synthetic-test", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      const file = Buffer.from("%PDF-1.7\nSynthetic fixture only\n%%EOF");
      const result = await client.callTool({ name: "whoop_labs_upload", arguments: { ...args, data_base64: file.toString("base64"), confirm: true } });
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.content)).toContain("synthetic-test-id");
      expect(JSON.stringify(result.content)).not.toContain(file.toString("base64"));
      expect(upstream).toHaveLength(1);
      const sent = upstream[0];
      if (!sent) throw new Error("Missing synthetic upstream request");
      expect(sent.url).toBe(`${BASE_URL}${LAB_UPLOAD_PATH}`);
      expect(sent.init?.method).toBe("POST");
      expect(sent.init?.redirect).toBe("error");
      const form = await new Request(sent.url, sent.init).formData();
      const report = form.get("files");
      if (!(report instanceof File)) throw new Error("Missing synthetic PDF");
      expect(Buffer.from(await report.arrayBuffer())).toEqual(file);
      const metadata = form.get("metadata");
      if (typeof metadata !== "string") throw new Error("Missing synthetic metadata");
      expect(JSON.parse(metadata)).toEqual({ test_name: args.test_name, test_date_time: "2026-03-17T00:00:00.000+00:00", test_source: null });
    } finally {
      await client.close();
      await server.close();
      vi.unstubAllGlobals();
    }
  });
});
