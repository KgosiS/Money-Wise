const PAYSTACK_API = "https://api.paystack.co";

function bytesToHex(bytes) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function equalText(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function fromBase64(value) {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

function toBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeTokenEncryptionKey(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(value)) {
    throw new Error("The subscription token encryption key is not configured correctly.");
  }
  const raw = fromBase64(value);
  if (raw.length !== 32) throw new Error("The subscription token encryption key must decode to 32 bytes.");
  return raw;
}

export function hasValidTokenEncryptionKey(value) {
  try {
    decodeTokenEncryptionKey(value);
    return true;
  } catch {
    return false;
  }
}

async function tokenEncryptionKey(env) {
  const raw = decodeTokenEncryptionKey(env.PIPWISE_TOKEN_ENCRYPTION_KEY);
  return await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptProviderToken(token, env) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await tokenEncryptionKey(env);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(token),
  ));
  const packed = new Uint8Array(iv.length + encrypted.length);
  packed.set(iv);
  packed.set(encrypted, iv.length);
  return toBase64(packed);
}

export async function decryptProviderToken(packedValue, env) {
  const packed = fromBase64(packedValue);
  if (packed.length <= 12) throw new Error("The stored subscription token is invalid.");
  const key = await tokenEncryptionKey(env);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: packed.slice(0, 12) },
    key,
    packed.slice(12),
  );
  return new TextDecoder().decode(plaintext);
}

export async function verifyPaystackSignature(rawBody, signature, secret) {
  if (typeof signature !== "string" || !/^[a-f0-9]{128}$/i.test(signature) ||
      typeof secret !== "string" || !secret) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(rawBody),
  ));
  return equalText(bytesToHex(digest), signature.toLowerCase());
}

async function paystackRequest(path, env, options = {}) {
  const endpoint = path.startsWith("/plan/")
    ? "plan lookup"
    : path === "/transaction/initialize"
      ? "checkout initialization"
      : "payment request";
  const response = await fetch(new URL(path, PAYSTACK_API), {
    method: options.method ?? "GET",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}`,
      ...(options.body ? { "content-type": "application/json" } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error(`Paystack ${endpoint} returned an unreadable response (HTTP ${response.status}).`);
  }
  if (!response.ok || result?.status !== true || !result.data) {
    const detail = typeof result?.message === "string"
      ? result.message.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 160)
      : "Unrecognized provider response";
    throw new Error(`Paystack ${endpoint} failed (HTTP ${response.status}): ${detail}`);
  }
  return result.data;
}

export async function verifyPaystackPlan(planCode, expected, env) {
  if (typeof planCode !== "string" || !planCode) {
    throw new Error("The payment plan is not configured.");
  }
  const plan = await paystackRequest(`/plan/${encodeURIComponent(planCode)}`, env);
  const intervalMatches = expected.intervalMonths === 1
    ? plan.interval === "monthly"
    : expected.intervalMonths === 12 && plan.interval === "annually";
  if (plan.plan_code !== planCode || Number(plan.amount) !== expected.amountMinor ||
      plan.currency !== "ZAR" || !intervalMatches) {
    throw new Error("The configured payment plan does not match the published ZAR price or interval.");
  }
  return plan;
}

export async function initializePaystackCheckout({
  email,
  planCode,
  reference,
  callbackUrl,
  metadata,
}, env) {
  const result = await paystackRequest("/transaction/initialize", env, {
    method: "POST",
    body: {
      email,
      reference,
      plan: planCode,
      currency: "ZAR",
      callback_url: callbackUrl,
      metadata: JSON.stringify(metadata),
    },
  });
  const checkoutUrl = new URL(result.authorization_url);
  if (checkoutUrl.protocol !== "https:" || checkoutUrl.hostname !== "checkout.paystack.com") {
    throw new Error("The payment provider returned an unexpected checkout URL.");
  }
  return { checkoutUrl: checkoutUrl.href };
}

export async function verifyPaystackTransaction(reference, env) {
  return await paystackRequest(`/transaction/verify/${encodeURIComponent(reference)}`, env);
}

export async function togglePaystackSubscription(enabled, code, token, env) {
  return await paystackRequest(`/subscription/${enabled ? "enable" : "disable"}`, env, {
    method: "POST",
    body: { code, token },
  });
}
