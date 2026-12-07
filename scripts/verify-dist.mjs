import { access, readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";

const dist = path.resolve("dist");
const errors = [];
const criticalFont = JSON.parse(await readFile("src/data/wenkai-ui-font.json", "utf8"));
const criticalFontBytes = await readFile(path.join(dist, criticalFont.url));
const fontHash = createHash("sha256").update(criticalFontBytes).digest("hex").slice(0, 12);
if (criticalFontBytes.length !== criticalFont.bytes || !criticalFont.url.endsWith(`ui-${fontHash}.woff2`)) {
  errors.push("critical font does not match its content-hashed manifest");
}

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map((entry) => {
    const target = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(target) : [target];
  }));
  return files.flat();
}

for (const required of [
  "index.html",
  "404.html",
  "search/index.html",
  "admin/index.html",
  "rss.xml",
  "sitemap.xml",
  "robots.txt",
  "pagefind/pagefind.js",
  "data/daily-quote.json",
  "favicon-32.png",
  "apple-touch-icon.png",
  "duck-resting.webp",
  "og.jpg",
]) {
  try {
    await access(path.join(dist, required));
  } catch {
    errors.push(`missing output: ${required}`);
  }
}

const files = await walk(dist);
const htmlFiles = files.filter((file) => file.endsWith(".html"));
const canonicals = new Map();

