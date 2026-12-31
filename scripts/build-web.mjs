// Builds the public-view web version for GitHub Pages from the app source, without changing it.
// Usage: node scripts/build-web.mjs [output directory, default _site]
// The page gets web/desk-web.js in place of the preload bridge, and a Content Security Policy that lets
// it read api.github.com and nothing else. Each edit to index.html must apply exactly once, so a change
// to the app's HTML fails the build instead of shipping a page with the token form or a closed CSP.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = path.join(root, "Activity Desk.app/Contents/Resources/app");
const web = path.join(root, "web");
const out = path.resolve(process.argv[2] || path.join(root, "_site"));

const COPY = [
  [app, ["insights.js", "notes.js", "public-rules.js", "renderer.js", "styles.css"]],
  [web, ["desk-web.js", "web.css"]],
];

const EDITS = [
  ["connect-src 'none'", "connect-src https://api.github.com"],
  ['<link rel="stylesheet" href="styles.css">', '<link rel="stylesheet" href="styles.css">\n  <link rel="stylesheet" href="web.css">'],
  ['<script src="renderer.js"></script>', '<script src="public-rules.js"></script>\n  <script src="desk-web.js"></script>\n  <script src="renderer.js"></script>'],
  ['<p class="msg" id="signin-error" role="alert"></p>',
    '<p class="small muted web-note">This web version shows public activity only and keeps no token. The Activity Desk app for macOS adds the token views.</p>\n      <p class="msg" id="signin-error" role="alert"></p>'],
];

let html = fs.readFileSync(path.join(app, "index.html"), "utf8");
for (const [from, to] of EDITS) {
  const found = html.split(from).length - 1;
  if (found !== 1) throw new Error(`index.html: expected one "${from}", found ${found}.`);
  html = html.replace(from, () => to);
}
if (!html.includes("script-src 'self';")) throw new Error("index.html: the Content Security Policy no longer limits scripts to the page's own files.");

// The output directory is deleted first, so it must not hold the source.
if (out === root || root.startsWith(out + path.sep) || [app, web].some((dir) => dir === out || dir.startsWith(out + path.sep))) {
  throw new Error(`Refusing to replace ${out}, which holds the source.`);
}
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "index.html"), html);
for (const [dir, files] of COPY) for (const file of files) fs.copyFileSync(path.join(dir, file), path.join(out, file));
// Serve the files as they are, without Jekyll.
fs.writeFileSync(path.join(out, ".nojekyll"), "");
console.log(`Built the public web view in ${out}`);
