import assert from "node:assert/strict";
import ts from "typescript";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import * as draft from "../../lib/highlevel-draft.mjs";
import { createPilot } from "./server.mjs";

// Exercise both actual handlers with isolated environment, cookies, CRM and DB transports.
const env = {};
function compile(file, dependencies, fetch) {
  const source = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const exports = {};
  new Function("exports", "require", "fetch", "process", source)(exports, key => {
    assert.ok(Object.hasOwn(dependencies, key), key);
    return dependencies[key];
  }, fetch, { env });
  return exports;
}
const sales = { id: "test-calc-user", email: "staff@example.test" };
const owner = { id: "test-owner", email: "owner@example.test" };
const salesSubject = "test-highlevel-user";
const ownerSubject = "test-highlevel-owner";
let user = sales, subject = salesSubject;
const scopes = "contacts.readonly users.readonly";
const privateToken = "pit-fictional-readonly-green-owner";
let account, location, member, locked, profile, grant, contact, saved, offline;
const calls = [], reads = [], cookies = new Map();
let role = "salesperson";
cookies.set("sb-calculator-auth-token", { value: "untouched" });
const jar = {
  get: k => cookies.get(k),
  set(k, value, options) {
    assert.match(k, /^__Secure-calc-hl-(owner-)?(state|green|jimmy)$/);
    assert.equal(options.path, "/api/quote-crm");
    assert.ok(options.secure && options.httpOnly && options.sameSite === "lax");
    if (!options.maxAge) cookies.delete(k);
    else cookies.set(k, { value });
  }
};
const db = {
  auth: { getUser: async () => ({ data: { user: account } }) },
  from(table) {
    reads.push(table);
    const filters = {};
    let columns;
    return {
      select(value) { columns = value; return this; },
      eq(k,v) { filters[k] = v; return this; },
      async single() {
        if (table === "businesses") {
          assert.equal(filters.id, location.id);
          assert.equal(account.id, owner.id);
          return {data: {id:location.id, name:location.name, operating_state:member ? "NSW" : "VIC"}};
        }
        assert.equal(filters.email, user.email);
        if (table === "approved_users") return { data: { business_id: null, is_locked: locked, role } };
        if (table === "approved_user_businesses") return { data: member && filters.business_id === location.id ? {business_id: location.id} : null };
        assert.equal(table, "user_calculator_data");
        assert.equal(filters.user_id, user.id);
        assert.equal(columns, "items:data->installerMasterQuoteLogV1,options:data->installerQuoteOptionDefsV1");
        return { data: { items: JSON.stringify(saved.rows), options: JSON.stringify(saved.options) } };
      }
    };
  }
};
const api = compile("lib/highlevel.ts", { "node:crypto": { ...await import("node:crypto") } }, async (url, init) => {
  const { origin, pathname } = new URL(url);
  calls.push(pathname);
  assert.equal(origin, "https://services.leadconnectorhq.com");
  assert.equal(init.cache, "no-store");
  assert.equal(init.redirect, "error");
  assert.equal(init.headers.Version, "v3");
  if (offline) return new Response("not available", { status: 503 });
  if (pathname === "/oauth/token") {
    assert.equal(init.method, "POST");
    assert.equal(init.body.get("grant_type"), "authorization_code");
    assert.equal(init.body.get("redirect_uri"), api.callbackUrl);
    assert.equal(init.body.get("client_secret"), env.HIGHLEVEL_CLIENT_SECRET);
    return Response.json(grant);
  }
  const privateRead = init.headers.Authorization === "Bearer " + privateToken;
  if (privateRead) {
    assert.equal(user, owner);
    assert.equal(location.key, "green");
    assert.ok(["/contacts/search", "/contacts/" + contact.id].includes(pathname));
  } else assert.equal(init.headers.Authorization, "Bearer " + grant.access_token);
  if (pathname === "/contacts/search") {
    assert.equal(init.method, "POST");
    const query = JSON.parse(init.body);
    assert.equal(query.locationId, location.location);
    assert.equal(query.pageLimit,10);
    if (location.key === "green" && (privateRead || profile.permissions.assignedDataOnly === false)) {
      assert.ok(!Object.hasOwn(query,"filters"));
    } else assert.deepEqual(query.filters, [{ field: "assignedTo", operator: "eq", value: subject }]);
    // Simulate an over-permissive provider. The server must still enforce the boundaries itself.
    return Response.json({ contacts: [contact,
      { ...contact, id:"customer102", assignedTo:"otherid1" },
      { ...contact, id:"customer103", assignedTo:null },
      { ...contact, id:"customer104", locationId:api.businesses.find(b=>b !== location).location },
      { ...contact, id:"customer105", deleted:true }, { ...contact, id:"customer106", locationId:null }] });
  }
  assert.equal(init.method || "GET", "GET");
  if (pathname === "/users/" + subject) return Response.json(profile);
  if (pathname === "/contacts/" + contact.id) return Response.json({contact});
  throw new Error("Unexpected CRM endpoint: " + pathname);
});
const routes = compile("app/api/quote-crm/[action]/route.ts", {
  "node:crypto": { randomBytes },
  "next/headers": { cookies: async () => jar },
  "../../../../lib/admin": { isOwnerEmail: email => email === owner.email },
  "../../../../lib/supabase/server": { createSupabaseServerClient: async () => db },
  "../../../../lib/highlevel": api, "../../../../lib/highlevel-draft.mjs": draft
}, () => assert.fail("Unexpected network access"));
const host = api.calculatorOrigin;
const context = action => ({ params: Promise.resolve({ action }) });
const post = (action, changes = {}, origin = host) => routes.POST(new Request(host + "/api/quote-crm/" + action, {
  method: "POST", headers: { origin, "Content-Type": "application/json" },
  body: JSON.stringify({ businessId: location.id, account: user.email, viewing: user.email, query: "test", ...changes })
}), context(action));
const begin = async () => {
  const url = new URL((await (await post("connect")).json()).url);
  assert.equal(url.origin, "https://marketplace.gohighlevel.com");
  assert.equal(url.searchParams.get("scope"), scopes);
  assert.equal(url.searchParams.get("redirect_uri"), api.callbackUrl);
  assert.ok(!url.href.includes(env.HIGHLEVEL_CLIENT_SECRET));
  return url.searchParams.get("state");
};
const finish = state => routes.GET(new Request(api.callbackUrl + "?code=synthetic&state=" + state), context("callback"));
const expect = async (result, status) => {
  const r = await result;
  assert.equal(r.status, status);
  assert.equal(r.headers.get("cache-control"), "private, no-store");
  assert.doesNotMatch(await r.clone().text(), /synthetic-token|test-private|privateNotes|secret-cost|pit-fictional|Bearer /);
  return r;
};
location = api.businesses[0];
await expect(post("connect"), 404);
assert.equal(reads.length, 0);
const url = new URL("https://marketplace.gohighlevel.com/v2/oauth/chooselocation");
url.search = new URLSearchParams({ client_id:"calculator-test", scope: scopes, redirect_uri:api.callbackUrl }).toString();
Object.assign(env, { HIGHLEVEL_INSTALL_URL: url.href, HIGHLEVEL_CLIENT_SECRET: "test-private", HIGHLEVEL_ENABLED: "1",
  HIGHLEVEL_COOKIE_KEY: randomBytes(32).toString("hex") });
