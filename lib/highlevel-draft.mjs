// Read-only projection of one option. This module has no CRM or database client.
export class DraftError extends Error {}
function check(ok, reason) {
  if (!ok) throw new DraftError(reason);
}
const stale = "This option differs from the saved quote. Finish saving or reopen the latest version.";
const invalid = "Check the saved equipment price, rebate and customer total before previewing.";
const currency = new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" });
export const money = cents => currency.format(cents / 100);

function cents(value) {
  check(typeof value === "number" || (typeof value === "string" && /^\d+(\.\d+)?$/.test(value)), invalid);
  const scaled = Number(value) * 100;
  const n = Math.round(scaled);
  // Tolerate binary floating-point noise, not a fractional cent or a missing value.
  check(Number.isSafeInteger(n) && scaled >= 0 && Math.abs(scaled - n) < 0.000001, invalid);
  return n;
}
export function searchContacts(business, query) {
  const text = query.toLowerCase().trim();
  const phone = text.replace(/\D/g, "");
  return business.contacts.filter(contact => [contact.name, contact.email].some(value => value.toLowerCase().includes(text))
    || (phone && contact.phone.replace(/\D/g, "").includes(phone))).slice(0, 8);
}

// Mirror quoteInfoExtras for saved rows, then check against the calculator's own projection.
const addonNames = new Map([
  ["addonExtraPipeRun", "Extra 5m pipe run"],
  ["addonCondensatePump", "Condensate pump"],
  ["addonWallMountDoubleTriple", "Wall mount double/triple storey"],
  ["addonRoofCeilingRun", "Roof or ceiling run"]
]);
function savedExtras({state, installAddons}) {
  const reason = "Check the saved installation extras.";
  const ids = state.installAddons;
  const quantities = state.installAddonQuantities ?? {};
  check(ids == null || (Array.isArray(ids) && ids.every(id => addonNames.has(id))), reason);
  check(installAddons == null || (Array.isArray(installAddons) &&
    installAddons.every(value => typeof value === "string")), reason);
  check(Object.keys(quantities).every(key => key === "addonExtraPipeRun"), reason);
  const count = Number(quantities.addonExtraPipeRun ?? 0);
  check(Number.isSafeInteger(count) && count >= 0, reason);
  const labels = (installAddons ?? []).map(label => label.replace(/[\r\n\t]+/g," ").trim()).filter(Boolean);
  const extras = [];
  for (const [key, name] of addonNames) {
    const qty = key === "addonExtraPipeRun" ? count : 0;
    if (ids?.includes(key) || qty > 0) extras.push(qty > 1 ? name + " x " + qty : name);
  }
  if (!ids) extras.push(...labels);
  else if (labels.length) check(JSON.stringify(extras) === JSON.stringify(labels), reason);
  if (state.systemType === "ducted" && state.airtouch === "yes") {
    extras.push("AirTouch controller");
    for (const field of ["zones", "sensors"]) {
      if (Number(state[field]) > 0) extras.push(Math.floor(Number(state[field])) + " " + field);
    }
  }
  return extras;
}

function project(row, requestLine, business, customer) {
  const state = row.state;
  check(state?.businessId === business.id && state.businessName === business.name &&
    state.businessOperatingState === "NSW", "Wrong or unverified installer. Open the original workspace.");
  check(row.postcode === customer.postcode && state.postcode === customer.postcode &&
    (!state.address || state.address === customer.address), "The installation address or postcode does not match this contact.");
  check(["split", "ducted"].includes(state.systemType) && row.type?.toLowerCase() === state.systemType,
    "This pilot supports split and ducted systems only.");
  check(typeof row.model === "string" && typeof row.brand === "string" && row.model && row.brand &&
    [row.series, row.size].every(v => v == null || typeof v === "string") &&
    row.model === state.model && row.brand === state.brand &&
    ["New", "Replacement"].includes(row.install) && row.install.toLowerCase() === state.installType,
    "Confirm the model and installation type before previewing.");
  // Adjust totals shares the amount equally, so saved line prices can have
  // fractional cents. Keep the original amounts until the option is summed.
  const price = row.finalInc;
  check(Number.isFinite(price) && price > 0 && cents(price.toFixed(2)) === cents(state.finalInc), invalid);
  const rebate = cents(row.rebate);
  check(cents(state.rebate) === rebate &&
    cents(row.unitInc) > 0 && cents(state.unitPriceInc) === cents(row.unitInc), invalid);
  check(!rebate || (state.rebatesEnabled === true && state.rebateScheme === "nsw_ess"), invalid);
  check(requestLine?.id === row.id && requestLine.version === row.syncUpdatedAt &&
    requestLine.model === row.model && requestLine.install === row.install &&
    price === requestLine.price && rebate === cents(requestLine.rebate), stale);

  const extras = savedExtras(row);
  check(JSON.stringify(requestLine.extras) === JSON.stringify(extras), stale);
  return {
    brand: row.brand, model: row.model, size: row.size, series: row.series,
    type: state.systemType, install: row.install === "New" ? "New Install" : "Replacement",
    price: cents(price.toFixed(2)), rebate, extras, estimatedRegistration: Boolean(state.rebateRegistrationEstimate)
  };
}

