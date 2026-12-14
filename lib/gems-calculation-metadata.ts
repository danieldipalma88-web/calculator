import catalogue from "./public-rebate-catalogue.generated.json";
import fujitsu from "./gems-aac8714.json";
import rinnai from "./gems-rinnai-registrations.json";
import mhiRecords from "../scripts/fixtures/mhi-ducted-gems-20261126.json";
import { BothGemsFeedsOffline, conservativeRegistrationIds, fetchGemsDatastoreRecords, GEMS_AIRCON_RESOURCE_IDS, GEMS_VERIFIED_INVENTORY_SOURCE, isGemsMultiSplitOutdoorRecord, type GemsSearchRecord } from "./gems-model-search";

export const GEMS_INVENTORY_REVALIDATE_SECONDS = 300;
// Cached candidates are classified using this catalogue's package/component aliases.
export const GEMS_INVENTORY_CACHE_KEYS = ["gems-calculation-inventory-v5", catalogue.sourceVersion];
export const GEMS_INVENTORY_MAX_AGE_MS = 60 * 60 * 1000;
// Match the existing saved-GEMS bridge's 30-day freshness limit. Successful
// shared inventories renew the evidence; outage reads never renew its age.
const SNAPSHOT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const GEMS_RINNAI_SNAPSHOT_MAX_AGE_MS = SNAPSHOT_MAX_AGE_MS;
const DEADLINE_MS = 8000;
const FAILURE_COOLDOWN_MS = 5000;
const MAX_IN_FLIGHT = 8;
const MAX_RECENT_INVENTORIES = 8;
const MAX_COOLDOWNS = 128;
const MAX_INVENTORY_BYTES = 1_800_000;
const SOURCE = "GEMS registry + NSW formula" as const;

const errors = {
  GEMS_INVALID_REQUEST: [400, "Enter a valid brand and exact registered model."],
  GEMS_MODEL_NOT_FOUND: [404, "No exact eligible GEMS registration was found."],
  GEMS_MODEL_CONFLICT: [409, "Exact GEMS registrations disagree. Model data could not be verified."],
  GEMS_MODEL_INCOMPLETE: [422, "The exact GEMS registration has missing or invalid energy ratings."],
  GEMS_MODEL_REJECTED: [422, "The exact GEMS registration is inactive, unavailable, expired, or not verified for this system in Australia."],
  GEMS_UNAVAILABLE: [503, "Verified GEMS model data is temporarily unavailable."],
} as const;

export class GemsCalculationMetadataError extends Error {
  readonly code: keyof typeof errors;
  readonly status: (typeof errors)[keyof typeof errors][0];
  readonly feedsOffline: boolean;
  constructor(code: keyof typeof errors, feedsOffline = false) {
    super(errors[code][1]);
    this.feedsOffline = feedsOffline;
    this.name = "GemsCalculationMetadataError";
    this.code = code;
    this.status = errors[code][0];
  }
}

