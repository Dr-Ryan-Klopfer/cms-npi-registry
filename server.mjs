#!/usr/bin/env node
// cms-npi-registry: zero-dependency stdio MCP server for the official CMS NPPES NPI Registry API v2.1.
// Source (public, no auth; verified live 2026-12-24): https://npiregistry.cms.hhs.gov/api/?version=2.1
//
// Domain types (normalized from NPPES records):
//   NpiTaxonomy = { code, description, primary, license, state, taxonomyGroup }
//   NpiAddress  = { purpose: "LOCATION"|"MAILING", addressType, line1, line2, city, state, postalCode, countryCode, countryName, phone, fax }
//   NpiProvider = { npi, enumerationType: "NPI-1"|"NPI-2", kind: "individual"|"organization", name,
//                   firstName, middleName, lastName, namePrefix, nameSuffix, credential, organizationName,
//                   status: "active"|"deactivated", enumerationDate, lastUpdated, certificationDate,
//                   soleProprietor, organizationalSubpart, authorizedOfficial, sex,
//                   primaryTaxonomy: NpiTaxonomy|null, taxonomies: NpiTaxonomy[],
//                   practiceLocation: NpiAddress|null, mailingAddress: NpiAddress|null,
//                   additionalPracticeLocations: NpiAddress[], otherNames, identifiers, endpoints, registryUrl }
//   NpiSearchResult = { query, returnedCount, limit, skip, nextSkip, hasMore, providers: NpiProvider[], note }
//
// NPPES quirks handled here (observed live):
//   - result_count is the number of records returned, not a total match count.
//   - limit > 200 is silently capped at 200, limit 0 falls back to 10, skip > 1000 is silently clamped:
//     out-of-range values are rejected up front instead.
//   - state/city/postal_code need at least one other criterion; state must be a 2-letter code.
//   - taxonomy_description matches NUCC taxonomy names ("Neurology", not "Neurologist"); unknown text is an API error.
//   - wildcard * needs at least 2 leading characters.

import readline from "node:readline";

const SERVER_NAME = "cms-npi-registry";
const SERVER_VERSION = "0.1.0";
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const API_BASE = (process.env.NPI_REGISTRY_BASE || "https://npiregistry.cms.hhs.gov/api/").replace(/\/?$/, "/");
const REGISTRY_VIEW = "https://npiregistry.cms.hhs.gov/provider-view/";
const TIMEOUT_MS = clampInt(process.env.NPI_REGISTRY_TIMEOUT_MS, 1000, 120000, 15000);
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 200;
const MAX_SKIP = 1000;
const USER_AGENT = `${SERVER_NAME}-plugin/${SERVER_VERSION}`;

const log = (...a) => process.stderr.write(`[${SERVER_NAME}] ${a.join(" ")}\n`);

class ToolError extends Error {}

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

// ---------- input validation ----------

const SEARCH_KEYS = [
  "enumerationType", "taxonomyDescription", "firstName", "lastName", "organizationName",
  "city", "state", "postalCode", "addressPurpose", "limit", "skip",
];
const ENUM_ALIASES = { "NPI-1": "NPI-1", "NPI-2": "NPI-2", individual: "NPI-1", organization: "NPI-2" };
const ADDRESS_PURPOSES = ["LOCATION", "MAILING", "PRIMARY", "SECONDARY"];

