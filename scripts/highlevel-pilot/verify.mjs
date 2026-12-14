import assert from "node:assert/strict";
import { createPilot, installers } from "./server.mjs";
import { DraftError, prepareDraft, searchContacts } from "../../lib/highlevel-draft.mjs";

const green = installers.green;
const jimmy = installers.jimmy;
const make = (key = "green") => {
  const { business, example } = createPilot(key);
  const [option] = example.options;
  const request = {
    businessId: business.id, optionId: option.id, name: option.name, optionName: "Option 1",
    contactId: business.contacts[0].id, displayedTotal: "$1,895.00", displayedRebate: "$423.34",
    lines: example.rows.map(row => ({ id: row.id, model: row.model, install: row.install,
      price: row.finalInc, rebate: row.rebate, version: row.syncUpdatedAt, extras: [] })),
    template: "back"
  };
  return { business, example, request, row: example.rows[0], option };
};
const run = ({ business, example, request }) => prepareDraft(business, example, request);
const rejects = fn => {
  const data = make();
  fn(data);
  assert.throws(() => run(data), DraftError);
};

for (const key of ["green", "jimmy"]) {
  const data = make(key);
  data.row.commissionInc = 999;
  data.row.netProfit = 321;
  const before = structuredClone(data);
  const result = run(data);
  assert.deepEqual(data, before);
  assert.equal(result.total, 189500);
  assert.equal(result.rebate, 42334);
  assert.equal(result.deposit, key === "green" ? 18950 : null);
  assert.equal(result.fields["contact.model_number_1"], data.row.model);
  assert.equal(result.fields["contact.install_1_type"], "New Install");
  assert.doesNotMatch(JSON.stringify(result), /profit|commission|labour|unitInc|nmi_number|optionId/i);
  data.request.template = "extended";
  data.row.installAddons = ["Extra 5m pipe run x 2"];
  data.row.state.installAddons = ["addonExtraPipeRun"];
  data.row.state.installAddonQuantities = {addonExtraPipeRun: 2};
  data.request.lines[0].extras = ["Extra 5m pipe run x 2"];
  assert.match(run(data).template, /Extended Run/);
  assert.deepEqual(run(data).lines[0].extras, ["Extra 5m pipe run x 2"]);
  data.row.installAddons = [];
  data.row.state.installAddons = [];
  assert.deepEqual(run(data).lines[0].extras, ["Extra 5m pipe run x 2"]);
  data.row.state.installAddonQuantities = {};
  delete data.row.state.installAddons;
  data.row.installAddons = ["Condensate pump"];
  data.request.lines[0].extras = ["Condensate pump"];
  assert.deepEqual(run(data).lines[0].extras, ["Condensate pump"]);
  data.row.installAddons = [];
  data.row.type = "Ducted";
  data.row.state.systemType = "ducted";
  data.row.state.airtouch = "yes";
  data.row.state.zones = "5";
  data.request.lines[0].extras = ["AirTouch controller", "5 zones"];
  data.request.template = undefined;
  assert.match(run(data).template, /Ducted System Quote \(New Install\)/);
  assert.deepEqual(run(data).lines[0].extras, ["AirTouch controller", "5 zones"]);
  data.row.install = data.request.lines[0].install = "Replacement";
  data.row.state.installType = "replacement";
  assert.match(run(data).template, /Replacement Install/);
}
assert.equal(searchContacts(green, "alex")[0].id, "ge-alex");
assert.equal(searchContacts(jimmy, "alex")[0].id, "ja-alex");
assert.equal(searchContacts(jimmy, "570 009")[0].name, "Sam Rivera");
assert.equal(searchContacts(green, "ja-alex@example.test").length, 0);
assert.throws(() => createPilot("elsewhere"));
for (const edit of [
  x => x.request.contactId = "ja-alex", x => x.request.contactId = "ge-casey",
  x => x.request.businessId = jimmy.id, x => x.row.state.businessId = jimmy.id,
  x => x.row.state.businessName = jimmy.name, x => x.row.postcode = "2000",
  x => x.row.state.address = "Different address", x => x.option.wonAt = Date.now(),
  x => x.row.wonAt = Date.now(), x => x.example.options.push({ id: "alt", quoteFamilyId: x.option.id, wonAt: 1 }),
  x => x.row.state.systemType = "multi_split", x => x.row.installAddons = ["Extra 5m pipe run"],
  x => x.row.state.installAddons = ["unknown"],
  x => { x.row.state.installAddons = ["addonRoofCeilingRun"]; x.request.lines[0].extras = ["Roof or ceiling run"]; },
  x => { x.row.state.installAddons = ["addonCondensatePump"]; x.row.installAddons = ["Roof or ceiling run"];
    x.request.lines[0].extras = ["Condensate pump"]; },
  x => x.request.template = "new", x => x.request.displayedTotal = "$1,895.01",
  x => x.request.displayedRebate = "$423.35", x => x.request.lines[0].version++,
  x => x.request.lines[0].price += 0.01, x => x.row.finalInc -= 0.01,
  x => x.row.rebate = undefined, x => x.row.finalInc = 0, x => x.row.unitInc = null,
  x => x.row.unitInc = 0, x => x.row.finalInc = NaN, x => x.row.state.finalInc = "0",
  x => x.request.lines.length = 0, x => x.request.lines.push(x.request.lines[0]),
  x => x.example.rows.push(structuredClone(x.row))
]) rejects(edit);

