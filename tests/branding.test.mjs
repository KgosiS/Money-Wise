import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root));

test("private app metadata and public social preview are configured", async () => {
  const html = (await read("index.html")).toString();
  const script = (await read("script.js")).toString();
  const cookiePreferences = (await read("cookie-preferences.mjs")).toString();
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => id);
  assert.equal(new Set(ids).size, ids.length, "HTML ids should be unique");
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<title>PIPWISE \| GBP\/USD Research &amp; Risk Planning<\/title>/);
  assert.match(html, /<meta name="robots" content="noindex, nofollow/);
  assert.match(html, /<meta name="color-scheme" content="light">/);
  assert.match(html, /<meta name="theme-color" content="#F6F8FB">/);
  assert.match(html, /id="cookie-accept-button"[^>]*>Accept all cookies<\/button>/);
  assert.match(html, /id="cookie-reject-button"[^>]*>Reject optional<\/button>/);
  assert.match(html, /id="cookie-preferences-button"[^>]*>Cookie preferences<\/button>/);
  assert.match(html, /No analytics or marketing cookies are currently used/);
  assert.match(html, /id="cookie-preferences-app-button"[^>]*>Cookie preferences<\/button>/);
  assert.match(script, /writeCookiePreferences\(localStorage, choice\)/);
  assert.match(cookiePreferences, /analytics: false/);
  assert.match(cookiePreferences, /marketing: false/);
  assert.doesNotMatch(html, /<script\b[^>]*src="https?:\/\//i);
  const description = html.match(/<meta name="description" content="([^"]+)">/)?.[1];
  assert.ok(description && description.length <= 160, "search description should be concise");
  for (const property of ["og:type", "og:site_name", "og:title", "og:description", "og:url", "og:image", "og:image:alt", "og:locale"]) {
    assert.ok(html.includes(`<meta property="${property}"`), `missing ${property}`);
  }
  for (const name of ["twitter:card", "twitter:title", "twitter:description", "twitter:image", "twitter:image:alt"]) {
    assert.ok(html.includes(`<meta name="${name}"`), `missing ${name}`);
  }
  assert.match(html, /https:\/\/money-wise\.sebakokgosi\.workers\.dev\/assets\/pipwise-social-preview\.png/);
  for (const icon of ["favicon.ico", "favicon.svg", "favicon-16x16.png", "favicon-32x32.png", "apple-touch-icon.png"]) {
    assert.ok(html.includes(`href="/${icon}"`), `missing ${icon} link`);
  }
  assert.match(html, /<link rel="manifest" href="\/site\.webmanifest">/);

  const manifest = JSON.parse((await read("site.webmanifest")).toString());
  assert.equal(manifest.name, "PIPWISE");
  assert.equal(manifest.theme_color, "#F6F8FB");
  assert.equal(manifest.background_color, "#F6F8FB");
  assert.deepEqual(manifest.icons.map(({ sizes }) => sizes), ["192x192", "512x512"]);
});

test("mobile navigation exposes unique primary routes and follows browser history", async () => {
  const html = (await read("index.html")).toString();
  const script = (await read("script.js")).toString();
  const styles = (await read("styles.css")).toString();
  const sidebar = html.match(/<nav class="primary-nav"[\s\S]*?<\/nav>/)?.[0];
  assert.ok(sidebar, "sidebar navigation should be present");
  assert.equal((sidebar.match(/class="nav-icon"/g) ?? []).length, 7);
  assert.doesNotMatch(sidebar, /<span class="nav-icon">\d+/);
  assert.match(html, /id="menu-button"[^>]*><svg/);
  assert.match(html, /id="refresh-button"[^>]*aria-label="Refresh market data"[^>]*>[\s\S]*class="refresh-glyph" viewBox[\s\S]*<span>Refresh<\/span>/);
  const nav = html.match(/<nav id="mobile-bottom-navigation"[\s\S]*?<\/nav>/)?.[0];
  assert.ok(nav, "mobile navigation should be present");
  const routes = [...nav.matchAll(/data-page="([^"]+)"/g)].map(([, page]) => page);
  assert.deepEqual(routes, ["dashboard", "analysis", "chart", "calculator", "journal"]);
  assert.equal(new Set(routes).size, routes.length, "mobile routes should not be duplicated");
  assert.match(nav, /id="mobile-nav-more"[^>]*aria-controls="sidebar"/);
  for (const page of routes) assert.ok(html.includes(`id="page-${page}"`), `missing page ${page}`);
  for (const page of ["history", "billing", "settings", "admin"]) {
    assert.match(html, new RegExp(`class="[^"]*mobile-secondary-route[^"]*" data-page="${page}"`));
    assert.ok(html.includes(`id="page-${page}"`), `missing secondary page ${page}`);
  }
  assert.match(script, /history\.pushState\(\{ page \}, "", routeHash\)/);
  assert.match(script, /addEventListener\("hashchange"/);
  assert.match(styles, /mobile-nav-indicator/);
  assert.match(styles, /min-width: 44px;/);
  assert.match(styles, /mobile-nav-link:focus-visible/);
  assert.match(styles, /env\(safe-area-inset-bottom\)/);
  assert.match(styles, /prefers-reduced-motion: reduce/);
  assert.match(styles, /\.mobile-bottom-navigation \{ display: none; \}/);
  assert.match(styles, /\.topbar \{ min-height: 0; flex-wrap: wrap;/);
  assert.match(styles, /\.market-pill \{ min-width: 0; max-width: none; flex: 1 1 auto;/);
  assert.match(styles, /\.stream-status\.connected \{ background:/);
  assert.match(styles, /\.button-quiet \{ width: auto; min-width: 88px; height: 32px; overflow: visible; flex: 0 0 auto; padding: 0 10px; font-size: 12px;/);
  assert.match(styles, /\.account-mini \{ display: flex; min-height: 67px;/);
  assert.match(styles, /\.account-signout \{[\s\S]*white-space: nowrap;/);
  assert.match(script, /\$\("\.market-pill"\)\.setAttribute\("aria-label", `Market session: \$\{sessionLabel\}`\)/);
  assert.match(script, /status\.setAttribute\("aria-label", text\)/);
});

test("favicon and public social preview assets have their declared formats and dimensions", async () => {
  const dimensions = [
    ["favicon-16x16.png", 16, 16],
    ["favicon-32x32.png", 32, 32],
    ["apple-touch-icon.png", 180, 180],
    ["android-chrome-192x192.png", 192, 192],
    ["android-chrome-512x512.png", 512, 512],
    ["assets/pipwise-social-preview.png", 1200, 630],
  ];
  for (const [path, width, height] of dimensions) {
    const png = await read(path);
    assert.equal(png.toString("hex", 0, 8), "89504e470d0a1a0a", path);
    assert.equal(png.readUInt32BE(16), width, path);
    assert.equal(png.readUInt32BE(20), height, path);
  }

  const ico = await read("favicon.ico");
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 2);
});