const fail = (code: keyof typeof errors): never => { throw new GemsCalculationMetadataError(code); };
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const compact = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
const brandSyntax = /^[A-Z0-9][A-Z0-9 .&'()+_-]*$/i;
const modelSyntax = /^[A-Z0-9][A-Z0-9 ._+()\/\\|&,-]*$/i;
const brandGroups = [
  ["Fujitsu General", "Fujitsu"], ["Actron Air", "Actron"], ["Samsung", "Samsung Electronics"],
  ["Mitsubishi Heavy Industries", "Mitsubishi HI"], ["Emerald", "Emerald Energy"], ["Smart User", "Smartuser"],
];
const brandsByKey = new Map(brandGroups.flatMap(group => group.map(name => [compact(name), group] as const)));
for (const { brand } of catalogue.products) if (!brandsByKey.has(compact(brand))) brandsByKey.set(compact(brand), [brand]);
const brandNames = (brand: string) => (brandsByKey.get(compact(brand)) ?? [brand]).map(name => name.toLowerCase());
const brandKey = (brand: string) => brandNames(brand)[0];

function pairParts(value: string) {
  // A spaced separator takes precedence over slashes inside Gree/TCL model codes.
  const spaced = value.split(/\s+\/\s+|\s+-\s+|\s*\|\s*/);
  const parts = (spaced.length === 1 ? value.split("/") : spaced).map(part => part.trim());
  return parts.length === 2 && parts.every(part => compact(part).length >= 3) && compact(parts[0]) !== compact(parts[1]) ? parts : null;
}

const pairKey = (parts: string[]) => parts.map(compact).sort().join("|");
// These exact pairs are sold in Australia and listed in the regulator's public
// available-products export. That export uses Jurisdiction, not Sold_in, and W, not kW.
const reviewedMhiPairs = new Map<string, { registration: string; productClass: string; phase: "SINGLE" | "THREE"; requireExactRecord?: true }>([
  ["pair:" + pairKey(["FDCA71VNX-W", "FDU71VH"]), { registration: "AAC9147", productClass: "10", phase: "SINGLE" }],
  ["pair:" + pairKey(["FDC100VNP-W", "FDU100VH"]), { registration: "AAC9217", productClass: "11", phase: "SINGLE" }],
  ["pair:" + pairKey(["FDCA125VSX-W", "FDUA125VH"]), { registration: "AAC9959", productClass: "11", phase: "THREE", requireExactRecord: true }],
  ["pair:" + pairKey(["FDCA125VSX-W", "FDU125VH"]), { registration: "AAC9802", productClass: "11", phase: "THREE", requireExactRecord: true }],
]);
const formattedPairKey = (brand: string, value: string) => `${brand}:${value.toUpperCase().replace(/\s+/g, "")}`;
const knownPairFormats = new Map<string, Set<string>>();
const aliases = new Map<string, Set<string>>();
const packageAliases = new Set<string>();
const catalogueComponents = new Set<string>();
function addKeys(target: Map<string, Set<string>>, key: string, values: string[]) {
  const prior = target.get(key) ?? new Set<string>();
  for (const value of values) prior.add(value);
  target.set(key, prior);
}
for (const product of catalogue.products) {
  const brand = brandKey(product.brand);
  const names = [...new Set([product.model, ...product.modelAliases])];
  const pairs = names.map(pairParts).filter((parts): parts is string[] => !!parts);
  const pairKeys = pairs.map(pairKey);
  // Panasonic's CS/CU package shorthand has an explicit full pair in the catalogue.
  if (brand === "panasonic" && product.model.startsWith("CS/CU-") && new Set(pairKeys).size === 1) {
    addKeys(knownPairFormats, formattedPairKey(brand, product.model), pairKeys);
  }
  const components = new Set(pairs.flatMap(parts => parts.map(compact)));
  for (const component of components) catalogueComponents.add(`${brand}:${component}`);
  // A documented package can identify the pair in either direction, but a component cannot.
  const packages = names.filter(name => pairKeys.length && !pairParts(name) && !/[\/|]/.test(name) && !components.has(compact(name))).map(compact);
  const related = [...pairKeys.map(key => `pair:${key}`), ...packages.map(key => `package:${key}`)];
  for (const parts of pairs) {
    for (const value of [parts.join("/"), [...parts].reverse().join("/")]) {
      addKeys(knownPairFormats, formattedPairKey(brand, value), [pairKey(parts)]);
    }
    addKeys(aliases, `${brand}:pair:${pairKey(parts)}`, related);
  }
  for (const key of packages) {
    packageAliases.add(`${brand}:${key}`);
    addKeys(aliases, `${brand}:single:${key}`, related);
  }
}
const standaloneSystems = new Set(catalogue.products.filter(({ brand, model }) =>
  !pairParts(model) && !/[\/|\\]/.test(model) && !catalogueComponents.has(`${brandKey(brand)}:${compact(model)}`),
).map(({ brand, model }) => `${brandKey(brand)}:${compact(model)}`));

function reviewedPairForIdentity(key: string, identity: string) {
  if (key !== "mitsubishi heavy industries") return undefined;
  const direct = reviewedMhiPairs.get(identity);
  if (direct || !identity.startsWith("package:")) return direct;
  const related = aliases.get(`${key}:single:${identity.slice(8)}`);
  return Array.from(related ?? [], id => reviewedMhiPairs.get(id)).find(Boolean);
}

function modelIdentity(brand: string, model: string) {
  const parts = pairParts(model);
  if (parts) return `pair:${pairKey(parts)}`;
  if (/[\/|]/.test(model)) {
    const keys = knownPairFormats.get(formattedPairKey(brand, model));
    return keys?.size === 1 ? `pair:${keys.values().next().value}` : null;
  }
  return `single:${compact(model)}`;
}

const requiredRatingKeys = [
  "Cooling Capacity", "Heating Capacity", "Input Power", "Rated AEER", "Rated ACOP",
  "Residential TCSPF_mixed", "Residential HSPF_mixed", "Residential HSPF_cold",
  "Residential tcec_hot", "Residential tcec_mixed", "Residential tcec_cold",
  "Residential thec_hot", "Residential thec_mixed", "Residential thec_cold",
] as const;
const ratingKeys = [...requiredRatingKeys, "Residential TCSPF_cold", "Residential TCSPF_hot", "Residential HSPF_hot"] as const;
const positiveRatingKeys = new Set<string>(["Cooling Capacity", "Input Power", "Rated AEER"]);
const descriptorKeys = ["Product Type", "Product Class", "Configuration2", "Phase"] as const;
const ratingAliases: Record<string, string[]> = {
  "Cooling Capacity": ["C-Total Cool Rated", "Cooling Capacity", "Rated Total Cool Capacity kW"],
  "Heating Capacity": ["H-Total Heat Rated", "Heating Capacity", "Rated Heating Capacity kW"],
  "Input Power": ["C-Power_Inp_Rated", "Input Power", "Rated cooling power input kW"],
};
function valueFor(row: GemsSearchRecord, keys: readonly string[]) {
  return keys.map(key => row[key]).find(value => typeof value === "number" || (typeof value === "string" && value.trim()));
}
function numericSyntax(value: unknown): value is string | number {
  return typeof value === "number" || (typeof value === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()));
}
function numeric(value: unknown): value is string | number {
  return numericSyntax(value) && Number.isFinite(Number(value));
}

type Meta = Record<string, string | number>;
type Candidate = { identity: string; meta: Meta; registryExpiresAt: number | null; state: "eligible" | "unknown" | "rejected"; complete: boolean; invalidRatings: boolean; conflictingRatings?: true; reviewedRegistration?: true; reviewedLabel?: true; resource?: GemsSearchRecord[typeof GEMS_VERIFIED_INVENTORY_SOURCE]; registration?: string };
type Inventory = { brand: string; verifiedAt: number; candidates: Candidate[] };
type FetchInventory = (brands: readonly string[], signal: AbortSignal) => Promise<GemsSearchRecord[]>;
type ReadInventory = (brand: string) => Promise<Inventory>;

