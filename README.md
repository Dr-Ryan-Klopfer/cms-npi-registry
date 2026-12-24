# cms-npi-registry

Agent Plugin that wraps the official CMS NPPES NPI Registry API v2.1 (`https://npiregistry.cms.hhs.gov/api/?version=2.1`) for healthcare provider verification and local referral partner lookup. No auth, no dependencies; needs Node 18+ for built-in `fetch`.

## Domain types

```
NpiTaxonomy = { code, description, primary, license, state, taxonomyGroup }
NpiAddress  = { purpose, addressType, line1, line2, city, state, postalCode, countryCode, countryName, phone, fax }
NpiProvider = { npi, enumerationType: "NPI-1"|"NPI-2", kind: "individual"|"organization", name,
                firstName, middleName, lastName, namePrefix, nameSuffix, credential, organizationName,
                status, enumerationDate, lastUpdated, certificationDate, soleProprietor, organizationalSubpart,
                authorizedOfficial, sex, primaryTaxonomy, taxonomies: NpiTaxonomy[],
                practiceLocation, mailingAddress, additionalPracticeLocations: NpiAddress[],
                otherNames, identifiers, endpoints, registryUrl }
NpiSearchResult = { query, returnedCount, limit, skip, nextSkip, hasMore, providers: NpiProvider[], note }
```

## Tools

| Tool | Input | Output |
| --- | --- | --- |
| `npi_search_providers` | `enumerationType` (`NPI-1`/`individual`, `NPI-2`/`organization`), `taxonomyDescription`, `firstName`, `lastName`, `organizationName`, `city`, `state`, `postalCode`, `addressPurpose` (`LOCATION` \| `MAILING` \| `PRIMARY` \| `SECONDARY`), `limit` (1..200, default 10), `skip` (0..1000) | `NpiSearchResult` |
| `npi_get_provider` | `npi` (10 digits, check digit verified) | `{ npi, found, provider: NpiProvider \| null }` |

## NPPES behavior worth knowing

- `result_count` is the number of records returned, not a total. Page with `skip` (max 1000) using `nextSkip`.
- NPPES silently caps `limit` above 200, treats `limit=0` as 10, and clamps `skip` above 1000. The server rejects out-of-range values instead.
- `state`, `city`, or `postal_code` need at least one other criterion; `state` must be a 2-letter code (full US state names are converted).
- `taxonomy_description` matches NUCC taxonomy names: "Neurology" works, "Neurologist" does not. Unknown text returns a NPPES error, which the server relays with a hint.
- A trailing `*` is a prefix wildcard and needs at least 2 leading characters.
- NPPES data is public federal directory data, not PHI. It shows what a provider self-reported; it is not proof of licensure or current practice.

Environment overrides (optional): `NPI_REGISTRY_TIMEOUT_MS` (default 15000), `NPI_REGISTRY_BASE` (default the official v2.1 endpoint).

## Files

- `plugin.json`: Agent Plugins 1.0.0 manifest
- `mcp.json`: stdio MCP server (`node server.mjs`, `cwd: "./"`)
- `server.mjs`: zero-dependency ESM MCP server (built-in fetch, bounded timeout, hand-rolled JSON-RPC over newline-delimited stdio)
- `skills/cms-npi-registry/SKILL.md`: when to call the tools and how to report results
- `test/`: stdio MCP client, live smoke test, schema validation

## Test

```
node --check server.mjs
node test/validate-schemas.mjs
node test/smoke.mjs        # live stdio MCP smoke test against NPPES
```
