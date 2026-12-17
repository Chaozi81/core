// Test-only module resolution hook: maps pi host packages to the globally installed pi.
// Needed because core has no node_modules; pi itself loads extensions through jiti with these aliases.
import { registerHooks } from "node:module";
import { execSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const root = process.env.PI_NODE_MODULES ?? execSync("npm root -g", { encoding: "utf8" }).trim();
const pkg = join(root, "@earendil-works/pi-coding-agent");
const map = {
  "@earendil-works/pi-coding-agent": join(pkg, "dist/index.js"),
  "@earendil-works/pi-tui": join(pkg, "node_modules/@earendil-works/pi-tui/dist/index.js"),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (map[specifier]) return { url: pathToFileURL(map[specifier]).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