function registrationExpiry(value: unknown) {
  if (value == null) return null; // Older records omit expiry; do not invent one.
  const expiry = text(value);
  const day = Date.parse(expiry);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry) || !Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== expiry) return 0;
  return day + 86_400_000;
}

function inventoryCandidates(records: GemsSearchRecord[], key: string, now: number) {
  const candidates: Candidate[] = [];
  for (const row of records) {
    if (!row || typeof row !== "object" || Array.isArray(row)) fail("GEMS_UNAVAILABLE");
    const brand = text(valueFor(row, ["Brand", "Brand Name", "brand"]));
    if (!brand || brandKey(brand) !== key) fail("GEMS_UNAVAILABLE");
    const model = text(valueFor(row, ["Model_No", "Model No", "Model Number", "model"]));
    let identity = modelIdentity(key, model);
    if (!identity || compact(model).length < 3) continue;
    const outdoorFlags = [row["Outdoor unit only"], row["Outdoor Unit Only"]].filter(value => value != null && value !== "");
    const outdoorOnly = outdoorFlags.some(value => value === true || value === 1 || /^(yes|true|1)$/i.test(text(value)));
    let validSystem = !outdoorOnly;
    if (identity.startsWith("single:")) {
      const standard = text(valueFor(row, ["ApplStandard", "Application Standard"])).replace(/\bnon[ -]+multi[ -]?split\b/gi, "");
      const multi = isGemsMultiSplitOutdoorRecord({ ...row, ApplStandard: standard });
      const knownStandalone = standaloneSystems.has(`${key}:${compact(model)}`);
      const standalone = knownStandalone && compact(text(row.Configuration2)) === "SINGLESPLITSYSTEM"
        && outdoorFlags.length > 0 && outdoorFlags.every(value => value === false || value === 0 || /^(no|false|0)$/i.test(text(value)));
      if (packageAliases.has(`${key}:${compact(model)}`)) {
        identity = `package:${compact(model)}`;
        validSystem = knownStandalone ? standalone : !outdoorOnly && !multi;
      } else validSystem = multi || standalone;
    }
    const approval = text(row.SubmitStatus).toLowerCase();
    const availability = text(row["Availability Status"]).toLowerCase();
    const market = text(valueFor(row, ["Sold_in", "Sold in"]));
    const australia = market.split(/[,;]/).some(country => /^australia$/i.test(country.trim()));
    const registration = text(row["Registration Number"]).toUpperCase();
    const registryExpiresAt = registrationExpiry(row.ExpDate);
    const reviewed = reviewedPairForIdentity(key, identity);
    const effectiveEndOfDay = registrationExpiry(row["Effective date"]);
    const sameReviewedRegistration = !!reviewed && reviewed.registration === registration;
    const contradictory = (value: unknown, expected: string[]) =>
      value != null && String(value).trim() !== "" && !expected.includes(compact(String(value)));
    const contraryEvidence = sameReviewedRegistration && (
      contradictory(row.Jurisdiction, ["AUS", "AUSTRALIA"])
      || contradictory(row.Configuration1, ["DUCTED"]) || contradictory(row.Configuration2, ["SINGLESPLITSYSTEM"])
      || contradictory(valueFor(row, ["Product Class", "Product_Class", "ProductClass"]), [reviewed.productClass, "CLASS" + reviewed.productClass])
      || contradictory(valueFor(row, ["Phase", "Power Phase", "Power supply phase"]), reviewed.phase === "THREE"
        ? ["3", "3PHASE", "THREE", "THREEPHASE"] : ["1", "1PHASE", "SINGLE", "SINGLEPHASE"])
      || (row["Effective date"] != null && (!effectiveEndOfDay || effectiveEndOfDay - 86_400_000 > now))
      || (registryExpiresAt !== null && registryExpiresAt <= now));
    const reviewedLabel = sameReviewedRegistration && identity.startsWith("pair:") && row[GEMS_VERIFIED_INVENTORY_SOURCE] === GEMS_AIRCON_RESOURCE_IDS[0]
      && text(row.Jurisdiction) === "AUS" && approval === "approved" && text(row.Configuration1) === "Ducted"
      && text(row.Configuration2) === "Single Split System" && text(row["Outdoor unit only"]) === "No"
      && text(row["Product Class"]) === reviewed.productClass && !!effectiveEndOfDay && effectiveEndOfDay - 86_400_000 <= now
      && !!registryExpiresAt && registryExpiresAt > now;
    const state = contraryEvidence || !validSystem || (approval && approval !== "approved") || (availability && availability !== "available") || (market && !australia)
      ? "rejected" : (reviewedLabel || (approval === "approved" && availability === "available" && australia)) ? "eligible" : "unknown";
    if (state === "rejected") {
      candidates.push({ identity, meta: { brand, model }, registryExpiresAt, state, complete: false, invalidRatings: false,
        ...(reviewed ? { registration } : {}) });
      continue;
    }
    const meta: Meta = {
      brand, model,
      "Product Type": text(valueFor(row, ["Configuration1", "Product Type"])),
      "Product Class": text(valueFor(row, ["Product Class", "Product_Class", "ProductClass"])),
      Configuration2: text(row.Configuration2),
      ApplStandard: text(valueFor(row, ["ApplStandard", "Application Standard"])),
      Phase: text(valueFor(row, ["Phase", "Power Phase", "Power supply phase"])),
    };
    let invalidRatings = false;
    let conflictingRatings: true | undefined;
    for (const field of ratingKeys) {
      const fields = ratingAliases[field] ?? [field];
      const rawValues = fields.map(key => row[key]);
      if (reviewedLabel && field === "Input Power") {
        const watts = row["Rated cooling power input W"];
        if (!numeric(watts) || Number(watts) <= 0) invalidRatings = true;
        else rawValues.push(Number(watts) / 1000);
      }
      if (rawValues.some(raw => {
        if (!numericSyntax(raw)) return false;
        const rating = Number(raw);
        return !Number.isFinite(rating) || (positiveRatingKeys.has(field) ? rating <= 0 : rating < 0);
      })) invalidRatings = true;
      const values = rawValues.filter(numeric);
      if (new Set(values.map(Number)).size > 1) conflictingRatings = true;
      meta[field] = values[0] ?? "";
    }
    candidates.push({ identity, meta, registryExpiresAt, state, invalidRatings, conflictingRatings,
      complete: !invalidRatings && requiredRatingKeys.every(field => numeric(meta[field])),
      resource: row[GEMS_VERIFIED_INVENTORY_SOURCE], registration, ...(sameReviewedRegistration ? { reviewedRegistration: true } : {}),
      ...(reviewedLabel ? { reviewedLabel: true } : {}),
    });
  }
  return candidates;
}