const US_STATES = new Set([
  "AL","AK","AZ","AR","CA","CO","CT","DE","DC","FL","GA","HI","ID","IL","IN","IA","KS","KY","LA","ME","MD","MA","MI","MN",
  "MS","MO","MT","NE","NV","NH","NJ","NM","NY","NC","ND","OH","OK","OR","PA","RI","SC","SD","TN","TX","UT","VT","VA","WA",
  "WV","WI","WY","AS","GU","MP","PR","VI","UM","AA","AE","AP",
]);
const STATE_NAMES = {
  alabama:"AL",alaska:"AK",arizona:"AZ",arkansas:"AR",california:"CA",colorado:"CO",connecticut:"CT",delaware:"DE",
  "district of columbia":"DC",florida:"FL",georgia:"GA",hawaii:"HI",idaho:"ID",illinois:"IL",indiana:"IN",iowa:"IA",
  kansas:"KS",kentucky:"KY",louisiana:"LA",maine:"ME",maryland:"MD",massachusetts:"MA",michigan:"MI",minnesota:"MN",
  mississippi:"MS",missouri:"MO",montana:"MT",nebraska:"NE",nevada:"NV","new hampshire":"NH","new jersey":"NJ",
  "new mexico":"NM","new york":"NY","north carolina":"NC","north dakota":"ND",ohio:"OH",oklahoma:"OK",oregon:"OR",
  pennsylvania:"PA","rhode island":"RI","south carolina":"SC","south dakota":"SD",tennessee:"TN",texas:"TX",utah:"UT",
  vermont:"VT",virginia:"VA",washington:"WA","west virginia":"WV",wisconsin:"WI",wyoming:"WY","puerto rico":"PR",
};

function rejectUnknown(args, allowed) {
  const extra = Object.keys(args).filter((k) => !allowed.includes(k));
  if (extra.length) throw new ToolError(`Unknown argument(s): ${extra.join(", ")}. Allowed: ${allowed.join(", ")}.`);
}

function optString(args, key, { max = 100 } = {}) {
  const v = args[key];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" && typeof v !== "number") throw new ToolError(`${key} must be a string.`);
  const s = String(v).trim().replace(/\s+/g, " ");
  if (!s) return undefined;
  if (s.length > max) throw new ToolError(`${key} is too long (max ${max} characters).`);
  if (/[<>{}\u0000-\u001f]/.test(s)) throw new ToolError(`${key} contains unsupported characters.`);
  return s;
}

function optInt(args, key, min, max, fallback) {
  const v = args[key];
  if (v === undefined || v === null || v === "") return fallback;
  const n = typeof v === "string" && /^-?\d+$/.test(v.trim()) ? Number(v.trim()) : v;
  if (!Number.isInteger(n)) throw new ToolError(`${key} must be an integer.`);
  if (n < min || n > max) throw new ToolError(`${key} must be between ${min} and ${max} (NPPES range); got ${n}.`);
  return n;
}

function textCriterion(args, key) {
  const s = optString(args, key);
  if (s === undefined) return undefined;
  const stars = (s.match(/\*/g) || []).length;
  if (stars) {
    if (stars > 1 || !s.endsWith("*")) throw new ToolError(`${key}: the wildcard * is only allowed once, at the end (e.g. "smith*").`);
    if (s.slice(0, -1).replace(/\s/g, "").length < 2) throw new ToolError(`${key}: a wildcard needs at least 2 leading characters (e.g. "sm*").`);
  }
  return s;
}

function normalizeState(args) {
  const s = optString(args, "state", { max: 40 });
  if (s === undefined) return undefined;
  const up = s.toUpperCase();
  if (US_STATES.has(up)) return up;
  const byName = STATE_NAMES[s.toLowerCase()];
  if (byName) return byName;
  throw new ToolError(`state must be a 2-letter US state/territory code such as "GA" or "NY" (got "${s}").`);
}

function normalizePostal(args) {
  const s = optString(args, "postalCode", { max: 12 });
  if (s === undefined) return undefined;
  const compact = s.replace(/[\s-]/g, "");
  const star = compact.endsWith("*");
  const digits = star ? compact.slice(0, -1) : compact;
  if (!/^\d+$/.test(digits)) throw new ToolError(`postalCode must be digits, optionally with a trailing * for a prefix search (got "${s}").`);
  if (star) {
    if (digits.length < 2 || digits.length > 9) throw new ToolError(`postalCode prefix must be 2 to 9 digits before * (got "${s}").`);
    return compact;
  }
  if (digits.length === 5 || digits.length === 9) return digits;
  if (digits.length > 1 && digits.length < 5) return digits + "*"; // "300" -> "300*" prefix search
  throw new ToolError(`postalCode must be a 5-digit ZIP, a 9-digit ZIP+4, or a prefix with * such as "300*" (got "${s}").`);
}

