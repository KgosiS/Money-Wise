import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.mjs";

const env = {
  DB: {
    prepare() {
      throw new Error("Unauthenticated requests must not access the database.");
    },
  },
};

test("private API data routes reject requests without a session", async () => {
  for (const path of ["/api/auth/me", "/api/market", "/api/settings", "/api/reports", "/api/trades", "/api/news"]) {
    const response = await worker.fetch(new Request(`https://pipwise.example${path}`), env);
    assert.equal(response.status, 401, path);
    assert.equal((await response.json()).error, "Authentication required.", path);
    assert.equal(response.headers.get("cache-control"), "no-store", path);
  }
});

test("API responses include security headers", async () => {
  const response = await worker.fetch(new Request("https://pipwise.example/api/auth/me"), env);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.match(response.headers.get("content-security-policy"), /default-src 'self'/);
});

test("account setup rejects requests without a same-origin browser request", async () => {
  const response = await worker.fetch(new Request("https://pipwise.example/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  }), env);
  assert.equal(response.status, 403);
});

test("malformed login payloads are rejected before database access", async () => {
  const response = await worker.fetch(new Request("https://pipwise.example/api/auth/login", {
    method: "POST",
    headers: {
      origin: "https://pipwise.example",
      "content-type": "application/json",
    },
    body: "null",
  }), env);
  assert.equal(response.status, 400);
});