function draftContact(business, option, request) {
  const contact = business.contacts.find(c => c.id === request.contactId);
  const saved = option.highLevelSite;
  check(contact && contact.name === option.name &&
    (!saved || (saved.businessId === business.id && saved.contactId === contact.id)),
    "Choose the matching contact for this quote.");
  // Keep old clients on the original full-address path. A quote-only location
  // never updates the CRM, and must still match every priced row below.
  if (request.site === undefined) {
    check(contact.address && contact.email, "Confirm the installation details before previewing.");
    return contact;
  }
  const { address, postcode } = request.site || {};
  check(typeof postcode === "string" && /^(?!0000)\d{4}$/.test(postcode) &&
    (!contact.postcode || contact.postcode === postcode), "Check the installation postcode against the contact and saved quote.");
  check(typeof address === "string" && address.length <= 240 && !/[\x00-\x1f<>]/.test(address),
    "Enter a street and suburb or leave the address blank.");
  const line = address.trim();
  const embedded = line.match(/\b(\d{4})(?:,? Australia)?$/i)?.[1];
  check(!embedded || embedded === postcode, "The address and postcode do not match.");
  return { ...contact, postcode, address: line && !embedded ? line + " " + postcode : line };
}

export function prepareDraft(business, { rows, options }, request) {
  check(request?.businessId === business.id, "This quote is in another workspace.");
  const matches = options.filter(option => option.id === request.optionId);
  check(matches.length === 1, stale);
  const [option] = matches;
  const familyId = x => x.quoteFamilyId || x.id;
  const family = options.filter(item => familyId(item) === familyId(option));
  const ids = new Set(family.map(item => item.id));
  check(!family.some(item => item.wonAt) && !rows.some(row => ids.has(row.optionId) && row.wonAt),
    "An option has already been accepted. Won quotes are locked.");
  const selected = rows.filter(row => row.optionId === option.id)
    .sort((a, b) => (a.quotePosition ?? Infinity) - (b.quotePosition ?? Infinity));
  check(selected.length > 0 && selected.length === request.lines?.length &&
    new Set(selected.map(row => row.id)).size === selected.length &&
    option.name === request.name && (option.quoteOptionName || "Option 1") === request.optionName, stale);
  const contact = draftContact(business, option, request);
  const lines = selected.map((row, i) => project(row, request.lines[i], business, contact));
  const display = currency.format(selected.reduce((n, row) => n + row.finalInc, 0));
  const total = cents(display.replace(/[$,]/g, ""));
  const rebate = lines.reduce((n, line) => n + line.rebate, 0);
  check(Number.isSafeInteger(rebate) && total > 0 && money(total) === display, invalid);
  const bundled = lines.reduce((n, line) => n + line.price, 0) !== total ||
    lines.some((line, i) => Math.abs(line.price - selected[i].finalInc * 100) > 0.000001);
  if (bundled) lines.forEach(line => { line.price = null; });
  check(money(total) === request.displayedTotal && money(rebate) === request.displayedRebate, stale);
  const ducted = lines[0].type === "ducted";
  check(lines.every(line => line.type === lines[0].type && (!ducted || line.install === lines[0].install)),
    "There is no matching template for a mixed installation. Preview a single installation type.");
  const extended = lines.some(line => line.extras.some(extra => /pipe run|roof or ceiling/i.test(extra)));
  const expected = ducted ? (lines[0].install === "Replacement" ? "replacement" : "new") : null;
  const key = expected || request.template;
  check(ducted ? (!request.template || request.template === key) :
    (key === "extended" || (key === "back" && !extended)), "Select a compatible installation template.");
  const template = {
    back: "Split System Quote (Back To Back)", extended: "Split System Quote (Extended Run)",
    new: "Ducted System Quote (New Install)", replacement: "Ducted System Quote (Replacement Install)"
  }[key] + business.suffix;

  // Stage a mapping, never write contact fields. A single brand or three slots cannot
  // represent every job; in those cases keep the complete system list on the job only.
  const fields = {};
  if (lines.length <= 3 && lines.every(line => line.brand === lines[0].brand)) {
    fields["contact.brand"] = lines[0].brand;
    lines.forEach((line, i) => {
      fields["contact.model_number_" + (i + 1)] = line.model;
      fields["contact.install_" + (i + 1) + "_type"] = line.install;
    });
  }
  return {
    business: business.title || business.name, contact, template, optionName: request.optionName,
    reference: business.prefix + "-" + String(option.id).replace(/[^a-z0-9]/gi, "").slice(-12),
    lines, bundled, total, rebate, fields, pipeline: business.pipeline, folder: business.folder,
    // Only Green Energy's back-to-back document has verified deposit terms.
    deposit: business.key === "green" && key === "back" ? Math.round(total / 10) : null
  };
}