function normalizeEnumerationType(args) {
  const s = optString(args, "enumerationType", { max: 20 });
  if (s === undefined) return undefined;
  const t = ENUM_ALIASES[s] ?? ENUM_ALIASES[s.toLowerCase()];
  if (!t) throw new ToolError(`enumerationType must be "NPI-1" (individual clinician) or "NPI-2" (organization), got "${s}".`);
  return t;
}

function normalizeAddressPurpose(args) {
  const s = optString(args, "addressPurpose", { max: 20 });
  if (s === undefined) return undefined;
  const up = s.toUpperCase();
  if (!ADDRESS_PURPOSES.includes(up)) throw new ToolError(`addressPurpose must be one of ${ADDRESS_PURPOSES.join(", ")} (got "${s}").`);
  return up;
}

// NPI check digit: Luhn over "80840" + the first 9 digits.
function npiCheckDigitOk(npi) {
  const digits = ("80840" + npi.slice(0, 9)).split("").map(Number).reverse();
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits[i];
    if (i % 2 === 0) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return (10 - (sum % 10)) % 10 === Number(npi[9]);
}

function normalizeNpi(v) {
  if (v === undefined || v === null || v === "") throw new ToolError('npi is required: a 10-digit NPI such as "1467954636".');
  if (typeof v !== "string" && typeof v !== "number") throw new ToolError("npi must be a 10-digit string.");
  const s = String(v).trim().replace(/[\s-]/g, "");
  if (!/^\d{10}$/.test(s)) throw new ToolError(`npi must be exactly 10 digits (got "${v}").`);
  if (!npiCheckDigitOk(s)) throw new ToolError(`npi ${s} fails the NPI check-digit test, so it is not a valid NPI. Re-check the number.`);
  return s;
}

// ---------- HTTP ----------

async function nppes(params) {
  const qs = new URLSearchParams({ version: "2.1" });
  for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.set(k, String(v));
  const url = `${API_BASE}?${qs}`;
  let res;
  try {
    res = await fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    if (e?.name === "TimeoutError" || e?.name === "AbortError") throw new ToolError(`NPPES request timed out after ${TIMEOUT_MS} ms. Retry, or narrow the search.`);
    throw new ToolError(`Could not reach the NPPES NPI Registry: ${e?.cause?.code || e?.message || e}`);
  }
  const text = await res.text();
  if (!res.ok) throw new ToolError(`NPPES returned HTTP ${res.status}${res.status === 429 ? " (rate limited; wait and retry)" : ""}: ${text.slice(0, 200)}`);
  let data;
  try { data = JSON.parse(text); } catch { throw new ToolError(`NPPES returned non-JSON: ${text.slice(0, 200)}`); }
  if (Array.isArray(data?.Errors) && data.Errors.length) {
    const msgs = data.Errors.map((e) => `${e.field ? e.field + ": " : ""}${e.description}`);
    let hint = "";
    if (data.Errors.some((e) => /No taxonomy codes found/i.test(e.description || ""))) {
      hint = ' taxonomyDescription matches NUCC taxonomy names, e.g. "Neurology" (not "Neurologist"), "Physical Therapist", "Dentist", "Chiropractor", "Orthopaedic Surgery".';
    }
    throw new ToolError(`NPPES rejected the query: ${msgs.join("; ")}.${hint}`);
  }
  return { results: Array.isArray(data?.results) ? data.results : [], query: Object.fromEntries(qs) };
}

// ---------- normalization ----------

const clean = (v) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return !s || s === "--" ? null : s;
};
const yesNo = (v) => (v === "YES" ? true : v === "NO" ? false : null);

function formatPostal(p) {
  const s = clean(p);
  if (!s) return null;
  return /^\d{9}$/.test(s) ? `${s.slice(0, 5)}-${s.slice(5)}` : s;
}

function normAddress(a) {
  return {
    purpose: clean(a.address_purpose),
    addressType: clean(a.address_type),
    line1: clean(a.address_1),
    line2: clean(a.address_2),
    city: clean(a.city),
    state: clean(a.state),
    postalCode: formatPostal(a.postal_code),
    countryCode: clean(a.country_code),
    countryName: clean(a.country_name),
    phone: clean(a.telephone_number),
    fax: clean(a.fax_number),
  };
}

