import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isCareersKey, keyHasScope } from "../src/lib/api-scopes";
import { isCrossOrigin } from "../src/server/public-api/cors";
import { applicationStatus, internationalPhone, jobStatus, toJobOpening } from "../src/lib/batch-careers";

const batch = {
  id: "b1",
  name: "Flutter",
  createdAt: "2026-12-01T00:00:00.000Z",
  settings: { roleDescription: "Flutter developer", aiTone: "FRIENDLY", careers: { published: true, skills: ["Flutter"] } },
};

describe("careers batches", () => {
  it("needs a country code, or adds the batch default to a 10-digit number", () => {
    assert.equal(internationalPhone("+91 98765 43210"), "+919876543210");
    assert.equal(internationalPhone("9876543210", "+91"), "+919876543210");
    assert.equal(internationalPhone("9876543210"), null);
    assert.equal(internationalPhone("abc", "+91"), null);
  });

  it("closes a job manually or after its last date", () => {
    const now = Date.parse("2026-12-30T00:00:00Z");
    assert.equal(jobStatus({}, now), "open");
    assert.equal(jobStatus({ closed: true }, now), "closed");
    assert.equal(jobStatus({ closesAt: "2026-12-29T00:00:00Z" }, now), "expired");
    assert.equal(jobStatus({ closesAt: "2027-01-01T00:00:00Z" }, now), "open");
  });

  it("exposes job details only, not interview settings", () => {
    const opening = toJobOpening(batch, "https://x.test");
    assert.equal(opening.job_title, "Flutter");
    assert.equal(opening.role, "Flutter developer");
    assert.equal(opening.apply_url, "https://x.test/api/v1/batches/b1/candidates");
    assert.equal("aiTone" in opening, false);
  });

  it("reports completed once the session is over", () => {
    assert.equal(applicationStatus("PROCESSING"), "received");
    assert.equal(applicationStatus("WHATSAPP_SENT"), "whatsapp_sent");
    assert.equal(applicationStatus("WHATSAPP_SENT", "COMPLETED"), "completed");
  });
});

describe("careers page browser access", () => {
  const from = (origin: string) =>
    new Request("https://app.example.test/api/v1/batches", { headers: { origin, host: "app.example.test" } });

  it("treats only other websites as cross-origin", () => {
    assert.equal(isCrossOrigin(from("http://localhost:4200")), true);
    assert.equal(isCrossOrigin(from("https://app.example.test")), false);
  });

  it("allows only the careers key in a browser", () => {
    assert.equal(isCareersKey(["batches:read", "applications:write"]), true);
    assert.equal(isCareersKey(["batches:read", "applications:write", "applications:read"]), false);
    assert.equal(isCareersKey(["*"]), false);
  });

  it("never lets a careers key read applicants", () => {
    assert.equal(keyHasScope(["batches:read", "applications:write"], "applications:read"), false);
    assert.equal(keyHasScope(["batches:read", "applications:write"], "applications:write"), true);
    assert.equal(keyHasScope(["applications:write"], "applications:read"), true);
  });
});
