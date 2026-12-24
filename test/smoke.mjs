// Live stdio MCP smoke test against the real CMS NPPES NPI Registry API v2.1.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./mcp-client.mjs";
const here = path.dirname(fileURLToPath(import.meta.url));
const server = process.argv[2] || path.join(here, "..", "server.mjs");
const s = startServer(server);
let fails = 0;
const check = (label, cond, detail = "") => { console.log((cond ? "PASS " : "FAIL ") + label + (detail ? " :: " + detail : "")); if (!cond) fails++; };
const brief = (p) => `${p.npi} | ${p.enumerationType} | ${p.name} | ${p.primaryTaxonomy?.description} | ${p.practiceLocation?.city}, ${p.practiceLocation?.state} ${p.practiceLocation?.postalCode} | ${p.registryUrl}`;

const init = await s.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
check("initialize", init.result?.serverInfo?.name === "cms-npi-registry", JSON.stringify(init.result));
s.notify("notifications/initialized", {});
const list = await s.request("tools/list", {});
const names = list.result.tools.map((t) => t.name);
check("tools/list", ["npi_search_providers", "npi_get_provider"].every((n) => names.includes(n)) && names.length === 2, names.join(", "));

// 1. NPI-1 individual clinicians in Georgia
let t0 = Date.now();
const a = await s.call("npi_search_providers", { enumerationType: "NPI-1", taxonomyDescription: "Neurology", state: "GA", limit: 5 });
const ap = a.data?.providers || [];
check("search NPI-1 Neurology in GA", !a.isError && ap.length === 5 && ap.every((p) => p.enumerationType === "NPI-1" && p.kind === "individual"),
  (Date.now() - t0) + " ms; state sent=" + a.data?.query?.state);
for (const p of ap) console.log("   " + brief(p));

// 2. NPI-2 organizations / clinics
t0 = Date.now();
const b = await s.call("npi_search_providers", { enumerationType: "organization", taxonomyDescription: "Physical Therapy", city: "Atlanta", state: "GA", limit: 5 });
const bp = b.data?.providers || [];
check("search NPI-2 Physical Therapy clinics in Atlanta, GA", !b.isError && bp.length > 0 && bp.every((p) => p.enumerationType === "NPI-2" && p.kind === "organization" && p.organizationName),
  (Date.now() - t0) + " ms");
for (const p of bp) console.log("   " + brief(p));

// 3. ZIP search, both types, prefix wildcard
const z = await s.call("npi_search_providers", { taxonomyDescription: "Chiropractor", postalCode: "30076", limit: 10 });
const zp = z.data?.providers || [];
check("search Chiropractor ZIP 30076 (both types)", !z.isError && zp.length > 0 && zp.every((p) => [p.practiceLocation, p.mailingAddress, ...p.additionalPracticeLocations].some((ad) => ad?.postalCode?.startsWith("30076"))),
  "types=" + [...new Set(zp.map((p) => p.enumerationType))].join(",") + " n=" + zp.length);

// 4. Exact NPI lookup on a real NPI returned by search
const target = ap[0]?.npi;
t0 = Date.now();
const g = await s.call("npi_get_provider", { npi: target });
const gp = g.data?.provider;
check("npi_get_provider " + target, !g.isError && g.data?.found === true && gp?.npi === target && gp?.registryUrl === "https://npiregistry.cms.hhs.gov/provider-view/" + target && Array.isArray(gp?.taxonomies) && gp.taxonomies.length > 0 && gp.practiceLocation,
  (Date.now() - t0) + " ms; " + (gp ? brief(gp) : g.text));
console.log("   detail:", JSON.stringify({ credential: gp?.credential, status: gp?.status, enumerationDate: gp?.enumerationDate, lastUpdated: gp?.lastUpdated, taxonomies: gp?.taxonomies, practicePhone: gp?.practiceLocation?.phone, mailing: gp?.mailingAddress?.city, additional: gp?.additionalPracticeLocations?.length }));

const o = await s.call("npi_get_provider", { npi: "1265828628" });
const op = o.data?.provider;
check("npi_get_provider NPI-2 organization 1265828628", !o.isError && op?.kind === "organization" && op?.organizationName && op?.authorizedOfficial?.name && op?.primaryTaxonomy?.license,
  op ? brief(op) + " | official=" + op.authorizedOfficial?.name + " | license=" + op.primaryTaxonomy?.license + " " + op.primaryTaxonomy?.state : o.text);