function normTaxonomy(t) {
  return {
    code: clean(t.code),
    description: clean(t.desc),
    primary: t.primary === true,
    license: clean(t.license),
    state: clean(t.state),
    taxonomyGroup: clean(t.taxonomy_group),
  };
}

function normProvider(r) {
  const b = r.basic || {};
  const isOrg = r.enumeration_type === "NPI-2";
  const addresses = (r.addresses || []).map(normAddress);
  const taxonomies = (r.taxonomies || []).map(normTaxonomy);
  const firstName = clean(b.first_name), lastName = clean(b.last_name);
  const organizationName = clean(b.organization_name);
  const credential = clean(b.credential);
  const personName = [clean(b.name_prefix), firstName, clean(b.middle_name), lastName, clean(b.name_suffix)].filter(Boolean).join(" ");
  const name = isOrg ? organizationName : (personName + (credential ? `, ${credential}` : "")) || null;
  const authorizedOfficial = isOrg
    ? {
        name: [clean(b.authorized_official_name_prefix), clean(b.authorized_official_first_name), clean(b.authorized_official_middle_name), clean(b.authorized_official_last_name), clean(b.authorized_official_name_suffix)].filter(Boolean).join(" ") || null,
        credential: clean(b.authorized_official_credential),
        title: clean(b.authorized_official_title_or_position),
        phone: clean(b.authorized_official_telephone_number),
      }
    : null;
  const npi = String(r.number);
  return {
    npi,
    enumerationType: r.enumeration_type ?? null,
    kind: isOrg ? "organization" : "individual",
    name,
    firstName,
    middleName: clean(b.middle_name),
    lastName,
    namePrefix: clean(b.name_prefix),
    nameSuffix: clean(b.name_suffix),
    credential,
    organizationName,
    status: b.status === "A" ? "active" : b.status === "D" ? "deactivated" : clean(b.status),
    enumerationDate: clean(b.enumeration_date),
    lastUpdated: clean(b.last_updated),
    certificationDate: clean(b.certification_date),
    soleProprietor: yesNo(b.sole_proprietor),
    organizationalSubpart: yesNo(b.organizational_subpart),
    authorizedOfficial,
    sex: clean(b.sex),
    primaryTaxonomy: taxonomies.find((t) => t.primary) ?? null,
    taxonomies,
    practiceLocation: addresses.find((a) => a.purpose === "LOCATION") ?? null,
    mailingAddress: addresses.find((a) => a.purpose === "MAILING") ?? null,
    additionalPracticeLocations: (r.practiceLocations || []).map(normAddress),
    otherNames: (r.other_names || []).map((o) => ({
      type: clean(o.type),
      name: clean(o.organization_name) ?? ([clean(o.prefix), clean(o.first_name), clean(o.middle_name), clean(o.last_name), clean(o.suffix)].filter(Boolean).join(" ") || null),
      credential: clean(o.credential),
    })),
    identifiers: (r.identifiers || []).map((i) => ({ code: clean(i.code), description: clean(i.desc), identifier: clean(i.identifier), state: clean(i.state), issuer: clean(i.issuer) })),
    endpoints: (r.endpoints || []).map((e) => ({ type: clean(e.endpointType), description: clean(e.endpointTypeDescription), endpoint: clean(e.endpoint), city: clean(e.city), state: clean(e.state) })),
    registryUrl: REGISTRY_VIEW + npi,
  };
}

// ---------- tools ----------

