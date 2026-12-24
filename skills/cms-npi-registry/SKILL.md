---
name: cms-npi-registry
description: Verify healthcare providers by NPI and find local referral partners (MDs, neurologists, physical therapists, dentists, chiropractors, clinics) by specialty and ZIP/city using the public CMS NPPES NPI Registry.
---

# CMS NPI Registry: provider verification and referral lookup

Use this skill to confirm who a provider is (name, credentials, specialty, practice address, active status) from a 10-digit NPI, or to build a list of local referral partners by specialty and location.

NPPES is public federal directory data, not PHI. It contains provider-reported business details only. It does not prove a license is current, that the provider accepts a given insurance, or that the listed address is still staffed.

## Tools

- `npi_search_providers`: `{ enumerationType?, taxonomyDescription?, firstName?, lastName?, organizationName?, city?, state?, postalCode?, addressPurpose?, limit?=10, skip?=0 }`. Returns `NpiSearchResult`.
- `npi_get_provider`: `{ npi }`. Returns `{ npi, found, provider }` with full details.

```
NpiProvider = { npi, enumerationType, kind, name, credential, organizationName, status,
                primaryTaxonomy, taxonomies: NpiTaxonomy[], practiceLocation, mailingAddress,
                additionalPracticeLocations, authorizedOfficial, enumerationDate, lastUpdated, registryUrl }
NpiTaxonomy = { code, description, primary, license, state }
NpiAddress  = { purpose, line1, line2, city, state, postalCode, phone, fax }
```

## Clinicians vs practices

- `NPI-1` (`kind: "individual"`): one clinician. Search by `firstName`/`lastName`.
- `NPI-2` (`kind: "organization"`): a practice, clinic, or group. Search by `organizationName`; `authorizedOfficial` names the contact person.
- Run the two separately when a referral list should distinguish people from practices. A clinician and their practice often share an address but have different NPIs.

## Specialty names

`taxonomyDescription` matches NUCC taxonomy descriptions, not job titles:

| Looking for | Use |
| --- | --- |
| Neurologists | `Neurology` ("Neurologist" returns no match) |
| Physical therapists | `Physical Therapist` (individuals) or `Physical Therapy` (clinics) |
| Dentists | `Dentist` |
| Chiropractors | `Chiropractor` |
| Primary care MDs | `Family Medicine`, `Internal Medicine` |
| Orthopedic surgeons | `Orthopaedic Surgery` |

If NPPES says "No taxonomy codes found", try the specialty noun form from the table.

## Workflows

**Verify a provider by NPI**
1. `npi_get_provider` with the NPI. A check-digit failure means the number was mistyped.
2. Report name, credential, primary taxonomy, license state, practice location, phone, `status`, and `registryUrl`.
3. If `found` is false, say the NPI is not in the public registry. Do not guess who it belongs to.

**Find local referral partners**
1. `npi_search_providers` with `enumerationType: "NPI-1"`, the specialty, and `postalCode` or `city` + `state` (e.g. `{ "enumerationType": "NPI-1", "taxonomyDescription": "Neurology", "postalCode": "300*", "state": "GA", "limit": 50 }`).
2. Repeat with `NPI-2` to list practices.
3. Location filters match any of a provider's addresses, including `additionalPracticeLocations`. A provider whose `practiceLocation` is in TX or AZ can match `state: "GA"` because a secondary practice site is in GA, and `addressPurpose: "LOCATION"` still includes those secondary sites. For a strictly local list, keep only providers whose `practiceLocation` is in the target area, or note the GA site from `additionalPracticeLocations`.
   - `taxonomyDescription` also matches secondary taxonomies, so check `primaryTaxonomy` (e.g. a clinic whose primary taxonomy is Hearing and Speech can match "Physical Therapy").
4. Page with `skip: nextSkip` while `hasMore` is true. NPPES gives no total count.
5. Confirm a candidate with `npi_get_provider` before sharing contact details, and cite the `registryUrl`.

## Reporting rules

- Quote names, credentials, specialties, addresses, and phone numbers only as returned. Do not fill gaps from memory.
- Always include the NPI and the official registry URL `https://npiregistry.cms.hhs.gov/provider-view/<npi>`.
- Say that details are self-reported to NPPES and may be out of date (`lastUpdated`).
- Never describe NPPES results as patient data; they are public provider directory records.