function canonicalDescriptor(field: string, value: string) {
  const key = compact(value);
  if (field === "Product Class" && /^(?:CLASS)?\d+$/.test(key)) return key.replace(/^CLASS/, "");
  if (field === "Phase" && /^(?:SINGLE|1)(?:PHASE)?$/.test(key)) return "SINGLE";
  if (field === "Phase" && /^(?:THREE|3)(?:PHASE)?$/.test(key)) return "THREE";
  return key;
}

function matchesRoundedLegacy(modern: string | number, legacy: string | number) {
  if (typeof modern !== "string" || !/^\d+\.\d{3}$/.test(modern.trim())) return false;
  const decimal = String(legacy).trim().match(/^(\d+)(?:\.(\d+))?$/);
  if (!decimal) return false;
  const fraction = decimal[2] ?? "";
  const lower = Number(decimal[1]) * 1000 + Number(fraction.slice(0, 3).padEnd(3, "0"));
  const rounded = lower + Number((fraction[3] ?? "0") >= "5");
  // Same-registration exports can resolve an exact half-thousandth either way.
  // This only reconciles the mirror; calculations retain the precise source value.
  const exactHalf = fraction[3] === "5" && /^0*$/.test(fraction.slice(4));
  return Number.isSafeInteger(rounded) && (rounded / 1000 === Number(modern)
    || (exactHalf && lower / 1000 === Number(modern)));
}

function checkRatingEvidence(current: Candidate[], active: Candidate[], field: string) {
  const legacy = active.filter(row => numeric(row.meta[field]));
  const unknown = current.filter(row => row.state === "unknown" && numeric(row.meta[field]));
  const legacyValues = new Set(legacy.map(row => Number(row.meta[field])));
  const unknownValues = new Set(unknown.map(row => Number(row.meta[field])));
  if (legacyValues.size > 1 || unknownValues.size > 1) fail("GEMS_MODEL_CONFLICT");
  if (!legacy.length || !unknown.length || Number(legacy[0].meta[field]) === Number(unknown[0].meta[field])) return;
  // Only AEER/ACOP have verified three-decimal mirrors in the labelled export.
  if (field !== "Rated AEER" && field !== "Rated ACOP") fail("GEMS_MODEL_CONFLICT");
  const registration = legacy[0].registration;
  if (!registration || legacy.some(row => row.resource !== GEMS_AIRCON_RESOURCE_IDS[1] || row.registration !== registration)
    || unknown.some(row => row.resource !== GEMS_AIRCON_RESOURCE_IDS[0] || row.registration !== registration
      || !matchesRoundedLegacy(row.meta[field], legacy[0].meta[field]))) fail("GEMS_MODEL_CONFLICT");
}

function selectCandidate(candidates: Candidate[], identities: Set<string>, now: number) {
  const matches = candidates.filter(row => identities.has(row.identity));
  if (!matches.length) return fail("GEMS_MODEL_NOT_FOUND");
  const current = matches.filter(row => row.state !== "rejected" && (row.registryExpiresAt === null || now < row.registryExpiresAt));
  for (const row of current.filter(row => row.reviewedRegistration)) {
    if (matches.some(other => other.registration === row.registration && other.state === "rejected")) return fail("GEMS_MODEL_REJECTED");
    if (current.some(other => other.registration !== row.registration)) return fail("GEMS_MODEL_CONFLICT");
  }
  if (current.some(row => row.invalidRatings)) return fail("GEMS_MODEL_INCOMPLETE");
  const active = current.filter(row => row.state === "eligible");
  if (!active.length) {
    if (matches.some(row => row.state === "rejected" || (row.registryExpiresAt !== null && now >= row.registryExpiresAt))) return fail("GEMS_MODEL_REJECTED");
    return fail("GEMS_MODEL_INCOMPLETE");
  }
  const complete = active.filter(row => row.complete);
  if (!complete.length) return fail("GEMS_MODEL_INCOMPLETE");
  if (current.some(row => row.conflictingRatings)) return fail("GEMS_MODEL_CONFLICT");
  const evidence = new Map<string, string | number>();
  const put = (field: string, value: string | number) => {
    if (evidence.has(field) && evidence.get(field) !== value) fail("GEMS_MODEL_CONFLICT");
    evidence.set(field, value);
  };
  for (const field of ratingKeys) checkRatingEvidence(current, active, field);
  for (const row of active) {
    for (const field of descriptorKeys) {
      const value = canonicalDescriptor(field, String(row.meta[field]));
      if (value) put(field, value);
    }
  }
  const score = (row: Candidate) => (row.meta["Product Class"] ? 16 : 0)
    + descriptorKeys.filter(field => row.meta[field]).length + ratingKeys.filter(field => numeric(row.meta[field])).length;
  return complete.map(row => ({ row, score: score(row), key: JSON.stringify(row.meta) })).sort((a, b) =>
    b.score - a.score || (b.row.registryExpiresAt ?? Infinity) - (a.row.registryExpiresAt ?? Infinity)
    || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))[0].row;
}