async function searchProviders(args) {
  rejectUnknown(args, SEARCH_KEYS);
  const enumerationType = normalizeEnumerationType(args);
  const c = {
    taxonomy_description: textCriterion(args, "taxonomyDescription"),
    first_name: textCriterion(args, "firstName"),
    last_name: textCriterion(args, "lastName"),
    organization_name: textCriterion(args, "organizationName"),
    city: textCriterion(args, "city"),
    state: normalizeState(args),
    postal_code: normalizePostal(args),
  };
  const addressPurpose = normalizeAddressPurpose(args);
  const limit = optInt(args, "limit", 1, MAX_LIMIT, DEFAULT_LIMIT);
  const skip = optInt(args, "skip", 0, MAX_SKIP, 0);

  if (enumerationType === "NPI-2" && (c.first_name || c.last_name)) {
    throw new ToolError('firstName/lastName apply to individual clinicians (NPI-1). For organizations (NPI-2), search with organizationName.');
  }
  if (enumerationType === "NPI-1" && c.organization_name) {
    throw new ToolError('organizationName applies to organizations (NPI-2). Use enumerationType "NPI-2", or search clinicians by firstName/lastName.');
  }
  const narrowing = [c.taxonomy_description, c.first_name, c.last_name, c.organization_name, c.city, c.postal_code].some((v) => v !== undefined);
  if (!narrowing) {
    throw new ToolError("Provide at least one of taxonomyDescription, firstName, lastName, organizationName, city, or postalCode. NPPES does not allow searching by state or enumerationType alone.");
  }
  if ((c.state || addressPurpose) && ![c.taxonomy_description, c.first_name, c.last_name, c.organization_name, c.city, c.postal_code].some((v) => v !== undefined)) {
    throw new ToolError("state and addressPurpose need an additional search criterion.");
  }

  const { results, query } = await nppes({
    enumeration_type: enumerationType,
    ...c,
    address_purpose: addressPurpose,
    limit,
    skip: skip || undefined,
  });
  const providers = results.map(normProvider);
  const full = providers.length === limit;
  const canPage = skip + limit <= MAX_SKIP;
  return {
    query,
    returnedCount: providers.length,
    limit,
    skip,
    nextSkip: full && canPage ? skip + limit : null,
    hasMore: full && canPage,
    providers,
    note: "NPPES does not report a total match count; returnedCount is the number of records on this page. Use skip=nextSkip to page (skip max 1000). NPPES is public federal directory data, not PHI.",
  };
}

async function getProvider(args) {
  rejectUnknown(args, ["npi"]);
  const npi = normalizeNpi(args.npi);
  const { results } = await nppes({ number: npi });
  const hit = results.find((r) => String(r.number) === npi);
  if (!hit) {
    return { npi, found: false, provider: null, registryUrl: REGISTRY_VIEW + npi, note: "No NPPES record for this NPI. It may be unassigned, or deactivated and removed from the public registry." };
  }
  return { npi, found: true, provider: normProvider(hit) };
}

const ADDRESS_PROPS = {
  type: "object",
  properties: {
    purpose: { type: ["string", "null"] }, addressType: { type: ["string", "null"] },
    line1: { type: ["string", "null"] }, line2: { type: ["string", "null"] },
    city: { type: ["string", "null"] }, state: { type: ["string", "null"] }, postalCode: { type: ["string", "null"] },
    countryCode: { type: ["string", "null"] }, countryName: { type: ["string", "null"] },
    phone: { type: ["string", "null"] }, fax: { type: ["string", "null"] },
  },
};
const TAXONOMY_PROPS = {
  type: "object",
  properties: {
    code: { type: ["string", "null"] }, description: { type: ["string", "null"] }, primary: { type: "boolean" },
    license: { type: ["string", "null"] }, state: { type: ["string", "null"] }, taxonomyGroup: { type: ["string", "null"] },
  },
};
const PROVIDER_SCHEMA = {
  type: "object",
  properties: {
    npi: { type: "string" },
    enumerationType: { type: ["string", "null"] },
    kind: { type: "string", enum: ["individual", "organization"] },
    name: { type: ["string", "null"] },
    credential: { type: ["string", "null"] },
    organizationName: { type: ["string", "null"] },
    status: { type: ["string", "null"] },
    primaryTaxonomy: { anyOf: [TAXONOMY_PROPS, { type: "null" }] },
    taxonomies: { type: "array", items: TAXONOMY_PROPS },
    practiceLocation: { anyOf: [ADDRESS_PROPS, { type: "null" }] },
    mailingAddress: { anyOf: [ADDRESS_PROPS, { type: "null" }] },
    additionalPracticeLocations: { type: "array", items: ADDRESS_PROPS },
    registryUrl: { type: "string" },
  },
};

