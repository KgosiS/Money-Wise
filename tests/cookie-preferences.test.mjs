import test from "node:test";
import assert from "node:assert/strict";
import {
  COOKIE_PREFERENCES_KEY,
  readCookiePreferences,
  writeCookiePreferences,
} from "../cookie-preferences.mjs";

function createStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
  };
}

test("cookie preferences persist necessary-only or all choices without enabling unused categories", () => {
  const storage = createStorage();
  const savedAt = "2026-12-11T12:00:00.000Z";
  const accepted = writeCookiePreferences(storage, "all", savedAt);

  assert.equal(accepted.choice, "all");
  assert.equal(accepted.necessary, true);
  assert.equal(accepted.analytics, false);
  assert.equal(accepted.marketing, false);
  assert.deepEqual(readCookiePreferences(storage), accepted);

  const rejected = writeCookiePreferences(storage, "necessary", savedAt);
  assert.equal(rejected.choice, "necessary");
  assert.equal(readCookiePreferences(storage).choice, "necessary");
  assert.ok(storage.getItem(COOKIE_PREFERENCES_KEY));
});

test("invalid saved preferences and unsupported choices fail closed", () => {
  const storage = createStorage();
  storage.setItem(COOKIE_PREFERENCES_KEY, "{invalid");
  assert.equal(readCookiePreferences(storage), null);
  storage.setItem(COOKIE_PREFERENCES_KEY, JSON.stringify({
    version: 1,
    choice: "all",
    necessary: true,
    analytics: true,
    marketing: false,
    savedAt: "2026-12-11T12:00:00.000Z",
  }));
  assert.equal(readCookiePreferences(storage), null);
  assert.throws(() => writeCookiePreferences(storage, "analytics"), /must be all or necessary/);
});
