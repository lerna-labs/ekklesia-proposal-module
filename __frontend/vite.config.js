import adapter from "@sveltejs/adapter-static";
import tailwindcss from "@tailwindcss/vite";
import { sveltekit } from "@sveltejs/kit/vite";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { defineConfig } from "vite";
import { versionDocument } from "./versionDocument.js";

// Note: the __SITE_URL__ placeholders in src/app.html are substituted on the
// emitted build output by scripts/site-url-meta.mjs (postbuild). SvelteKit
// does not support Vite's transformIndexHtml for app.html, so a plugin hook
// never reaches the prerendered shell (ekklesia-docs#101).

// Get the directory where this config file is located
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const staticDir = path.join(__dirname, "static");

// Get version from package.json
let appVersion = "0.0.0";
try {
  const packageJson = JSON.parse(fs.readFileSync("./package.json", "utf8"));
  appVersion = packageJson.version || appVersion;
} catch (err) {
  if (err) console.warn("Could not read package.json, using default version:", appVersion);
}

// Ensure the static directory exists
if (!fs.existsSync(staticDir)) {
  fs.mkdirSync(staticDir, { recursive: true });
}

// Write version.json to the static directory: exactly { version, gitSha,
// buildTime }. Release builds pass the build commit as GIT_SHA; local builds
// carry a null gitSha.
const versionDoc = versionDocument({ version: appVersion, gitSha: process.env.GIT_SHA });
fs.writeFileSync(path.join(staticDir, "version.json"), JSON.stringify(versionDoc, null, 2));

console.log(`Created version.json with version ${appVersion} and gitSha ${versionDoc.gitSha}`);

export default defineConfig(() => ({
  plugins: [
    tailwindcss(),
    sveltekit({
      preprocess: vitePreprocess(),

      // Using adapter-static since we're serving the app as static files from Express
      adapter: adapter({
        // Build output location
        pages: "../public",
        assets: "../public",
        fallback: "index.html",
      }),
    }),
    // SvelteKit 3 sets build.cssMinify to true, so re-apply esbuild after its config hook.
    // lightningcss rejects nested @keyframes from a dependency; esbuild minify needs the esbuild devDependency.
    {
      name: "css-minify-esbuild",
      enforce: "post",
      config: () => ({ build: { cssMinify: "esbuild" } }),
    },
  ],
}));