function internalTarget(href) {
  if (!href.startsWith("/") || href.startsWith("//")) return null;
  const pathname = href.split(/[?#]/u)[0];
  if (pathname === "/") return path.join(dist, "index.html");
  if (path.extname(pathname)) return path.join(dist, pathname);
  return path.join(dist, pathname, "index.html");
}

for (const file of htmlFiles) {
  const html = await readFile(file, "utf8");
  const relativeFile = path.relative(dist, file);
  const documentEnd = html.lastIndexOf("</html>");
  if (documentEnd < 0) {
    errors.push(`${relativeFile} has no closing html element`);
  } else if (html.slice(documentEnd + "</html>".length).trim()) {
    errors.push(`${relativeFile} has content after the closing html element`);
  }
  const fontPreloads = (html.match(/<link\b[^>]*>/gu) ?? []).filter(tag => /\brel="preload"/u.test(tag) && /\bas="font"/u.test(tag));
  if (!fontPreloads.some(tag => tag.includes(`href="${criticalFont.url}"`) && /\bcrossorigin(?:=|\s|>)/u.test(tag))) {
    errors.push(`${relativeFile} is missing its shared critical font preload`);
  }
  const h1Count = (html.match(/<h1(?:\s|>)/gu) ?? []).length;
  if (h1Count !== 1) errors.push(`${relativeFile} has ${h1Count} h1 elements`);
  for (const imageTag of html.match(/<img\b[^>]*>/gu) ?? []) {
    if (!/\salt="[^"]*"/u.test(imageTag)) errors.push(`${relativeFile} has an image without alt text`);
  }
  for (const canvasTag of html.match(/<canvas\b[^>]*>/gu) ?? []) {
    if (!/\saria-hidden="true"/u.test(canvasTag)) errors.push(`${relativeFile} has a non-hidden decorative canvas`);
  }
  const inlineScriptBytes = (html.match(/<script\s+type="module">([\s\S]*?)<\/script>/gu) ?? [])
    .reduce((total, script) => total + Buffer.byteLength(script), 0);
  if (inlineScriptBytes > 30_000) errors.push(`${relativeFile} has ${inlineScriptBytes} bytes of inline module JavaScript`);
  if (relativeFile !== "index.html" && html.includes("home-canvas")) errors.push(`${relativeFile} loads the home canvas`);
  if (relativeFile === "404.html" && !html.includes('name="robots" content="noindex, nofollow"')) errors.push("404.html is indexable");
  if (relativeFile === "admin/index.html") {
    if (!html.includes('name="robots" content="noindex, nofollow"')) errors.push("admin is indexable");
    if (!html.includes('http-equiv="Content-Security-Policy"')) errors.push("admin has no content security policy");
    if (html.includes("data-pagefind-body")) errors.push("admin is included in the article search body");
  }
  const canonicalMatches = [...html.matchAll(/<link\s+rel="canonical"\s+href="([^"]+)"/gu)];
  if (canonicalMatches.length !== 1) {
    errors.push(`${relativeFile} has ${canonicalMatches.length} canonical links`);
  } else {
    const canonical = canonicalMatches[0][1];
    if (!canonical.startsWith("https://y4ho0.github.io/")) errors.push(`non-absolute canonical: ${canonical}`);
    if (canonicals.has(canonical)) errors.push(`duplicate canonical: ${canonical}`);
    canonicals.set(canonical, file);
  }

  const links = [...html.matchAll(/(?:href|src)="([^"]+)"/gu)].map((match) => match[1]);
  for (const link of links) {
    const target = internalTarget(link);
    if (!target) continue;
    try {
      await access(target);
    } catch {
      errors.push(`${relativeFile} links to missing ${link}`);
    }
  }
}

const sitemap = await readFile(path.join(dist, "sitemap.xml"), "utf8");
if (!sitemap.includes("<urlset") || sitemap.includes("sitemapindex")) errors.push("sitemap.xml is not a single URL set");
if (sitemap.includes("/404")) errors.push("sitemap.xml includes the 404 page");
if (sitemap.includes("/admin/")) errors.push("sitemap.xml includes the admin page");

const rss = await readFile(path.join(dist, "rss.xml"), "utf8");
if (!rss.includes("<rss") || !rss.includes("<channel>")) errors.push("rss.xml is invalid");

const quote = JSON.parse(await readFile(path.join(dist, "data/daily-quote.json"), "utf8"));
const quoteFields = ["version", "date", "text", "author", "source", "language", "category", "provider", "providerUrl", "fetchedAt", "status", "history"];
if (quoteFields.some((field) => !(field in quote))) errors.push("daily-quote.json is missing required fields");
if (!/^\d{4}-\d{2}-\d{2}$/u.test(quote.date) || !["fresh", "fallback", "hidden"].includes(quote.status)) errors.push("daily-quote.json has invalid state");
if (quote.status === "hidden" ? quote.text !== "" : !quote.text) errors.push("daily-quote.json text does not match its state");
if (/[<>]/u.test(quote.text) || !Array.isArray(quote.history) || quote.history.length > 30) errors.push("daily-quote.json failed text or history validation");

if (quote.text) {
  if (rss.includes(quote.text)) errors.push("daily quote leaked into RSS");
  const pagefindFiles = files.filter((file) => file.includes(`${path.sep}pagefind${path.sep}`));
  for (const file of pagefindFiles) {
    const contents = await readFile(file);
    if (contents.includes(Buffer.from(quote.text))) errors.push(`daily quote leaked into Pagefind: ${path.relative(dist, file)}`);
  }
}

const robots = await readFile(path.join(dist, "robots.txt"), "utf8");
if (!robots.includes("https://y4ho0.github.io/sitemap.xml")) errors.push("robots.txt has no absolute sitemap URL");

function luminance(hex) {
  const channels = [1, 3, 5]
    .map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255)
    .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(foreground, background) {
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

const tokensCss = await readFile(path.resolve("src/styles/tokens.css"), "utf8");

function parseThemeTokens(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const blockMatch = tokensCss.match(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`, "u"));
  if (!blockMatch) return {};
  const raw = {};
  for (const [, name, value] of blockMatch[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gu)) {
    raw[name] = value.trim();
  }
  const resolveToken = (name, depth = 0) => {
    const value = raw[name];
    if (!value || depth > 5) return value;
    const ref = value.match(/^var\((--[a-z0-9-]+)\)$/u);
    return ref ? resolveToken(ref[1], depth + 1) : value;
  };
  return Object.fromEntries(Object.keys(raw).map((name) => [name, resolveToken(name)]));
}

const lightTokens = parseThemeTokens(":root");
const darkTokens = parseThemeTokens(':root[data-theme="dark"]');

for (const [label, foreground, background] of [
  ["light text", lightTokens["--color-text"], lightTokens["--color-background"]],
  ["light muted text", lightTokens["--color-muted-readable"], lightTokens["--color-background"]],
  ["light action", lightTokens["--color-action"], lightTokens["--color-background"]],
  ["light secondary text on surface", lightTokens["--color-secondary-text"], lightTokens["--color-surface"]],
  ["light action on raised surface", lightTokens["--color-action"], lightTokens["--color-surface-raised"]],
  ["dark text", darkTokens["--color-text"], darkTokens["--color-background"]],
  ["dark muted text", darkTokens["--color-muted-readable"], darkTokens["--color-background"]],
  ["dark action", darkTokens["--color-action"], darkTokens["--color-background"]],
  ["dark secondary text on surface", darkTokens["--color-secondary-text"], darkTokens["--color-surface"]],
  ["dark action on raised surface", darkTokens["--color-action"], darkTokens["--color-surface-raised"]],
]) {
  if (!foreground || !background || !/^#[0-9a-f]{6}$/iu.test(foreground) || !/^#[0-9a-f]{6}$/iu.test(background)) {
    errors.push(`${label} has missing or non-hex token value (${foreground} on ${background})`);
    continue;
  }
  const ratio = contrast(foreground, background);
  if (ratio < 4.5) errors.push(`${label} contrast is ${ratio.toFixed(2)}:1`);
}

if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exit(1);
}

console.log(`Distribution valid: ${htmlFiles.length} HTML pages, ${canonicals.size} unique canonical URLs.`);
