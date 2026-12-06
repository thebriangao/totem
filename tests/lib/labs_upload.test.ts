import { describe, expect, it } from "vitest";
import { MAX_LAB_FILE_BYTES, parseLabFile } from "../../src/lib/labs_upload.js";

const pdf = Buffer.from("%PDF-1.7\nSynthetic fixture only\n%%EOF");
const file = { filename: "synthetic.pdf", data_base64: pdf.toString("base64") };

describe("lab file validation", () => {
  it("returns bytes and a private-file-safe summary", () => {
    const parsed = parseLabFile(file);
    expect(parsed.bytes).toEqual(pdf);
    expect(parsed.summary).toEqual({ filename: file.filename, content_type: "application/pdf", bytes: pdf.length, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(JSON.stringify(parsed.summary)).not.toContain(file.data_base64);
    expect(JSON.stringify(parsed.summary)).not.toContain("Synthetic fixture");
  });

  it.each(["../synthetic.pdf", "dir/synthetic.pdf", "dir\\synthetic.pdf", "report\n.pdf", "..", ""])("rejects unsafe filename %j", (filename) => {
    expect(() => parseLabFile({ ...file, filename })).toThrow(/filename/);
  });

  it.each(["abc", "!!!!", "Zg==\n", "Zh==", "data:application/pdf;base64,JVBERi0=", ""])("rejects noncanonical base64 %j", (data_base64) => {
    expect(() => parseLabFile({ ...file, data_base64 })).toThrow(/base64/);
  });

  it("rejects unexpected content and mislabeled extensions", () => {
    expect(() => parseLabFile({ ...file, data_base64: Buffer.from("synthetic text").toString("base64") })).toThrow(/PDF/);
    expect(() => parseLabFile({ ...file, filename: "synthetic.png" })).toThrow(/extension/);
  });

  it("accepts PNG and JPEG signatures", () => {
    expect(parseLabFile({ filename: "synthetic.png", data_base64: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64") }).summary.content_type).toBe("image/png");
    expect(parseLabFile({ filename: "synthetic.jpg", data_base64: Buffer.from([255, 216, 255, 217]).toString("base64") }).summary.content_type).toBe("image/jpeg");
  });

  it("accepts the 10 MiB boundary and rejects one byte more", () => {
    const bytes = Buffer.alloc(MAX_LAB_FILE_BYTES);
    pdf.copy(bytes);
    expect(parseLabFile({ ...file, data_base64: bytes.toString("base64") }).summary.bytes).toBe(MAX_LAB_FILE_BYTES);
    expect(() => parseLabFile({ ...file, data_base64: Buffer.concat([bytes, Buffer.from([0])]).toString("base64") })).toThrow(/10 MiB/);
  });
});
