// Validates plugin.json and mcp.json against the Agent Plugins 1.0.0 schemas (draft 2020-12).
// Needs ajv (dev-only, not a runtime dependency). Point AJV_MODULE at an ajv install if it is not resolvable.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
const rootDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
let Ajv2020;
for (const spec of [process.env.AJV_MODULE, "ajv/dist/2020"].filter(Boolean)) {
  try { const m = await import(spec.startsWith("/") ? pathToFileURL(spec).href : spec); Ajv2020 = m.default?.default ?? m.default; break; } catch {}
}
if (!Ajv2020) { try { const m = require("ajv/dist/2020"); Ajv2020 = m.default ?? m; } catch {} }
if (!Ajv2020) { console.error("ajv not found; set AJV_MODULE to an ajv/dist/2020.js path"); process.exit(2); }
const schemaDir = fs.existsSync(path.join(rootDir, ".schemas")) ? path.join(rootDir, ".schemas") : null;
let fail = 0;
for (const [file, schema] of [["plugin.json", "plugin.schema.json"], ["mcp.json", "mcp.schema.json"]]) {
  const schemaPath = schemaDir ? path.join(schemaDir, schema) : path.join(rootDir, schema);
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const validate = ajv.compile(JSON.parse(fs.readFileSync(schemaPath, "utf8")));
  const ok = validate(JSON.parse(fs.readFileSync(path.join(rootDir, file), "utf8")));
  console.log((ok ? "PASS" : "FAIL") + " " + file + " vs Agent Plugins 1.0.0 " + schema + (ok ? "" : " :: " + JSON.stringify(validate.errors)));
  if (!ok) fail++;
}
process.exit(fail ? 1 : 0);
