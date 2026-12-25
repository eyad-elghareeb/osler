/**
 * Identity downgrade: a signed-in member of a non-default cohort whose device
 * also holds a guest credential for the default cohort.
 *
 * The client used to present the guest credential instead of the session, and
 * `requestReader` checked the guest credential first, so the member was read
 * as a default-cohort guest and the scope seam refused their own batch with
 * `cohort_forbidden`. The reader must not let a weak credential that does not
 * cover the requested scope shadow a stronger one that might: guest/media
 * first when they cover the scope (the cheap path, no session read), then the
 * session, and only then the mismatched weak identity — so a guest of cohort
 * A naming cohort B still gets the guest refusal, never B's content and never
 * a widened identity.
 */
import { describe, expect, it } from "vitest";
import { mintGuestToken, mintMediaToken } from "../guest-credential";
import { requestReader, type ReaderSession } from "../pack-access";

const env = { JWT_SECRET: "test-secret-for-cohort-identity" };
const BATCH = "test-batch-62";

async function guest(cohort: string, semester?: string): Promise<string> {
  const minted = await mintGuestToken(env, undefined, `aid-${cohort}`, cohort, undefined, semester ?? null);
  if (!minted) throw new Error("guest mint failed");
  return minted.token;
}

async function media(cohort: string, semester?: string): Promise<string> {
  const minted = await mintMediaToken(env, undefined, `aid-${cohort}`, cohort, semester ?? null);
  if (!minted) throw new Error("media mint failed");
  return minted.token;
}

function session(cohort: string): ReaderSession {
  return {
    user: { id: `user-${cohort}`, role: "student", cohort_id: cohort, semester_id: null },
    activeCohortId: cohort,
  };
}

async function read(args: {
  path: string;
  guestToken?: string;
  mediaToken?: string;
  sessionRow?: ReaderSession | null;
}) {
  const url = new URL(`https://app.example${args.path}${args.mediaToken ? `?m=${args.mediaToken}` : ""}`);
  const request = new Request(url, {
    headers: args.guestToken ? { "x-osler-guest": args.guestToken } : {},
  });
  let sessionCalls = 0;
  const reader = await requestReader({
    request,
    env,
    url,
    session: async () => {
      sessionCalls += 1;
      return args.sessionRow ?? null;
    },
  });
  return { reader, sessionCalls };
}

describe("requestReader cohort identity", () => {
  it("a default guest credential does not shadow a member session on the member's batch", async () => {
    const { reader } = await read({
      path: `/c/${BATCH}/v1/content-manifests/qbank/manifest.json`,
      guestToken: await guest("default"),
      sessionRow: session(BATCH),
    });
    expect(reader.kind).toBe("student");
    expect(reader.cohort).toBe(BATCH);
    expect(reader.userId).toBe(`user-${BATCH}`);
  });

  it("a default media token does not shadow a member session on the member's batch", async () => {
    const { reader } = await read({
      path: `/c/${BATCH}/v1/content/qbank/pack/questions.json`,
      mediaToken: await media("default"),
      sessionRow: session(BATCH),
    });
    expect(reader.kind).toBe("student");
    expect(reader.cohort).toBe(BATCH);
  });

  it("a guest credential for another cohort still reads as that guest, never the named cohort", async () => {
    const { reader } = await read({
      path: `/c/${BATCH}/v1/content-manifests/qbank/manifest.json`,
      guestToken: await guest("default"),
      sessionRow: null,
    });
    // The scope seam turns this into cohort_forbidden; the reader must not
    // invent membership of the batch the URL named.
    expect(reader.kind).toBe("guest");
    expect(reader.cohort).toBe("default");
  });

  it("a session for another cohort is not widened to the named cohort", async () => {
    const { reader } = await read({
      path: `/c/${BATCH}/v1/content-manifests/qbank/manifest.json`,
      guestToken: await guest("default"),
      sessionRow: session("default"),
    });
    expect(reader.kind).toBe("student");
    expect(reader.cohort).toBe("default");
  });

  it("a guest credential covering the scope stays the cheap path: no session read", async () => {
    const { reader, sessionCalls } = await read({
      path: `/c/${BATCH}/v1/content-manifests/qbank/manifest.json`,
      guestToken: await guest(BATCH),
      sessionRow: session(BATCH),
    });
    expect(reader.kind).toBe("guest");
    expect(reader.cohort).toBe(BATCH);
    expect(sessionCalls).toBe(0);
  });

  it("a media token covering the scope is used when the guest credential does not", async () => {
    const { reader, sessionCalls } = await read({
      path: `/c/${BATCH}/v1/content/qbank/pack/questions.json`,
      guestToken: await guest("default"),
      mediaToken: await media(BATCH),
      sessionRow: null,
    });
    expect(reader.kind).toBe("media");
    expect(reader.cohort).toBe(BATCH);
    expect(sessionCalls).toBe(0);
  });

  it("a guest credential for the wrong semester does not shadow the session", async () => {
    const { reader } = await read({
      path: `/c/${BATCH}/s/sem-8/v1/content-manifests/qbank/manifest.json`,
      guestToken: await guest(BATCH, "sem-7"),
      sessionRow: session(BATCH),
    });
    expect(reader.kind).toBe("student");
    expect(reader.cohort).toBe(BATCH);
  });

  it("a guest credential for the named semester stays the cheap path", async () => {
    const { reader, sessionCalls } = await read({
      path: `/c/${BATCH}/s/sem-8/v1/content-manifests/qbank/manifest.json`,
      guestToken: await guest(BATCH, "sem-8"),
      sessionRow: session(BATCH),
    });
    expect(reader.kind).toBe("guest");
    expect(reader.semester).toBe("sem-8");
    expect(sessionCalls).toBe(0);
  });

  it("an unscoped request keeps the guest identity it always had", async () => {
    const { reader, sessionCalls } = await read({
      path: "/v1/content-manifests/qbank/manifest.json",
      guestToken: await guest("default"),
      sessionRow: session(BATCH),
    });
    expect(reader.kind).toBe("guest");
    expect(reader.cohort).toBe("default");
    expect(sessionCalls).toBe(0);
  });
});
