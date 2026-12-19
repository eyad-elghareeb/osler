// A quota card is not an inventory export. Refuse to label a prefix sum as the
// exact bucket size, and leave bigger buckets to the Cloudflare usage gauge.
export const R2_SIZE_PAGE_CAP = 8;

export async function measureR2Bytes(bucket: Pick<R2Bucket, "list">): Promise<number | null> {
  let bytes = 0;
  let cursor: string | undefined;
  for (let page = 0; page < R2_SIZE_PAGE_CAP; page++) {
    const result = await bucket.list({ limit: 1000, cursor });
    for (const { size } of result.objects) if (Number.isFinite(size) && size > 0) bytes += size;
    if (!result.truncated) return bytes;
    if (!result.cursor || result.cursor === cursor) break;
    cursor = result.cursor;
  }
  return null;
}