const partial = make();
partial.business = structuredClone(partial.business);
const customer = partial.business.contacts[0];
Object.assign(customer,{address:"",postcode:"",email:""});
partial.option.highLevelSite = { businessId:partial.business.id, contactId:customer.id, address:"", postcode:"2170" };
partial.request.site = {address:"",postcode:"2170"};
assert.equal(run(partial).contact.address,"");
assert.equal(run(partial).contact.postcode,"2170");
partial.request.site.address = "Unit 2, 4 Example Road, Liverpool";
assert.equal(run(partial).contact.address,"Unit 2, 4 Example Road, Liverpool 2170");
assert.equal(run(partial).total,189500);
assert.equal(customer.address,"");
for (const address of ["4 Road NSW 2100","<script>bad</script>","x".repeat(241)]) {
  partial.request.site.address = address;
  assert.throws(()=>run(partial), DraftError);
}
partial.request.site.address = "";
partial.option.highLevelSite.contactId = "different-id";
assert.throws(()=>run(partial), DraftError);
rejects(x=>x.request.site={postcode:"123",address:""});
rejects(x=>x.request.site={postcode:"2148",address:""});
rejects(x=>{x.request.site={postcode:"2170",address:""};x.row.state.address="Different location";});
rejects(x=>{x.request.site={postcode:"2170",address:""};x.option.highLevelSite={businessId:jimmy.id,contactId:x.request.contactId};});
const bundle = make();
bundle.example.rows.push({ ...bundle.row, id: "other", optionId: "other-option", finalInc: 9200 });
assert.equal(run(bundle).total, 189500);
for (const count of [2, 3, 4]) {
  const { row, example, request } = make();
  const each = 4600.01 / count;
  example.rows = [];
  request.lines = [];
  for (let i = 0; i < count; i++) {
    const r = structuredClone(row);
    r.id += i;
    r.state.finalInc = each.toFixed(2);
    r.finalInc = each;
    r.state.rebate = "0";
    r.rebate = 0;
    example.rows.push(r);
    request.lines.push({ id: r.id, model: r.model, price: each, rebate: 0, version: r.syncUpdatedAt, install: r.install, extras: [] });
  }
  request.displayedTotal = "$4,600.01";
  request.displayedRebate = "$0.00";
  const draft = prepareDraft(green, example, request);
  assert.equal(draft.total, 460001);
  assert.equal(draft.deposit, 46000);
  assert.equal(draft.bundled, true);
  assert.ok(draft.lines.every(line => line.price === null));
  assert.equal(draft.lines.length, count);
  assert.equal(Object.keys(draft.fields).length, count > 3 ? 0 : count * 2 + 1);
  example.rows[1].brand = example.rows[1].state.brand = "Other";
  assert.deepEqual(prepareDraft(green, example, request).fields, {});
}
console.log("PASS: two installers, template and contact mapping, pricing, fractional cents, data isolation and negative cases");