// 5. Pagination
const p1 = await s.call("npi_search_providers", { enumerationType: "NPI-1", taxonomyDescription: "Dentist", state: "GA", limit: 3, skip: 0 });
const p2 = await s.call("npi_search_providers", { enumerationType: "NPI-1", taxonomyDescription: "Dentist", state: "GA", limit: 3, skip: p1.data?.nextSkip ?? 3 });
const ids1 = (p1.data?.providers || []).map((p) => p.npi), ids2 = (p2.data?.providers || []).map((p) => p.npi);
check("pagination skip/nextSkip returns a different page", p1.data?.nextSkip === 3 && ids1.length === 3 && ids2.length === 3 && !ids2.some((x) => ids1.includes(x)), ids1.join(",") + " -> " + ids2.join(","));

// 6. Not found
const nf = await s.call("npi_get_provider", { npi: "9999999995" });
check("valid-format unknown NPI -> found:false", !nf.isError && nf.data?.found === false, JSON.stringify(nf.data ?? nf.text));

// 7. Validation / error edge cases
const errs = [
  ["NPI too short", "npi_get_provider", { npi: "12345" }, /10 digits/],
  ["NPI bad check digit", "npi_get_provider", { npi: "1234567890" }, /check-digit/],
  ["NPI missing", "npi_get_provider", {}, /required/],
  ["state alone", "npi_search_providers", { state: "GA" }, /at least one/],
  ["no criteria", "npi_search_providers", {}, /at least one/],
  ["limit 201", "npi_search_providers", { state: "GA", lastName: "smith", limit: 201 }, /between 1 and 200/],
  ["limit 0", "npi_search_providers", { state: "GA", lastName: "smith", limit: 0 }, /between 1 and 200/],
  ["skip 1001", "npi_search_providers", { state: "GA", lastName: "smith", skip: 1001 }, /between 0 and 1000/],
  ["bad enumerationType", "npi_search_providers", { enumerationType: "NPI-3", lastName: "smith" }, /enumerationType/],
  ["bad state", "npi_search_providers", { state: "ZZ", lastName: "smith" }, /state must be/],
  ["bad postalCode", "npi_search_providers", { postalCode: "3" }, /postalCode/],
  ["bad addressPurpose", "npi_search_providers", { addressPurpose: "HOME", postalCode: "30076" }, /addressPurpose/],
  ["wildcard too short", "npi_search_providers", { lastName: "s*" }, /2 leading/],
  ["organizationName with NPI-1", "npi_search_providers", { enumerationType: "NPI-1", organizationName: "clinic" }, /organizationName applies/],
  ["unknown argument", "npi_search_providers", { lastName: "smith", foo: 1 }, /Unknown argument/],
  ["unknown tool", null, null, null],
];
for (const [label, tool, args, re] of errs) {
  if (!tool) continue;
  const r = await s.call(tool, args);
  check("reject: " + label, r.isError === true && re.test(r.text || ""), r.text);
}
const ut = await s.request("tools/call", { name: "npi_nope", arguments: {} });
check("reject: unknown tool -> JSON-RPC error", ut.error?.code === -32602, JSON.stringify(ut.error));

// 8. Upstream NPPES error relayed with hint
const tx = await s.call("npi_search_providers", { taxonomyDescription: "Neurologist", state: "GA" });
check("NPPES 'Neurologist' taxonomy error relayed with hint", tx.isError === true && /No taxonomy codes found/.test(tx.text) && /Neurology/.test(tx.text), tx.text);

// 9. Timeout is bounded
const slow = startServer(server, { NPI_REGISTRY_BASE: "https://10.255.255.1/", NPI_REGISTRY_TIMEOUT_MS: "1500" });
t0 = Date.now();
const to = await slow.call("npi_get_provider", { npi: "1467954636" });
slow.stop();
check("unreachable upstream -> bounded error", to.isError === true && Date.now() - t0 < 10000, (Date.now() - t0) + " ms; " + to.text);

s.stop();
if (s.stderr()) console.log("server stderr lines:", s.stderr().trim().split("\n").length);
console.log(fails ? "SMOKE FAIL (" + fails + ")" : "SMOKE PASS");
process.exit(fails ? 1 : 0);
