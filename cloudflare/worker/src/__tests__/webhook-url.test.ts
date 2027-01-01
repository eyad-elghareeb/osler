// A webhook URL is fetched by the Worker, so the save-time vetting is the
// SSRF boundary. The IPv6 half of it never matched anything: `URL.hostname`
// returns an IPv6 literal WITH its brackets ("[::1]"), so every prefix
// check against the bare form ("::1", "fe80", "fc", "::ffff:") missed, and
// a hook could be saved pointing at loopback, link-local, ULA or an
// IPv4-mapped private address. The mapped form is also normalised by the
// URL parser ("::ffff:127.0.0.1" arrives as "::ffff:7f00:1"), so matching
// the dotted text would miss it even unbracketed — the address has to be
// parsed, not pattern-matched.

import { describe, expect, it } from "vitest";
import { validWebhookUrl } from "../webhook-url";
// The dispatcher is the second call site: a hook stored before a rule
// existed must be re-vetted at fire time, not fetched on trust.
import dispatchSource from "../webhook-dispatch.ts?raw";

describe("validWebhookUrl refuses non-public IPv6 literals", () => {
  it.each([
    "https://[::1]/hook", // loopback
    "https://[0:0:0:0:0:0:0:1]/hook", // loopback, expanded
    "https://[::]/hook", // unspecified
    "https://[fe80::1]/hook", // link-local
    "https://[fe90::1]/hook", // link-local fe80::/10, not just fe80
    "https://[febf::1]/hook", // link-local, top of the /10
    "https://[fc00::1]/hook", // unique-local
    "https://[fd12:3456::1]/hook", // unique-local
    "https://[ff02::1]/hook", // multicast
    "https://[::ffff:127.0.0.1]/hook", // IPv4-mapped loopback
    "https://[::ffff:10.0.0.5]/hook", // IPv4-mapped RFC1918
    "https://[::ffff:169.254.169.254]/hook", // IPv4-mapped link-local
    "https://[64:ff9b::a9fe:a9fe]/hook", // NAT64 well-known prefix -> 169.254.169.254
    "https://[2002:7f00:1::1]/hook", // 6to4 embedding 127.0.0.1
    "https://[64:ff9b:1::a9fe:a9fe]/hook", // local-use NAT64 -> 169.254.169.254
    "https://[fec0::1]/hook", // deprecated site-local, outside 2000::/3
    "https://[100::1]/hook", // discard-only 100::/64
    "https://[5f00::1]/hook", // SRv6 SIDs, not global unicast
    "https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/hook", // Teredo tunnel
    "https://[2001:2::1]/hook", // benchmarking
    "https://[2001:20::1]/hook", // ORCHIDv2
    "https://[3fff::1]/hook", // documentation 3fff::/20
  ])("refuses %s", (url) => {
    expect(validWebhookUrl(url).ok).toBe(false);
  });

  it.each([
    "https://[2606:4700:4700::1111]/hook", // public IPv6
    "https://[::ffff:8.8.8.8]/hook", // IPv4-mapped public address
    "https://hooks.example.com/osler",
    "https://hooks.example.com./osler", // public name, trailing dot
    "https://8.8.8.8/hook",
  ])("allows %s", (url) => {
    expect(validWebhookUrl(url).ok).toBe(true);
  });
});

describe("validWebhookUrl keeps refusing the IPv4 and name forms", () => {
  it.each([
    "http://hooks.example.com/osler",
    "https://localhost/hook",
    "https://printer.local/hook",
    "https://127.0.0.1/hook",
    "https://10.1.2.3/hook",
    "https://172.16.0.1/hook",
    "https://192.168.1.1/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://100.64.0.1/hook", // CGNAT shared address space
    "https://198.18.0.1/hook", // benchmarking
    "https://2130706433/hook",
    "https://0x7f000001/hook",
    // A trailing dot is the same DNS name to the resolver; the name checks
    // must not be spelling checks.
    "https://localhost./hook",
    "https://app.localhost./hook",
    "https://printer.local./hook",
    "https://db.internal./hook",
    // Credentials in the URL are stored plaintext and listed back;
    // the signing secret is the authentication, never URL userinfo.
    "https://user:pass@hooks.example.com/hook",
    "https://hooks.example.com@evil.example.net/hook",
  ])("refuses %s", (url) => {
    expect(validWebhookUrl(url).ok).toBe(false);
  });
});

describe("the dispatcher re-vets a stored hook before fetching it", () => {
  it("checks the re-vet in dispatchWebhook", () => {
    const dispatch = dispatchSource.slice(dispatchSource.indexOf("export async function dispatchWebhook"));
    expect(dispatch.slice(0, dispatch.indexOf("await fetchFn(String(hook.url)"))).toContain("validWebhookUrl(String(hook.url");
  });
});