function boundedSingleFlight<T>(work: (key: string) => Promise<T>, now: () => number) {
  const pending = new Map<string, Promise<T>>();
  const failures = new Map<string, { until: number; failure: GemsCalculationMetadataError }>();
  return (key: string): Promise<T> => {
    const active = pending.get(key);
    if (active) return active;
    const recent = failures.get(key);
    if (recent && recent.until > now()) return Promise.reject(recent.failure);
    if (pending.size >= MAX_IN_FLIGHT) return Promise.reject(new GemsCalculationMetadataError("GEMS_UNAVAILABLE"));
    failures.delete(key);
    const promise = Promise.resolve().then(() => work(key)).catch(error => {
      const failure = new GemsCalculationMetadataError("GEMS_UNAVAILABLE", error instanceof BothGemsFeedsOffline ||
        (error instanceof GemsCalculationMetadataError && error.feedsOffline));
      failures.set(key, { until: now() + FAILURE_COOLDOWN_MS, failure });
      if (failures.size > MAX_COOLDOWNS) failures.delete(failures.keys().next().value!);
      throw failure;
    }).finally(() => pending.delete(key));
    pending.set(key, promise);
    return promise;
  };
}

async function withinDeadline<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work(controller.signal), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new GemsCalculationMetadataError("GEMS_UNAVAILABLE")), ms);
    })]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

const readGemsInventory: FetchInventory = (brands, signal) => fetchGemsDatastoreRecords({
  limit: 10_000, revalidateSeconds: 0, verifiedInventory: {
    brands, signal,
    // Leave room for the independent NSW lookup within the browser's 10s deadline.
    headerDeadlineMs: 5800,
  },
});

const fujitsuKey = brandKey(fujitsu.record.Brand);
const fujitsuPair = modelIdentity(fujitsuKey, fujitsu.record.Model_No)!;
const nswPair = fujitsu.record.Model_No.replace("/", "-");

// The NSW estimator publishes this exact pair with the same precision as the
// labelled register. Verify independently, but retain GEMS' full-precision ACOP.
async function corroborateFujitsu(expected: Meta, signal: AbortSignal) {
  const response = await fetch("https://estimator-sfg-rac-prd.energy.nsw.gov.au/commercial_hvac/metadata", {
    method: "POST", cache: "no-store", redirect: "error", signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ brand: fujitsu.record.Brand, model: nswPair }),
  });
  if (!response.ok) return fail("GEMS_UNAVAILABLE");
  const data = await response.json();
  if (data?.brand !== fujitsu.record.Brand || data.model !== nswPair || data.ExpDate !== fujitsu.record.ExpDate ||
    data["Product Class"] !== expected["Product Class"] || data["Product Class Number"] !== "8" ||
    data["Product Type"] !== expected["Product Type"] || data["Installation Type"] !== expected.Configuration2 ||
    !requiredRatingKeys.every(field => numeric(data[field]) && (Number(data[field]) === Number(expected[field]) ||
      (field === "Rated ACOP" && matchesRoundedLegacy(data[field], expected[field]))))) return fail("GEMS_UNAVAILABLE");
}

// During a confirmed outage, use only full catalogue codes listed by NSW.
// NSW replaces "/" with "-" in model pairs. Preserve every other character,
// including revision suffixes, and never search using just one component.
const nswCode = (s: string) => s.toUpperCase().replace(/\s/g, "").replace(/[\/\\]/g, "-");
const nswEndpoint = "https://estimator-sfg-rac-prd.energy.nsw.gov.au/commercial_hvac";
const nswBrands = (brand: string) => {
  if (brand === "fujitsu general") return ["FUJITSU GENERAL", "FUJITSU"];
  if (brand === "samsung") return ["SAMSUNG", "SAMSUNG ELECTRONICS"];
  if (brand === "actron air") return ["ACTRON AIR"];
  if (brand === "emerald") return ["EMERALD", "EMERALD ENERGY"];
  return [brand.toUpperCase()];
};
const unavailable = () => fail("GEMS_UNAVAILABLE");

