import { createHash } from "node:crypto";

export const MAX_LAB_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_LAB_BASE64_CHARS = 4 * Math.ceil(MAX_LAB_FILE_BYTES / 3);
export const MCP_JSON_BODY_LIMIT = 2 * MAX_LAB_BASE64_CHARS + 64 * 1024;
export const LAB_UPLOAD_PATH = "/advanced-labs-service/v1/advanced-labs/upload";

type LabFileType = "application/pdf" | "image/png" | "image/jpeg";

export function parseLabFile(input: { filename: string; data_base64: string }) {
  if (!input.filename || input.filename.length > 200 || /[/\\\u0000-\u001f\u007f]/.test(input.filename) || /^\.+$/.test(input.filename)) {
    throw new Error("filename must be a plain file name, at most 200 characters, without paths or control characters.");
  }
  if (input.data_base64.length > MAX_LAB_BASE64_CHARS) throw new Error("The lab file exceeds totem's 10 MiB limit.");
  if (!input.data_base64 || input.data_base64.length % 4 !== 0) {
    throw new Error("data_base64 must be canonical base64 without a data URL or whitespace.");
  }
  const bytes = Buffer.from(input.data_base64, "base64");
  if (bytes.length > MAX_LAB_FILE_BYTES) throw new Error("The lab file exceeds totem's 10 MiB limit.");
  if (bytes.toString("base64") !== input.data_base64) throw new Error("data_base64 must be canonical base64.");
  let contentType: LabFileType;
  if (bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) contentType = "application/pdf";
  else if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) contentType = "image/png";
  else if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) contentType = "image/jpeg";
  else throw new Error("Only PDF, PNG and JPEG lab reports are supported.");
  const expected = contentType === "application/pdf" ? /\.pdf$/i : contentType === "image/png" ? /\.png$/i : /\.jpe?g$/i;
  if (!expected.test(input.filename)) throw new Error("The filename extension must match the PDF, PNG or JPEG file contents.");
  return {
    bytes,
    summary: { filename: input.filename, content_type: contentType, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
  };
}
