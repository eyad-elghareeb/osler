/**
 * The upload route must refuse a gigapixel image before it is stored.
 *
 * A 33-byte PNG header can declare 100,000 × 100,000 pixels. Nothing looked,
 * so the file was stored and every reader's browser then tried to allocate
 * gigabytes decoding it. The ceiling lives on the upload route, and the
 * refusal carries the numbers so the author knows what to resize to.
 *
 * The probe's own behaviour is covered by the worker suite
 * (`cloudflare/worker/src/__tests__/image-probe.test.ts`); what this checks is
 * that the route actually calls it, before the R2 write, since the route needs
 * a D1/R2 harness to drive end to end.
 */
import { readFileSync } from "node:fs";
import { imageDimensions, imageTooLargeMessage } from "../cloudflare/worker/src/image-probe";

const failures: string[] = [];
function check(label: string, ok: boolean, detail = ""): void {
  if (ok) console.log(`ok   ${label}`);
  else failures.push(`${label}${detail ? ` — ${detail}` : ""}`);
}

const pngHeader = (w: number, h: number): Uint8Array => {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 0);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
};

// The bomb, through the same two calls the route makes.
{
  const bytes = pngHeader(100_000, 100_000);
  const message = imageTooLargeMessage(imageDimensions(bytes));
  check("a 33-byte header declaring 100000×100000 is refused", typeof message === "string", String(message));
  check("the refusal names the size and the limit", !!message && message.includes("100000×100000") && message.includes("12000"));
}

// A normal image is untouched.
check("a 1600×900 image passes", imageTooLargeMessage(imageDimensions(pngHeader(1600, 900))) === null);

// Wiring: probe before the write.
{
  // The admin routes live in admin.ts since the seam refactor; the marker
  // slice proves it found its region rather than silently slicing an empty
  // string, which would satisfy every check below.
  const source = readFileSync("cloudflare/worker/src/admin.ts", "utf8");
  const routeStart = source.indexOf('path === "/v1/admin/content/upload-file"');
  const multipartStart = source.indexOf('pathUnder(path, "/v1/admin/content/upload-multipart")');
  check("the upload route marker is in admin.ts", routeStart !== -1, `at=${routeStart}`);
  check("the multipart route marker is in admin.ts", multipartStart !== -1, `at=${multipartStart}`);
  const route = source.slice(routeStart);
  const probe = route.indexOf("imageTooLargeMessage(imageDimensions(bytes))");
  const put = route.indexOf("env.CONTENT.put(");
  check("the route probes before it writes", probe !== -1 && probe < put, `probe=${probe} put=${put}`);
  check("the refusal is a 400, not a 500", /return json\(\{ error: tooLargeImage \}, 400/.test(route));

  // The multipart route streams parts, but each part is read into memory before
  // it is forwarded, so part 1 — which holds the header — can be probed.
  const multipart = source.slice(multipartStart);
  const partProbe = multipart.indexOf("partNumber === 1");
  const uploadPart = multipart.indexOf(".uploadPart(");
  check("the multipart route probes part 1 before forwarding", partProbe !== -1 && partProbe < uploadPart, `probe=${partProbe} upload=${uploadPart}`);
}

if (failures.length) {
  for (const f of failures) console.error("FAIL: " + f);
  process.exit(1);
}
console.log("\nAll image upload-cap checks passed.");