// No user-provided URL, arbitrary search term, or account data goes to NSW.
function createNswRecovery(now: () => number) {
  const products = new Map<string, (typeof catalogue.products)[number]>();
  for (const product of catalogue.products) {
    const brand = brandKey(product.brand);
    if (conservativeRegistrationIds(product.brand, product.model) ||
        (brand === "mitsubishi heavy industries" && product.systemType === "ducted")) continue;
    products.set(formattedPairKey(brand, product.model), product);
  }
  const names = new Map<string, { at: number; values: string[] }>();
  const list = boundedSingleFlight(async brand => {
    const cached = names.get(brand);
    if (cached && now() >= cached.at && now() - cached.at < 3_600_000) return cached.values;
    const values = await withinDeadline(1800, async signal => {
      const response = await fetch(nswEndpoint + "/brands/" + encodeURIComponent(brand) + "/models", {
        cache: "no-store", redirect: "error", signal,
      });
      if (!response.ok) return unavailable();
      const data: unknown = await response.json();
      if (!Array.isArray(data) || !data.length || data.length >= 10000 ||
          data.some(value => typeof value !== "string" || !value.trim())) return unavailable();
      return data as string[];
    });
    names.set(brand, { at: now(), values });
    return values;
  }, now);
  type Result = { schemaVersion: 1; meta: Meta; brand: string; model: string; source: string;
    verifiedAt: number; expiresAt: number; outageFallback: "nsw-estimator" };
  const cache = new Map<string, Result>();
  const read = boundedSingleFlight(async key => {
    const product = products.get(key);
    if (!product) return unavailable();
    const prior = cache.get(key);
    if (prior && now() >= prior.verifiedAt && prior.expiresAt > now()) return prior;
    const result = await withinDeadline(3400, async signal => {
      const brand = brandKey(product.brand);
      const matches = new Set([product.model, ...product.modelAliases].filter(name =>
        !catalogueComponents.has(brand + ":" + compact(name))).map(nswCode));
      const entries = await Promise.all(nswBrands(brandKey(product.brand)).map(async brand =>
        (await list(brand)).filter(model => matches.has(nswCode(model))).map(model => ({ brand, model }))));
      const exact = entries.flat();
      if (exact.length !== 1) return unavailable();
      const target = exact[0];
      const response = await fetch(nswEndpoint + "/metadata", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(target), signal, cache: "no-store", redirect: "error",
      });
      if (!response.ok) return unavailable();
      const row = await response.json();
      const verifiedAt = now();
      const expiry = registrationExpiry(row?.ExpDate);
      const type = product.systemType === "ducted" ? "Ducted" : "Non Ducted";
      const classes = product.systemType === "ducted" ? ["10", "11"] : ["8", "9"];
      if (!expiry || expiry <= verifiedAt || text(row.brand).toUpperCase() !== target.brand || row.model !== target.model ||
          row["Product Type"] !== type || row["Installation Type"] !== "Single Split System" ||
          !classes.includes(row["Product Class Number"]) ||
          row["Product Class"] !== "Class " + row["Product Class Number"] ||
          (row["Outdoor unit only"] != null && row["Outdoor unit only"] !== "No") ||
          (row.SubmitStatus != null && row.SubmitStatus !== "Approved") ||
          (row["Availability Status"] != null && row["Availability Status"] !== "Available") ||
          !requiredRatingKeys.every(field => numeric(row[field]) &&
            (positiveRatingKeys.has(field) ? Number(row[field]) > 0 : Number(row[field]) >= 0))) return unavailable();
      const meta: Meta = {
        brand: product.brand, model: product.model, "Product Type": type,
        "Product Class": row["Product Class"], Configuration2: row["Installation Type"],
      };
      for (const field of requiredRatingKeys) meta[field] = row[field];
      return { schemaVersion: 1 as const, brand: product.brand, model: product.model, meta,
        source: "NSW estimator metadata + NSW formula", outageFallback: "nsw-estimator" as const,
        verifiedAt, expiresAt: Math.min(expiry, verifiedAt + GEMS_INVENTORY_REVALIDATE_SECONDS * 1000) };
    });
    cache.set(key, result);
    return result;
  }, now);
  return (brand: string, model: string) => {
    const key = formattedPairKey(brand, model);
    return products.has(key) ? read(key) : unavailable();
  };
}

