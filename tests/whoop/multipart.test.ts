import { afterEach, describe, expect, it, vi } from "vitest";
import { WhoopClient } from "../../src/whoop/client.js";

const PATH = "/advanced-labs-service/v1/advanced-labs/upload";
const body = () => {
  const form = new FormData();
  form.append("synthetic", new Blob(["%PDF-1.7 synthetic fixture"], { type: "application/pdf" }), "synthetic.pdf");
  return form;
};

afterEach(() => vi.unstubAllGlobals());

describe("multipart WHOOP transport", () => {
  it("keeps auth/device headers and lets fetch generate the multipart boundary", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.headers).toMatchObject({ authorization: "Bearer synthetic-token", "user-agent": "iOS" });
      expect(new Headers(init?.headers).has("content-type")).toBe(false);
      const request = new Request("https://example.invalid", init);
      expect(request.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
      const form = await request.formData();
      const file = form.get("synthetic");
      expect(file).toBeInstanceOf(File);
      if (!(file instanceof File)) throw new Error("Missing synthetic file");
      expect(await file.text()).toBe("%PDF-1.7 synthetic fixture");
      return Response.json({ synthetic: true }, { status: 201 });
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(await new WhoopClient({ getToken: async () => "synthetic-token" }).write("POST", PATH, body())).toEqual({ status: 201, body: { synthetic: true } });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not resend a rejected report under a replacement login", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response("", { status: 401 })).mockResolvedValueOnce(Response.json({}));
    vi.stubGlobal("fetch", fetchMock);
    const invalidate = vi.fn();
    const getToken = vi.fn().mockResolvedValueOnce("original-member").mockResolvedValueOnce("other-member");
    const client = new WhoopClient({ getToken, onUnauthorized: invalidate });
    await expect(client.write("POST", PATH, body())).rejects.toThrow();
    expect(invalidate).toHaveBeenCalledExactlyOnceWith("original-member");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(getToken).toHaveBeenCalledOnce();
  });

  it.each([412, 500, 503])("never replays an upload after status %i", async (status) => {
    const fetchMock = vi.fn(async () => new Response("synthetic refusal", { status }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(new WhoopClient({ getToken: async () => "synthetic" }).write("POST", PATH, body())).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("never replays an upload after an ambiguous connection failure", async () => {
    const fetchMock = vi.fn(async () => { throw new TypeError("synthetic connection failure"); });
    vi.stubGlobal("fetch", fetchMock);
    await expect(new WhoopClient({ getToken: async () => "synthetic" }).write("POST", PATH, body())).rejects.toThrow(/connection/);
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
