export const COOKIE_PREFERENCES_KEY = "pipwise-cookie-preferences";

function isValidPreferences(value) {
  return value?.version === 1 &&
    ["all", "necessary"].includes(value.choice) &&
    value.necessary === true &&
    value.analytics === false &&
    value.marketing === false &&
    typeof value.savedAt === "string";
}

export function readCookiePreferences(storage) {
  const raw = storage.getItem(COOKIE_PREFERENCES_KEY);
  if (!raw) return null;
  try {
    const preferences = JSON.parse(raw);
    return isValidPreferences(preferences) ? preferences : null;
  } catch {
    return null;
  }
}

export function writeCookiePreferences(storage, choice, savedAt = new Date().toISOString()) {
  if (!["all", "necessary"].includes(choice)) {
    throw new TypeError("Cookie preference choice must be all or necessary.");
  }
  const preferences = {
    version: 1,
    choice,
    necessary: true,
    analytics: false,
    marketing: false,
    savedAt,
  };
  storage.setItem(COOKIE_PREFERENCES_KEY, JSON.stringify(preferences));
  return preferences;
}