export function createGemsCalculationMetadata({
  fetchInventory = readGemsInventory, now = Date.now, wrapInventory = load => load, deadlineMs = DEADLINE_MS,
}: { fetchInventory?: FetchInventory; now?: () => number; wrapInventory?: (load: ReadInventory) => ReadInventory; deadlineMs?: number } = {}) {
  const recent = new Map<string, Inventory>();
  const recoveryBridges = new WeakSet<Inventory>();
  const lookupNsw = createNswRecovery(now);
  // Retain at most one verified inventory per catalogue brand. Empty or adverse
  // results are evidence too: an outage must not resurrect a withdrawn model.
  const lastInventory = new Map<string, Inventory>();
  const catalogueBrands = new Set(catalogue.products.map(product => brandKey(product.brand)));
  function rememberReviewedInventory(inventory: Inventory) {
    const prior = lastInventory.get(inventory.brand);
    if (catalogueBrands.has(inventory.brand) && (!prior || inventory.verifiedAt >= prior.verifiedAt)) {
      lastInventory.set(inventory.brand, inventory);
    }
  }
  // Keep corroboration out of the shared inventory cache. It never replaces
  // a successful registry response or prolongs the age of an expired inventory.
  let confirmedAt = -Infinity;
  const confirm = boundedSingleFlight(async () => {
    const candidate = selectCandidate(inventoryCandidates([fujitsu.record], fujitsuKey, now()), new Set([fujitsuPair]), now());
    if (now() < confirmedAt || now() - confirmedAt >= GEMS_INVENTORY_REVALIDATE_SECONDS * 1000) {
      await withinDeadline(2400, signal => corroborateFujitsu(candidate.meta, signal));
      confirmedAt = now();
    }
    return { candidate, verifiedAt: confirmedAt };
  }, now);
  // Coalesce inside the cache loader too: Next can start background revalidation independently of the request read.
  const load = boundedSingleFlight(async (brand) => {
    const previous = recent.get(brand);
    const age = previous ? now() - previous.verifiedAt : Infinity;
    if (previous && recoveryBridges.has(previous) && age >= 0 && age < GEMS_INVENTORY_REVALIDATE_SECONDS * 1000) return previous;
    const candidates = await withinDeadline(deadlineMs, async signal => inventoryCandidates(await fetchInventory(brandNames(brand), signal), brand, now()));
    const inventory: Inventory = { brand, verifiedAt: now(), candidates };
    if (Buffer.byteLength(JSON.stringify(inventory)) > MAX_INVENTORY_BYTES) return fail("GEMS_UNAVAILABLE");
    rememberReviewedInventory(inventory);
    recent.delete(brand);
    recent.set(brand, inventory);
    if (recent.size > MAX_RECENT_INVENTORIES) recent.delete(recent.keys().next().value!);
    return inventory;
  }, now);
  const readCached = wrapInventory(load);
  const read = boundedSingleFlight(brand => withinDeadline(deadlineMs + 100, async signal => {
    const inventory = await readCached(brand);
    signal.throwIfAborted();
    const age = now() - inventory?.verifiedAt;
    if (inventory?.brand !== brand || !Array.isArray(inventory?.candidates) || !Number.isSafeInteger(inventory.verifiedAt) || !Number.isFinite(age) || age < 0) return fail("GEMS_UNAVAILABLE");
    rememberReviewedInventory(inventory);
    if (age < GEMS_INVENTORY_MAX_AGE_MS) return inventory;
    // SWR may return a hard-expired entry while load is already refreshing it.
    // Join that refresh, or reuse its just-completed result without extending its age.
    const refreshed = recent.get(brand);
    const refreshedAge = refreshed ? now() - refreshed.verifiedAt : Infinity;
    if (refreshed && refreshedAge >= 0 && refreshedAge < GEMS_INVENTORY_REVALIDATE_SECONDS * 1000) {
      recoveryBridges.add(refreshed);
      return refreshed;
    }
    const fresh = await load(brand);
    recoveryBridges.add(fresh);
    return fresh;
  }), now);

  return async function lookup(rawBrand: string | null, rawModel: string | null, options: { registrationEstimate?: boolean } = {}) {
    const brand = text(rawBrand);
    const model = text(rawModel);
    if (rawBrand === null || rawModel === null || rawBrand.length > 100 || rawModel.length > 160 || /[\x00-\x1f\x7f]/.test(rawBrand + rawModel)
      || !brandSyntax.test(brand) || !modelSyntax.test(model) || compact(brand).length < 2 || compact(model).length < 3) return fail("GEMS_INVALID_REQUEST");
    const key = brandKey(brand);
    const identity = modelIdentity(key, model);
    if (!identity) return fail("GEMS_INVALID_REQUEST");
    const related = aliases.get(`${key}:${identity}`);
    const identities = related ? new Set(related) : new Set([identity]);
    const registrationIds = conservativeRegistrationIds(brand, model);
    // Older clients interpret provider failures as permission to use a single bundled row.
    if (registrationIds && !options.registrationEstimate) return fail("GEMS_MODEL_CONFLICT");
    let inventory: Inventory;
    let savedRegistrations = false;
    try {
      inventory = await read(key);
    } catch (error) {
      if (!(error instanceof GemsCalculationMetadataError && error.feedsOffline)) throw error;
      const prior = lastInventory.get(key);
      const reviewedRinnai = key === "rinnai" && registrationIds && options.registrationEstimate;
      const reviewedFujitsu = key === fujitsuKey && identity === fujitsuPair;
      const reviewedMhi = reviewedPairForIdentity(key, identity);
      if (reviewedRinnai || reviewedMhi || (prior && !reviewedFujitsu)) {
        // Never replace newer registry evidence with the bundled snapshot, even
        // when that evidence is absence, withdrawal, incomplete data or conflict.
        const capturedAt = Date.parse(reviewedMhi ? "2026-11-26T00:00:00Z" : rinnai.capturedAt);
        inventory = prior && (!reviewedRinnai || prior.verifiedAt >= capturedAt) ? prior : {
          brand: key, verifiedAt: capturedAt,
          candidates: inventoryCandidates((reviewedMhi ? mhiRecords : rinnai.records).map(({ resource, record }) => ({
            ...record, [GEMS_VERIFIED_INVENTORY_SOURCE]: resource as GemsSearchRecord[typeof GEMS_VERIFIED_INVENTORY_SOURCE],
          })), key, now()),
        };
        const age = now() - inventory.verifiedAt;
        if (!Number.isFinite(age) || age < 0 || age >= SNAPSHOT_MAX_AGE_MS) return fail("GEMS_UNAVAILABLE");
        if (inventory.candidates.some(row => identities.has(row.identity) && (row.state === "rejected"
          || (row.registryExpiresAt !== null && row.registryExpiresAt <= now())))) return fail("GEMS_MODEL_REJECTED");
        savedRegistrations = true;
      } else if (reviewedFujitsu) {
        const lastFujitsu = prior;
        if (options.registrationEstimate ||
            !["AOTG09KMTC/ASTG09KMTC", "ASTG09KMTC/AOTG09KMTC"].includes(model.toUpperCase().replace(/\s/g, ""))) throw error;
        const { candidate, verifiedAt } = await confirm(key);
        if (lastFujitsu) {
          // A more recent withdrawal, absence, conflict or different registration is a veto.
          const evidence = lastFujitsu.candidates.filter(row => identities.has(row.identity));
          if (evidence.some(row => row.state === "rejected" || (row.registryExpiresAt !== null && row.registryExpiresAt <= now()))) {
            return fail("GEMS_MODEL_REJECTED");
          }
          if (evidence.some(row => row.registration !== candidate.registration || row.registryExpiresAt !== candidate.registryExpiresAt)) {
            return fail("GEMS_MODEL_CONFLICT");
          }
          const previous = selectCandidate(evidence, identities, now());
          if (previous.registration !== candidate.registration || previous.registryExpiresAt !== candidate.registryExpiresAt ||
            !requiredRatingKeys.every(field => Number(previous.meta[field]) === Number(candidate.meta[field])) ||
            !descriptorKeys.every(field => canonicalDescriptor(field, String(previous.meta[field])) ===
              canonicalDescriptor(field, String(candidate.meta[field])))) return fail("GEMS_UNAVAILABLE");
        }
        const expiresAt = Math.min(verifiedAt + GEMS_INVENTORY_REVALIDATE_SECONDS * 1000, candidate.registryExpiresAt ?? 0);
        if (now() >= expiresAt) return fail("GEMS_UNAVAILABLE");
        return { schemaVersion: 1 as const, meta: candidate.meta, brand: candidate.meta.brand, model: candidate.meta.model,
          source: SOURCE, verifiedAt, expiresAt, corroboratedBy: "NSW estimator", registration: candidate.registration,
          snapshotAt: fujitsu.capturedAt };
      } else {
        if (options.registrationEstimate || registrationIds) throw error;
        return lookupNsw(key, model);
      }
    }
    const current = now();
    const maxAgeExpiry = inventory.verifiedAt + (savedRegistrations ? SNAPSHOT_MAX_AGE_MS : GEMS_INVENTORY_MAX_AGE_MS);
    if (current >= maxAgeExpiry) return fail("GEMS_UNAVAILABLE");
    const matches = inventory.candidates.filter(row => identities.has(row.identity));
    if (savedRegistrations && matches.some(row => !row.registryExpiresAt || !row.registration)) return fail("GEMS_MODEL_INCOMPLETE");
    if (registrationIds && matches.some(row => row.state !== "rejected" && (row.registryExpiresAt === null || current < row.registryExpiresAt)
      && (!row.registration || !registrationIds.includes(row.registration)))) return fail("GEMS_MODEL_CONFLICT");
    // Estimate over every reviewed registration, not a resolution of their disagreement.
    const candidates = registrationIds
      ? registrationIds.map(registration => {
        const evidence = matches.filter(row => row.registration === registration);
        if (GEMS_AIRCON_RESOURCE_IDS.some(resource => !evidence.some(row => row.resource === resource
          && row.state !== "rejected" && row.registryExpiresAt !== null && current < row.registryExpiresAt
          // The labelled export omits input power; its other ratings must corroborate the detailed export.
          && ratingKeys.every(field => (resource === GEMS_AIRCON_RESOURCE_IDS[0] && field === "Input Power") || numeric(row.meta[field]))))) return fail("GEMS_MODEL_INCOMPLETE");
        return selectCandidate(evidence, identities, current);
      })
      : [selectCandidate(inventory.candidates, identities, current)];
    const candidate = candidates[0];
    const reviewed = reviewedPairForIdentity(key, identity);
    if (reviewed?.requireExactRecord) {
      if (candidate.registration !== reviewed.registration) return fail("GEMS_MODEL_CONFLICT");
      if (!matches.some(row => row.reviewedLabel && row.complete && row.state === "eligible" && row.registryExpiresAt && current < row.registryExpiresAt
        && canonicalDescriptor("Phase", String(row.meta.Phase)) === reviewed.phase)) return fail("GEMS_MODEL_INCOMPLETE");
    }
    const evidenceExpiries = registrationIds ? matches.filter(row => row.state !== "rejected"
      && row.registryExpiresAt !== null && current < row.registryExpiresAt).map(row => row.registryExpiresAt!) : [];
    const expiresAt = Math.min(maxAgeExpiry, ...(savedRegistrations ? [current + GEMS_INVENTORY_REVALIDATE_SECONDS * 1000] : []),
      ...candidates.map(row => row.registryExpiresAt ?? Infinity), ...evidenceExpiries);
    // Validate the response now, but expose the actual registry evidence date
    // separately and never extend its freshness or registration expiry.
    return { schemaVersion: 1 as const, meta: candidate.meta, brand: candidate.meta.brand, model: candidate.meta.model,
      source: SOURCE, verifiedAt: savedRegistrations ? current : inventory.verifiedAt, expiresAt,
      ...(savedRegistrations ? { snapshotAt: new Date(inventory.verifiedAt).toISOString(), outageFallback: "saved-verified-registrations" as const } : {}),
      ...(registrationIds ? { registrationEstimate: { policy: "lower-total-v1" as const,
        candidates: candidates.map(row => ({ registration: row.registration!, meta: row.meta })) } } : {}) };
  };
}
