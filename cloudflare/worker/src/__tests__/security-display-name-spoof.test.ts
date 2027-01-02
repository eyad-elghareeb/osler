import { describe, expect, it } from "vitest";
import worker from "../index";
import { cleanDisplayName, validDisplayName } from "../request-helpers";
import { __setWorkerPlanForTests } from "../worker-plan";

/**
 * Identity text a human reads to decide who/what they are looking at —
 * a student's display name in the admin panel and push detail, a guest
 * presence name, an MCP OAuth client_name on the consent screen, an API
 * token name in the revoke dialog — must not carry the characters that
 * make rendered text read as something it is not: C0/C1 controls
 * (newline/tab inside a name), bidi overrides/isolates (U+202A–202E,
 * U+2066–2069 reverse the visual order), and zero-width/format marks.
 * Plugin labels already strip these (plugin-platform stripInvisibleText);
 * person/client/token names accepted them verbatim on every write door.
 */

const SPOOFS = [
  "Admin\u202Eresu", // RLO: visual order reversed after the override
  "\u2066Osler Support\u2069",
  "Osler\u200B Support", // zero-width space splits the word invisibly
  "Line\nBreak",
  "Tab\tName",
  "Bell\u0007Name",
  "C1\u0085Name",
  "Word\u2060Joiner",
  "Mark\u061CName",
  "Admin\u00ADSupport", // soft hyphen renders as nothing mid-word
  "Admin\u034FSupport", // combining grapheme joiner
  "Admin\u3164Support", // Hangul filler (blank width)
  "Admin\u206ASupport", // deprecated format control
  "Admin\u2800Support", // braille blank
  "Admin\u{1D173}Support", // musical format control
];

describe("validDisplayName", () => {
  it("refuses control, bidi-override and zero-width spellings", () => {
    for (const name of SPOOFS) expect(validDisplayName(name), JSON.stringify(name)).toBe(false);
  });

  it("keeps ordinary Arabic/Latin names, incl. ZWNJ/ZWJ orthography", () => {
    expect(validDisplayName("Eyad Elghareeb")).toBe(true);
    expect(validDisplayName("إياد الغريب")).toBe(true);
    expect(validDisplayName("محمد\u200Cرضا")).toBe(true); // ZWNJ is real orthography
    expect(validDisplayName("Family \u{1F468}\u200D\u{1F469}")).toBe(true); // ZWJ emoji sequence
    expect(validDisplayName("")).toBe(false);
    expect(validDisplayName("   ")).toBe(false);
    expect(validDisplayName("x".repeat(81))).toBe(false);
    expect(validDisplayName(42)).toBe(false);
    // Edge whitespace is trimmed by the storing route, so it is judged
    // trimmed at every door; a control inside the name still refuses.
    expect(validDisplayName("\tEyad\n")).toBe(true);
  });

  it("cleanDisplayName strips the spoofing characters for server-derived names", () => {
    expect(cleanDisplayName("Admin\u202Eresu\n", "Student")).toBe("Adminresu");
    expect(cleanDisplayName("\u202E\u200B", "Student")).toBe("Student");
    expect(cleanDisplayName(null, "Student")).toBe("Student");
    // The 80-char cut never stores half an emoji.
    expect(cleanDisplayName(`${"x".repeat(79)}\u{1F600}`, "Student")).toBe("x".repeat(79));
  });
});

function stubEnv() {
  const db = {
    prepare(sql: string) {
      const statement = {
        bind: () => statement,
        async run() { return { success: true, meta: { changes: 1 } }; },
        async first() {
          if (sql.includes("FROM users WHERE id")) {
            return { id: "u1", username: "spoofuser", display_name: "x", role: "student", cohort_id: "default", email: null, has_password: 1, created_at: 1, updated_at: 1 };
          }
          return null;
        },
        async all() { return { results: [] }; },
      };
      return statement;
    },
    async batch(statements: unknown[]) { return statements.map(() => ({ success: true, meta: { changes: 1 } })); },
  };
  return {
    ALLOWED_ORIGIN: "http://localhost:3000",
    DB: db,
    JWT_SECRET: "test-secret-for-display-name-spoof-suite-0123456789",
    CONTENT: {
      async get() { return null; },
      async put() {},
      async delete() {},
      async list() { return { objects: [], truncated: false }; },
      async head() { return null; },
    },
  } as any;
}

async function call(path: string, body: unknown) {
  __setWorkerPlanForTests(false, 0);
  const request = new Request(`http://localhost:3000${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost:3000" },
    body: JSON.stringify(body),
  });
  const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
  return worker.fetch(request, stubEnv(), ctx);
}

describe("write doors refuse spoofed identity names", () => {
  it("registration refuses a bidi-override display name", async () => {
    const res = await call("/v1/auth/register", {
      username: "spoofuser",
      password: "Password123",
      displayName: "Admin\u202Eresu",
    });
    expect(res.status).toBe(400);
  });

  it("MCP OAuth dynamic registration refuses a bidi-override client_name", async () => {
    const res = await call("/v1/mcp/oauth/register", {
      client_name: "Claude\u202Eevil",
      redirect_uris: ["https://client.example/callback"],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error).toBe("invalid_client_metadata");
  });
});
