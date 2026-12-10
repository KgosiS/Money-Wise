import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root));

test("private app metadata and public social preview are configured", async () => {
  const html = (await read("index.html")).toString();
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<title>PIPWISE \| Private GBP\/USD Forex Research &amp; Analysis<\/title>/);
  assert.match(html, /<meta name="robots" content="noindex, nofollow/);
  assert.match(html, /<meta name="color-scheme" content="dark">/);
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
  assert.equal(manifest.theme_color, "#0a101c");
  assert.deepEqual(manifest.icons.map(({ sizes }) => sizes), ["192x192", "512x512"]);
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