assert.equal(api.configuration(),null);
env.HIGHLEVEL_PILOT_HASH = createHash("sha256").update(user.id + ":" + user.email).digest("hex");
env.HIGHLEVEL_PILOT_USER = subject;
for (const bad of [url.href + "+contacts.write", url.href.replace("marketplace.", "other."), url.href.replace("callback", "other")]) {
  env.HIGHLEVEL_INSTALL_URL = bad;
  assert.equal(api.configuration(), null);
}
env.HIGHLEVEL_INSTALL_URL = url.href;
const {key} = api.configuration();
const html = readFileSync("index.html", "utf8");
assert.equal(api.withHighLevelControls(html, {...location, id:"another"},user.id,user.email,role,false), html);
assert.equal(api.withHighLevelControls(html, {...location, name:"another"},user.id,user.email,role,false), html);
assert.equal(api.withHighLevelControls(html,location,"administrator",user.email,role,false), html);
assert.equal(api.withHighLevelControls(html,location,user.id,"another@example.test",role,false), html);
const ownerHtml = () => api.withHighLevelControls(html,location,owner.id,owner.email,"admin",true);
assert.equal(ownerHtml(),html);
env.HIGHLEVEL_OWNER_HASH = createHash("sha256").update(owner.id + ":" + owner.email).digest("hex");
env.HIGHLEVEL_OWNER_EMAIL = "crm-owner@example.test";
env.HIGHLEVEL_OWNER_USER = salesSubject;
assert.equal(ownerHtml(),html);
env.HIGHLEVEL_OWNER_USER = ownerSubject;
assert.equal(api.withHighLevelControls(html,location,owner.id,owner.email,"admin",false),html);
assert.equal(api.withHighLevelControls(html,location,sales.id,sales.email,"admin",false),html);
assert.equal(api.withHighLevelControls(html,location,owner.id,owner.email,"salesperson",true),html);
assert.equal(api.withHighLevelControls(html,location,"unknown",owner.email,"admin",true),html);
assert.match(ownerHtml(), /crm-owner@example\.test/);
const sealed = api.seal(key, "state", {expires: Date.now() + 10000, subject});
assert.equal(api.unseal(key, "state", sealed).subject, subject);
assert.equal(api.unseal(key, "session", sealed), null);
assert.equal(api.unseal(key, "state", "xx" + sealed.slice(3)), null);
assert.equal(api.unseal(key, "state", api.seal(key, "state", { expires: Date.now()-1 })), null);
for (const isOwner of [false,true]) for (location of api.businesses) {
  user = isOwner ? owner : sales;
  role = isOwner ? "admin" : "salesperson";
  subject = isOwner ? ownerSubject : salesSubject;
  const crmEmail = isOwner ? env.HIGHLEVEL_OWNER_EMAIL : user.email;
  account = user; locked = false; member = true; offline = false;
  const decorated = api.withHighLevelControls(html, location, user.id, user.email,role,isOwner);
  assert.equal(decorated.split("Preview full quote").length, 2);
  assert.equal(decorated.split("GoHighLevel").length, 2);
  profile = { email: crmEmail, id: subject, roles:{locationIds:[location.location]}, permissions:{contactsEnabled:true, assignedDataOnly:false} };
  grant = { userId: subject, scope: scopes, userType: "Location", access_token:"synthetic-token", expires_in:86400, locationId:location.location };
  saved = createPilot(location.key).example;
  const [row] = saved.rows, [option] = saved.options;
  Object.assign(row.state, {businessName:location.name, businessId:location.id});
  row.privateNotes = "secret-cost";
  const [firstName,lastName] = option.name.split(" ");
  contact = { id:"customer101", assignedTo:subject, locationId:location.location, firstName, lastName,
    postalCode:"2170", address1:"4 Example Road", city:"Liverpool", state:"NSW", country:"AU",
    email:"customer@example.test", phone:"0400000000", privateNotes:"private" };
  const before = structuredClone(saved);
  const count = calls.length;
  await expect(post("send"),404);
  const rightRole = role;
  role = isOwner ? "salesperson" : "admin"; await expect(post("connect"),403); role = rightRole;
  await expect(post("connect", {viewing:isOwner ? sales.email : owner.email}),403);
  const otherState = await begin();
  account = { ...user, id:"different-id" };
  for (const action of ["connect", "disconnect", "search", "contact", "preview"]) await expect(post(action),403);
  await expect(finish(otherState),403);
  account = user;
  await expect(post("connect", {}, "https://another.example"),403);
  await expect(post("search",{viewing:"someone@example.test"}),403);
  await expect(post("search",{businessId:"other"}),403);
  await expect(post("search"),401);
  member = false; await expect(post("connect"),403); member = true;
  locked = true; await expect(post("connect"),403); locked = false;
  account = null; await expect(post("connect"),403); account = user;
  const stale = await begin();
  await expect(finish(isOwner ? "owner-wrong" : "wrong"),403); await expect(finish(stale),403);
  assert.equal(calls.length, count);
  grant.locationId = "wrong-location"; await expect(finish(await begin()),403); grant.locationId = location.location;
  grant.userType = "Company"; await expect(finish(await begin()),403); grant.userType = "Location";
  grant.approvedLocations = api.businesses.map(b=>b.location);
  await expect(finish(await begin()),403);
  grant.approvedLocations = [location.location];
  for (const bulk of [true, "true", null]) {
    grant.isBulkInstallation = bulk;
    await expect(finish(await begin()),403);
  }
  grant.isBulkInstallation = location.key === "green" ? false : undefined;
  grant.userId = isOwner ? salesSubject : ownerSubject; await expect(finish(await begin()),403); grant.userId = subject;
  grant.scope += " contacts.write"; await expect(finish(await begin()),403); grant.scope = scopes;
  profile.email = isOwner ? owner.email : env.HIGHLEVEL_OWNER_EMAIL; await expect(finish(await begin()),403); profile.email = crmEmail;
  profile.roles = {type:"agency",restrictSubAccount:false,locationIds:[]};
  await expect(finish(await begin()),403);
  profile.roles = {locationIds:[location.location]};
  const state = await begin();
  await expect(finish(state),200);
  await expect(finish(state),403);
  const k = "__Secure-calc-hl-" + (isOwner ? "owner-" : "") + location.key;
  assert.ok(!cookies.get(k).value.includes("synthetic-token"));
  const health = calls.length;
  const green = location.key === "green";
  assert.deepEqual(await (await expect(post("search",{query:""}),200)).json(),green ? {businessSearch:true} : []);
  assert.equal(calls.length,health);
  profile.roles.locationIds = []; await expect(post("search"),403); profile.roles.locationIds = [location.location];
  profile.permissions.contactsEnabled = false; await expect(post("search"),403); profile.permissions.contactsEnabled = true;
  member = false; await expect(post("search"),403); member = true;
  offline = true; await expect(post("search"),503); offline = false;
  const results = await (await expect(post("search",{businessSearch:true,locationId:"otherlocation"}),200)).json();
  assert.deepEqual(results.map(c=>c.id),green ? ["customer101","customer102","customer103"] : ["customer101"]);
  assert.equal(results[0].address,"4 Example Road, Liverpool NSW 2170");
  const fullContact = contact;
  contact = { ...fullContact, address:fullContact.address1, address1:undefined, country:undefined };
  assert.equal((await (await expect(post("search"),200)).json())[0].address,results[0].address);
  contact = { ...contact, city:"", state:"", postalCode:"", address:"4 Example Road, Liverpool NSW 2170" };
  const detail = async () => (await expect(post("contact",{contactId:contact.id}),200)).json();
  assert.equal((await detail()).postcode,"2170");
  contact.address = "";
  assert.equal((await detail()).address,"");
  contact.postalCode = "2170";
  assert.equal((await detail()).postcode,"2170");
  contact.state = "QLD";
  assert.equal((await detail()).postcode,"");
  contact = fullContact;
  const request = { contactId:contact.id, confirmedAddress:results[0].address, confirmedEmail:contact.email,
    confirmedPhone:contact.phone, optionId:option.id, name:option.name, optionName:"Option 1", template:"back",
    displayedTotal:"$1,895.00", displayedRebate:"$423.34",
    lines:[{id:row.id, version:row.syncUpdatedAt, price:row.finalInc, rebate:row.rebate, model:row.model, install:row.install, extras:[]}] };
  assert.equal((await (await expect(post("preview",request),200)).json()).total, 189500);
  await expect(post("preview",{...request, displayedTotal:"$1,895.01"}),409);
  await expect(post("preview",{...request, confirmedAddress:"different"}),409);
  const postcodeOnly = { ...request, confirmedAddress:"", confirmedPostcode:"", site:{address:"",postcode:"2170"} };
  contact = { ...fullContact, address1:"", city:"", postalCode:"" };
  assert.equal((await (await expect(post("preview",postcodeOnly),200)).json()).contact.postcode,"2170");
  await expect(post("preview",{...postcodeOnly,site:{address:"",postcode:"2000"}}),409);
  contact = fullContact;
  await expect(post("preview",postcodeOnly),409);
  contact.locationId = api.businesses.find(b=>b !== location).location;
  await expect(post("contact",{contactId:contact.id}),403);
  await expect(post("preview",request),403);
  contact.locationId = location.location;
  contact.deleted = true; await expect(post("preview",request),403); delete contact.deleted;
  for (const assignment of ["other-user",null]) {
    contact.assignedTo = assignment;
    await expect(post("preview",request),green ? 200 : 403);
  }
  for (const restriction of [true,undefined,null,"false"]) {
    profile.permissions.assignedDataOnly = restriction;
    contact.assignedTo = subject;
    const matches = await (await expect(post("search",{businessSearch:true,managed:true}),200)).json();
    assert.deepEqual(matches.map(c=>c.id),[contact.id]);
    await expect(post("preview",request),200);
    contact.assignedTo = "other-user";
    await expect(post("contact",{contactId:contact.id}),403);
    await expect(post("preview",{...request,businessSearch:true}),403);
  }
  profile.permissions.assignedDataOnly = false;
  contact.assignedTo = subject;
  const otherKey = "__Secure-calc-hl-" + (isOwner ? "" : "owner-") + location.key;
  const otherSession = api.seal(key,"session",{uid:isOwner ? sales.id : owner.id, subject:isOwner ? salesSubject : ownerSubject,
    business:location.id,expires:Date.now()+60000,token:"synthetic-other"});
  cookies.set(otherKey,{value:otherSession});
  const ownTicket = cookies.get(k);
  cookies.set(k,{value:otherSession});
  await expect(post("search",{query:""}),401);
  cookies.set(k,ownTicket);
  await expect(post("disconnect"),200);
  assert.equal(cookies.get(otherKey).value,otherSession);
  cookies.delete(otherKey);
  await expect(post("search"),401);
  // The service credential must neither become a browser ticket nor authorise another actor/location.
  const pending = isOwner && location.key === "green" ? await begin() : null;
  env.HIGHLEVEL_GREEN_OWNER_CONTACTS_TOKEN = privateToken;
  const baseline = calls.length;
  if (pending) {
    await expect(finish(pending),403);
    await expect(post("connect"),409);
    await expect(post("disconnect"),409);
    await expect(post("search",{ viewing:sales.email }),403);
    await expect(post("search",{ businessId:"other" }),403);
    await expect(post("search",{},"https://other.example"),403);
    locked = true; await expect(post("search"),403); locked = false;
    member = false; await expect(post("search"),403); member = true;
    account = { ...owner, id:"unapproved" }; await expect(post("search"),403); account = owner;
    env.HIGHLEVEL_GREEN_OWNER_CONTACTS_TOKEN = "invalid"; await expect(post("search"),403);
    env.HIGHLEVEL_GREEN_OWNER_CONTACTS_TOKEN = privateToken;
    assert.equal(calls.length, baseline);
    const priorCookies = new Map(cookies);
    const check = await expect(post("search",{ query:"" }),200);
    assert.deepEqual(await check.json(),{managed:true,businessSearch:true});
    assert.deepEqual(calls.slice(baseline),["/contacts/search"]);
    assert.equal((await detail()).id,contact.id);
    assert.deepEqual(await (await expect(post("search"),200)).json(),results);
    assert.equal((await (await expect(post("preview",request),200)).json()).total,189500);
    await expect(post("preview",{...request, displayedTotal:"$1,895.01"}),409);
    contact.locationId = api.businesses[1].location; await expect(post("preview",request),403);
    contact.locationId = location.location;
    for (const assignment of [salesSubject,null]) {
      contact.assignedTo = assignment;
      assert.equal((await (await expect(post("preview",request),200)).json()).total,189500);
    }
    contact.assignedTo = ownerSubject;
    offline = true; await expect(post("search",{query:""}),503); offline = false;
    assert.deepEqual(priorCookies,cookies);
    assert.ok(!ownerHtml().includes(privateToken));
    console.log("PASS Green owner only: no agency grant, business-wide contacts, real probe, preview, no token/cookie exposure");
  } else {
    await expect(post("search",{query:"",managed:true}),401);
    await expect(post("preview",request),401);
    assert.equal(calls.length,baseline);
  }
  delete env.HIGHLEVEL_GREEN_OWNER_CONTACTS_TOKEN;
  await expect(post("search"),401);
  assert.deepEqual(saved,before);
  assert.equal(cookies.get("sb-calculator-auth-token").value, "untouched");
  console.log("PASS", role, location.key, "OAuth, scopes, session, membership, assignment, read-only preview and disconnect");
}
assert.ok(calls.every(path => ["/oauth/token","/contacts/search","/users/"+salesSubject,"/users/"+ownerSubject,"/contacts/customer101"].includes(path)));
console.log("No external requests, quote writes or dispatch methods.");
