/**
 * Security round 6 — realtime/push/email/analytics.
 *
 * The push reassignment proof is keyed on the canonical endpoint
 * string: another account may take a device only by presenting the
 * subscription's own keys, so knowing the endpoint URL alone must
 * not register (or silence) someone else's device. The round-3
 * canonicalisation collapsed fragments, host case, :443, dot
 * segments and percent-encoded UNRESERVED characters — but a real
 * FCM endpoint carries a colon in its token
 * (…/fcm/send/APA91b:…), and respelling that colon as %3A (or any
 * other pchar escape: %40, %3B, %2C…) produced a second row for
 * the same device under the attacker's account with the attacker's
 * keys. The victim's row survives, but every event for the
 * attacker's account now also pushes to the victim's device
 * (undecryptable, so the browser shows its generic background
 * notification) — endpoint knowledge alone was enough to aim
 * pushes at a stranger's phone.
 *
 * The same class in the keys: canonicalPushKey compared spellings,
 * not bytes, so a key whose final character carries non-zero
 * unused trailing bits (65-byte p256dh → 87 chars, 2 spare bits;
 * 16-byte auth → 22 chars, 4 spare bits) decoded to the same key
 * but compared unequal — a duplicate row beside the victim's
 * instead of the proof-gated reassignment.
 */
import { describe, expect, it } from "vitest";
import { canonicalPushEndpoint, canonicalPushKey } from "../push";

describe("push endpoint canonicalisation (reassignment proof key)", () => {
  it("collapses percent-encoded pchar respellings of the same endpoint", () => {
    const real = "https://fcm.googleapis.com/fcm/send/APA91b:xyz-abc_123";
    expect(canonicalPushEndpoint(real)).toBe(real);
    expect(canonicalPushEndpoint("https://fcm.googleapis.com/fcm/send/APA91b%3Axyz-abc_123")).toBe(real);
    expect(canonicalPushEndpoint("https://fcm.googleapis.com/fcm/send/APA91b%3axyz%2Dabc%5F123")).toBe(real);
    const apple = "https://web.push.apple.com/Qabc@def;ghi,jkl";
    expect(canonicalPushEndpoint("https://web.push.apple.com/Qabc%40def%3Bghi%2Cjkl")).toBe(apple);
  });

  it("refuses encoded path separators a real endpoint never carries", () => {
    // %2F/%5C respell a separator: a push service that decodes it
    // before routing delivers to the victim's device under a row
    // the proof never gated. No real token contains one.
    expect(canonicalPushEndpoint("https://fcm.googleapis.com/fcm%2Fsend/APA91b:xyz")).toBeNull();
    expect(canonicalPushEndpoint("https://fcm.googleapis.com/fcm/send%2fAPA91b:xyz")).toBeNull();
    expect(canonicalPushEndpoint("https://fcm.googleapis.com/fcm%5Csend/APA91b:xyz")).toBeNull();
    expect(canonicalPushEndpoint("https://updates.push.services.mozilla.com/wpush%2fv2/abc")).toBeNull();
  });

  it("collapses duplicate slashes and a trailing slash", () => {
    const real = "https://fcm.googleapis.com/fcm/send/APA91b:xyz";
    expect(canonicalPushEndpoint("https://fcm.googleapis.com//fcm//send/APA91b:xyz")).toBe(real);
    expect(canonicalPushEndpoint("https://fcm.googleapis.com/fcm/send/APA91b:xyz/")).toBe(real);
    // The Windows form is minted WITH the slash (/w/?token=…):
    // dropping it is the same respelling in the other direction.
    expect(canonicalPushEndpoint("https://wns2-am3p.notify.windows.com/w?token=AwYAAAD%2Fabc%3D"))
      .toBe("https://wns2-am3p.notify.windows.com/w/?token=AwYAAAD%2Fabc%3D");
  });

  it("normalises query escapes without corrupting a Windows channel token", () => {
    const real = "https://wns2-am3p.notify.windows.com/w/?token=AwYAAAD%2Fabc%3D";
    expect(canonicalPushEndpoint(real)).toBe(real);
    expect(canonicalPushEndpoint("https://wns2-am3p.notify.windows.com/w/?token=AwYAAAD/abc=")).toBe(real);
    expect(canonicalPushEndpoint("https://wns2-am3p.notify.windows.com/w/?token=AwYAAAD%2fabc%3d")).toBe(real);
    // A literal + in the token is data, not a space: it must not
    // merge with the %20 spelling or split from the %2B one.
    const plus = "https://wns2-am3p.notify.windows.com/w/?token=ab%2Bcd";
    expect(canonicalPushEndpoint("https://wns2-am3p.notify.windows.com/w/?token=ab+cd")).toBe(plus);
    expect(canonicalPushEndpoint("https://wns2-am3p.notify.windows.com/w/?token=ab%20cd")).not.toBe(plus);
  });

  it("keeps the spellings real browsers mint byte-identical", () => {
    for (const endpoint of [
      "https://fcm.googleapis.com/fcm/send/APA91b:xyz-abc_123",
      "https://web.push.apple.com/QH123abcDEF-456_789",
      "https://updates.push.services.mozilla.com/wpush/v2/gAAAAABxyz-abc_123",
      "https://wns2-am3p.notify.windows.com/w/?token=AwYAAAD%2Fabc%3D",
    ]) {
      expect(canonicalPushEndpoint(endpoint)).toBe(endpoint);
    }
  });
});

describe("push key canonicalisation (reassignment proof)", () => {
  it("collapses non-canonical trailing bits to the same key bytes", () => {
    // 16-byte auth secret: 22 base64url chars, last char carries
    // 2 real bits and 4 spare ones. 'A'/'B'/'C'/'D' in the last
    // position all decode to the same final byte here.
    const auth = "AAAAAAAAAAAAAAAAAAAAAA";
    expect(canonicalPushKey(auth)).toBe(auth);
    expect(canonicalPushKey("AAAAAAAAAAAAAAAAAAAAAB")).toBe(auth);
    expect(canonicalPushKey("AAAAAAAAAAAAAAAAAAAAAD")).toBe(auth);
    // 65-byte p256dh: 87 chars, 2 spare bits in the last char.
    const p256dh = `B${"A".repeat(86)}`;
    expect(canonicalPushKey(p256dh)).toBe(p256dh);
    expect(canonicalPushKey(`B${"A".repeat(85)}B`)).toBe(p256dh);
    expect(canonicalPushKey(`B${"A".repeat(85)}D`)).toBe(p256dh);
  });

  it("still collapses padded standard base64 and refuses junk", () => {
    expect(canonicalPushKey("AB+/AB+/AB+/AB+/AB+/AA==")).toBe("AB-_AB-_AB-_AB-_AB-_AA");
    expect(canonicalPushKey("not a key!")).toBeNull();
    expect(canonicalPushKey("")).toBeNull();
    expect(canonicalPushKey("A")).toBeNull();
  });
});