const TOOLS = [
  {
    name: "npi_search_providers",
    description:
      "Search the CMS NPPES NPI Registry (v2.1) for healthcare providers. Use enumerationType NPI-1 for individual clinicians or NPI-2 for organizations/clinics. Filter by specialty (taxonomyDescription, NUCC names like \"Neurology\", \"Physical Therapist\", \"Dentist\"), clinician name, organization name, city, 2-letter state, and ZIP. Trailing * is a prefix wildcard. Returns normalized NpiProvider records with NPI, primary specialty, practice address/phone, and official registry URL.",
    inputSchema: {
      type: "object",
      properties: {
        enumerationType: { type: "string", enum: ["NPI-1", "NPI-2", "individual", "organization"], description: "NPI-1 = individual clinician; NPI-2 = organization/clinic. Omit for both." },
        taxonomyDescription: { type: "string", description: 'Specialty as a NUCC taxonomy description, e.g. "Neurology", "Physical Therapist", "Dentist", "Chiropractor". Not job titles like "Neurologist".' },
        firstName: { type: "string", description: "Clinician first name (NPI-1)." },
        lastName: { type: "string", description: "Clinician last name (NPI-1)." },
        organizationName: { type: "string", description: "Organization/practice name (NPI-2). Trailing * allowed." },
        city: { type: "string" },
        state: { type: "string", description: '2-letter US state code, e.g. "GA". Full state names are accepted and converted.' },
        postalCode: { type: "string", description: '5-digit ZIP, ZIP+4, or prefix like "300*".' },
        addressPurpose: { type: "string", enum: ADDRESS_PURPOSES, description: "Which address the city/state/ZIP filter applies to. Default: any address." },
        limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT },
        skip: { type: "integer", minimum: 0, maximum: MAX_SKIP, default: 0 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        returnedCount: { type: "integer" },
        limit: { type: "integer" },
        skip: { type: "integer" },
        nextSkip: { type: ["integer", "null"] },
        hasMore: { type: "boolean" },
        providers: { type: "array", items: PROVIDER_SCHEMA },
      },
    },
    handler: searchProviders,
  },
  {
    name: "npi_get_provider",
    description:
      "Look up one provider by exact 10-digit NPI in the CMS NPPES NPI Registry (v2.1). Returns the full normalized NpiProvider: name/credentials or organization, authorized official, all taxonomies with license and state, practice location address/phone/fax, mailing address, additional practice locations, active status, enumeration and last-updated dates, and the official NPI Registry URL.",
    inputSchema: {
      type: "object",
      properties: { npi: { type: "string", pattern: "^\\d{10}$", description: '10-digit NPI, e.g. "1467954636".' } },
      required: ["npi"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        npi: { type: "string" },
        found: { type: "boolean" },
        provider: { anyOf: [PROVIDER_SCHEMA, { type: "null" }] },
      },
    },
    handler: getProvider,
  },
];

// ---------- JSON-RPC 2.0 over newline-delimited stdio ----------

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const replyError = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

async function handle(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
      return reply(id, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name: SERVER_NAME, version: SERVER_VERSION } });
    }
    case "notifications/initialized":
    case "notifications/cancelled":
      return;
    case "ping":
      return isNotification ? undefined : reply(id, {});
    case "tools/list":
      return reply(id, { tools: TOOLS.map(({ name, description, inputSchema, outputSchema }) => ({ name, description, inputSchema, outputSchema })) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return replyError(id, -32602, `Unknown tool: ${params?.name}`);
      try {
        const result = await tool.handler(params?.arguments || {});
        return reply(id, { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result, isError: false });
      } catch (e) {
        const text = e instanceof ToolError ? e.message : `${params?.name} error: ${e?.message || e}`;
        log(text);
        return reply(id, { content: [{ type: "text", text }], isError: true });
      }
    }
    default:
      if (isNotification) return;
      return replyError(id, -32601, `Method not found: ${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return replyError(null, -32700, "Parse error"); }
  Promise.resolve(handle(msg)).catch((e) => { if (msg.id != null) replyError(msg.id, -32603, String(e?.message || e)); });
});
rl.on("close", () => process.exit(0));

export { normProvider, npiCheckDigitOk };
