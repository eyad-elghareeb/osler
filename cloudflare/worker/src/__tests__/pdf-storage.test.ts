import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deletePdfDocumentOrKey, movePdfDocument, pdfDocumentMetaKey } from "../pdf-storage";

const bucket = (env as unknown as { CONTENT: R2Bucket }).CONTENT;
const bytes = Uint8Array.of(37, 80, 68, 70, 0xff, 0);

function paths() {
  const root = `content-files/pdf/test-${crypto.randomUUID()}`;
  const from = `${root}/source/Lecture.PDF`;
  const to = `${root}/dest/Lecture.PDF`;
  return { from, to, fromMeta: pdfDocumentMetaKey(from)!, toMeta: pdfDocumentMetaKey(to)! };
}

describe("PDF file storage operations", () => {
  it("moves binary bytes and title metadata together", async () => {
    const { from, to, fromMeta, toMeta } = paths();
    await bucket.put(from, bytes);
    await bucket.put(fromMeta, '{"title":"Cardiology"}');
    expect(await movePdfDocument(bucket, from, to)).toBe("moved");
    expect(await bucket.head(from)).toBeNull();
    expect(await bucket.head(fromMeta)).toBeNull();
    const document = await bucket.get(to);
    expect(document?.httpMetadata?.contentType).toBe("application/pdf");
    expect(new Uint8Array(await document!.arrayBuffer())).toEqual(bytes);
    expect(await (await bucket.get(toMeta))?.text()).toBe('{"title":"Cardiology"}');
  });

  it("leaves both PDFs intact on a destination collision", async () => {
    const { from, to, fromMeta, toMeta } = paths();
    await bucket.put(from, bytes);
    await bucket.put(fromMeta, 'original metadata');
    await bucket.put(to, 'destination PDF');
    expect(await movePdfDocument(bucket, from, to)).toBe("conflict");
    expect(await (await bucket.get(to))?.text()).toBe('destination PDF');
    expect(await (await bucket.get(fromMeta))?.text()).toBe('original metadata');
    expect(await bucket.head(from)).not.toBeNull();
    expect(await bucket.head(toMeta)).toBeNull();
  });

  it("refuses orphaned destination metadata and out-of-section moves", async () => {
    const { from, to, toMeta } = paths();
    await bucket.put(from, bytes);
    await bucket.put(toMeta, 'old title');
    expect(await movePdfDocument(bucket, from, to)).toBe("conflict");
    expect(await movePdfDocument(bucket, from, to.replace('/pdf/', '/library/'))).toBe("invalid");
    expect(await bucket.head(to)).toBeNull();
    expect(await bucket.head(from)).not.toBeNull();
  });

  it("deletes the document and its companion, leaving a sibling alone", async () => {
    const { from, to, fromMeta } = paths();
    await bucket.put(from, bytes);
    await bucket.put(fromMeta, '{}');
    await bucket.put(to, bytes);
    await deletePdfDocumentOrKey(bucket, from);
    expect(await bucket.head(from)).toBeNull();
    expect(await bucket.head(fromMeta)).toBeNull();
    expect(await bucket.head(to)).not.toBeNull();
  });

  it("preserves orphan metadata on a stale delete and accepts a file without metadata", async () => {
    const { from, to, fromMeta, toMeta } = paths();
    await bucket.put(fromMeta, '{}');
    await deletePdfDocumentOrKey(bucket, from);
    expect(await bucket.head(fromMeta)).not.toBeNull();
    await bucket.delete(fromMeta);
    await bucket.put(from, bytes);
    expect(await movePdfDocument(bucket, from, to)).toBe("moved");
    expect(await bucket.head(toMeta)).toBeNull();
  });
});
