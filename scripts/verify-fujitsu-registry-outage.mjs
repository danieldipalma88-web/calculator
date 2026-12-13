import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import { createFrontendCalculator } from "./monitor-nsw-postcodes-helpers.mjs";
import backup from "../services/nsw-rebate-backup/api/calculate.mjs";
register("./monitor-nsw-postcodes-loader.mjs", import.meta.url);
const { createGemsCalculationMetadata: create } = await import("../lib/gems-calculation-metadata.ts");
const { record } = JSON.parse(await readFile(new URL("../lib/gems-aac8714.json", import.meta.url)));
const model = "AOTG09KMTC/ASTG09KMTC";
const brand = "Fujitsu General";
const official = {
  brand: "FUJITSU GENERAL", model: "AOTG09KMTC-ASTG09KMTC", ExpDate: "2030-03-31",
  "Product Class": "Class 8", "Product Class Number": "8", "Product Type": "Non Ducted",
  "Installation Type": "Single Split System", "Cooling Capacity": "2.500", "Heating Capacity": "3.200",
  "Input Power": "0.53", "Rated AEER": "4.701", "Rated ACOP": "4.835",
  "Residential TCSPF_mixed": "6.755", "Residential HSPF_mixed": "4.975", "Residential HSPF_cold": "4.548",
  "Residential tcec_cold": "97.000", "Residential tcec_hot": "452.000", "Residential tcec_mixed": "155.000",
  "Residential thec_cold": "920.000", "Residential thec_hot": "51.000", "Residential thec_mixed": "351.000"
};
const original = globalThis.fetch;
let clock = Date.parse("2026-12-13T22:30:28Z");
let state = [503, 503], confirmation = official, calls = 0;
const provider = () => create({now: () => clock});
const unavailable = p => assert.rejects(p, {code:"GEMS_UNAVAILABLE"});
globalThis.fetch = async (url, init) => {
  if (new URL(url).hostname === "data.gov.au") {
    const value = state[Number(decodeURIComponent(url).includes("d4e17a35"))];
    if (value === "timeout") return new Promise((_,reject) =>
      init.signal.addEventListener("abort", () => reject(init.signal.reason), {once:true}));
    if (typeof value === "number") return new Response(null, {status:value});
    return Response.json({success:true,result:{records:value}});
  }
  assert.equal(url,"https://estimator-sfg-rac-prd.energy.nsw.gov.au/commercial_hvac/metadata");
  assert.equal(init.redirect, "error");
  assert.deepEqual(JSON.parse(init.body), {brand:official.brand, model:official.model});
  calls++;
  return Response.json(confirmation);
};
try {
  const lookup = provider();
  const [bridged,reverse] = await Promise.all([lookup(brand,model),lookup("Fujitsu","ASTG09KMTC / AOTG09KMTC")]);
  assert.equal(calls,1);
  assert.deepEqual(bridged,reverse);
  assert.equal(bridged.registration,"AAC8714");
  assert.equal(bridged.meta["Rated ACOP"],"4.8352");
  assert.equal(bridged.expiresAt - bridged.verifiedAt,300000);
  await unavailable(lookup(brand,"AOTG12KMTC/ASTG12KMTC"));
  await unavailable(lookup("Other",model));
  await unavailable(lookup(brand,"AOTG09KMTC"));
  await unavailable(lookup(brand,model,{registrationEstimate:true}));
  assert.equal(calls,1);
  state = [403,403];
  const beforeDenied = calls;
  assert.deepEqual(await provider()(brand,model),bridged);
  assert.equal(calls,beforeDenied + 1, "Paired denials still require independent NSW confirmation");
  confirmation = { ...official, model: "WRONG" };
  await unavailable(provider()(brand,model));
  confirmation = official;
  for (state of [[403,[record]],[[record],403],[403,500],[401,401]]) await unavailable(provider()(brand,model));
  for (state of [[403,503],[503,[]],[503,[record]],[503,400],[503,200]]) await unavailable(provider()(brand,model));
  assert.equal(calls,beforeDenied + 2);
  state = [502,504];
  for (const field of Object.keys(official)) {
    confirmation = {...official,[field]:"999"};
    await unavailable(provider()(brand,model));
  }
  confirmation = official;
  const before = calls;
  clock += 300000;
  assert.equal((await lookup(brand,model)).verifiedAt,clock);
  assert.equal(calls,before+1);
  state = [[],[record]];
  clock += 6000;
  const recovered = await lookup(brand,model);
  assert.equal(recovered.corroboratedBy,undefined);
  assert.deepEqual(recovered.meta,bridged.meta);
  const frontend = await createFrontendCalculator({fetch:async (url, init) => {
    if (new URL(url).hostname === "of-sfg-rac-prd.energy.nsw.gov.au") throw new TypeError("offline");
    assert.equal(new URL(url).hostname,"rebate-portal-nsw-backup.vercel.app");
    return backup.fetch(new Request(url,init));
  }});
  for (const installType of ["new","replacement"]) {
    const calculate = metadata => frontend.calculate({postcode:"2146",installType,metadata,airConditionerType:"non_ducted_single_split_system"});
    const actual = await calculate(bridged.meta);
    const normal = await calculate(recovered.meta);
    assert.ok(actual.prc > 0 && actual.esc > 0);
    assert.equal(actual.esc,normal.esc);
    assert.equal(actual.prc,normal.prc);
    console.log("2146",installType,actual.esc,"ESC",actual.prc,"PRC");
  }
  state = [[],[{...record, SubmitStatus:"Cancelled"}]];
  await assert.rejects(lookup(brand,model),{code:"GEMS_MODEL_REJECTED"});
  state = [503,503];
  await assert.rejects(lookup(brand,model),{code:"GEMS_MODEL_REJECTED"});
  for (const [extra, code] of [
    [{ ...record, SubmitStatus:"Cancelled" }, "GEMS_MODEL_REJECTED"],
    [{ ...record, "Registration Number":"AAC9999" }, "GEMS_MODEL_CONFLICT"],
    [{ ...record, ExpDate:"2026-11-01" }, "GEMS_MODEL_REJECTED"]
  ]) {
    const mixed = provider();
    state = [[extra], [record]];
    await mixed(brand,model);
    state = [503,503];
    await assert.rejects(mixed(brand,model), {code});
  }
  state = ["timeout","timeout"];
  assert.equal((await provider()(brand,model)).corroboratedBy,"NSW estimator");
  console.log("PASS: both feeds offline, exact NSW corroboration, isolated aliases, mismatch, withdrawal, recovery, 2146 parity.");
} finally { globalThis.fetch = original; }
