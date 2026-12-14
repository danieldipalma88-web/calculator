import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { startCalculatorQa } from "../qa-calculator-server.mjs";
import { withHighLevelControls, businesses, callbackUrl } from "../../lib/highlevel.ts";
import { prepareDraft, searchContacts } from "../../lib/highlevel-draft.mjs";
import { createPilot } from "./server.mjs";

// Fake installer app and mock callback. Never open the provider or load a live customer.
const install = new URL("https://marketplace.gohighlevel.com/v2/oauth/chooselocation");
install.search = new URLSearchParams({client_id:"test-calculator", scope:"contacts.readonly users.readonly",
  redirect_uri:callbackUrl}).toString();
Object.assign(process.env, { HIGHLEVEL_ENABLED:"1", HIGHLEVEL_CLIENT_SECRET:"fictional",
  HIGHLEVEL_COOKIE_KEY:randomBytes(32).toString("hex"), HIGHLEVEL_INSTALL_URL:install.href });
const { chromium, webkit } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");
const safari = process.argv.includes("--webkit");
const uid = "synthetic-pilot";
const email = "admin@example.test";
process.env.HIGHLEVEL_PILOT_HASH = createHash("sha256").update(uid + ":" + email).digest("hex");
process.env.HIGHLEVEL_PILOT_USER = "synthetic-assignee";
const browser = safari ? await webkit.launch() : await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ?
  {executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH} : {channel:"chrome"});
const btn = (p, name) => p.getByRole("button", {name,exact:true});
try {
  for (const isOwner of [false,true]) for (const company of businesses) {
    const pilot = createPilot(company.key);
    pilot.business = structuredClone(pilot.business);
    const extended = company.key === "jimmy";
    if (extended) Object.assign(pilot.example.rows[0].state, {
      installAddons:["addonCondensatePump"], installAddonQuantities:{addonExtraPipeRun:2}
    });
    const actorId = isOwner ? "synthetic-owner" : uid;
    if (isOwner) Object.assign(process.env,{
      HIGHLEVEL_OWNER_HASH:createHash("sha256").update(actorId + ":" + email).digest("hex"),
      HIGHLEVEL_OWNER_USER:"synthetic-owner-subject", HIGHLEVEL_OWNER_EMAIL:"owner-crm@example.test"
    });
    pilot.decorate = html => withHighLevelControls(html,company,actorId,email,isOwner ? "admin" : "salesperson",isOwner);
    const qa = await startCalculatorQa({pilot});
    const mobile = extended || isOwner;
    const page = await browser.newPage({viewport: {width: mobile ? 390 : 1240, height:844},
      isMobile:mobile,hasTouch:mobile,serviceWorkers:"block"});
    page.setDefaultTimeout(8000);
    const calls = [], failures = [];
    let authorised = false;
    let managed = false;
    let pendingDetail;
    page.on("pageerror", e => failures.push(e.message));
    try {
      await page.context().route("**/*",async route => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.href === install.href) return route.fulfill({body:"Fictional provider",contentType:"text/html"});
        if (url.origin !== qa.origin) { failures.push(url.origin); return route.abort(); }
        if (["/quote-preview.mjs","/quote-preview.css"].includes(url.pathname)) {
          calls.push(url.pathname);
          return route.fulfill({path:"public" + url.pathname,contentType:url.pathname.endsWith("css")?"text/css":"text/javascript"});
        }
        if (!url.pathname.startsWith("/api/quote-crm/")) return route.continue();
        const action = url.pathname.slice("/api/quote-crm/".length);
        const body = req.postDataJSON();
        calls.push(action);
        if (body.account !== "admin@example.test" || body.viewing !== body.account || body.businessId !== pilot.business.id) {
          failures.push("Identity mismatch"); return route.abort();
        }
        if (action === "connect") return route.fulfill({json:{url:install.href}});
        if (!authorised && !managed) return route.fulfill({status:401,json:{reconnect:true}});
        if (action === "search" && body.query === "") return route.fulfill({json:extended ? [] : {managed,businessSearch:true}});
        if (action === "search") return route.fulfill({json:searchContacts(pilot.business,body.query)});
        if (action === "contact") {
          const contact = pilot.business.contacts.find(item=>item.id === body.contactId);
          if (pendingDetail) await pendingDetail.promise;
          return route.fulfill({json:contact});
        }
        if (action === "disconnect") { authorised = false; return route.fulfill({json:{disconnected:true}}); }
        if (action === "preview") {
          const c = pilot.business.contacts[0];
          if (body.confirmedAddress !== c.address || body.confirmedPhone !== c.phone || body.confirmedEmail !== c.email)
            failures.push("Wrong contact");
          return route.fulfill({json:prepareDraft(pilot.business,qa.snapshot(),body)});
        }
        failures.push(action); return route.abort();
      });
      await page.goto(qa.origin);
      await page.waitForFunction(() => window.__calculatorCanRefresh?.());
      const before = qa.snapshot();
      assert.deepEqual(calls,[]);
      await btn(page,"GoHighLevel").click();
      const dialog = page.locator("dialog[open]");
      const signIn = btn(dialog,"Sign in to GoHighLevel");
      await signIn.waitFor();
      assert.ok((await dialog.innerText()).includes(isOwner ? "owner-crm@example.test" : email));
      assert.ok(!calls.includes("connect"));
      const [popup] = await Promise.all([page.waitForEvent("popup"),signIn.click()]);
      await popup.waitForURL(install.href);
      assert.equal(await popup.evaluate(() => window.opener === null),true);
      await popup.close();
      await btn(dialog,"Continue").click();
      await dialog.getByRole("status").waitFor();
      assert.deepEqual(qa.snapshot(), before);
      authorised = true;
      await btn(dialog,"Continue").click();
      const search = dialog.getByRole("searchbox");
      await search.waitFor();
      assert.equal(await search.getAttribute("placeholder"),extended ? "Search assigned contacts" : "Search business contacts");
      await btn(dialog,"Close").click();
      await btn(page,"Preview full quote").click();
      await search.waitFor();
      assert.equal(await search.inputValue(),"");
      assert.equal(await search.getAttribute("placeholder"),pilot.example.options[0].name);
      await search.fill(pilot.business.contacts[0].name);
      await dialog.locator(".contact").first().click();
      assert.equal(await dialog.locator("#siteAddress").inputValue(),pilot.business.contacts[0].address);
      assert.equal(await dialog.locator("#sitePostcode").inputValue(),"2170");
      assert.ok(!await dialog.locator("#sitePostcode").isEditable());
      await btn(dialog,"Confirm contact").click();
      if (extended) assert.equal(await dialog.locator('option[value="back"]').count(),0);
      await dialog.locator("select").selectOption(extended ? "extended" : "back");
      await btn(dialog,"Review draft").click();
      assert.equal(await dialog.locator(".amount strong").innerText(),"$1,895.00");
      if (extended) assert.match(await dialog.locator(".sheet").innerText(), /Extra 5m pipe run x 2, Condensate pump/);
      assert.ok(await dialog.locator(".sheet footer").innerText().then(t=>t.startsWith("Draft only.")));
      await btn(dialog,"Close").click();
      await btn(page,"GoHighLevel").click();
      await btn(dialog,"Disconnect HighLevel").click();
      await dialog.waitFor({state:"hidden"});
      assert.equal(authorised,false);
      if (isOwner && company.key === "green") {
        managed = true;
        const start = calls.length;
        await btn(page,"GoHighLevel").click();
        await search.waitFor();
        assert.equal(await search.getAttribute("placeholder"),"Search business contacts");
        assert.equal(await btn(dialog,"Disconnect HighLevel").count(),0);
        assert.equal(await signIn.count(),0);
        await btn(dialog,"Close").click();
        await btn(page,"Preview full quote").click();
        await search.fill(pilot.business.contacts[0].name);
        await dialog.locator(".contact").first().click();
        await btn(dialog,"Confirm contact").click();
        await dialog.locator("select").selectOption("back");
        await btn(dialog,"Review draft").click();
        assert.equal(await dialog.locator(".amount strong").innerText(),"$1,895.00");
        await btn(dialog,"Close").click();
        assert.deepEqual(calls.slice(start).filter(c=>!c.startsWith("/")),["search","search","search","preview"]);
        console.log("PASS Green owner direct read-only search and quote preview without OAuth");
      }
      assert.deepEqual(failures,[]);
      assert.deepEqual(qa.snapshot(),before);
      if (!extended) {
        if (!isOwner) authorised = true;
        const [first,other] = pilot.business.contacts;
        const original = structuredClone(first);
        Object.assign(first,{address:"",postcode:""});
        await btn(page,"Preview full quote").click();
        await search.fill(first.name);
        await dialog.locator(".contact").first().click();
        const code = dialog.locator("#sitePostcode");
        const address = dialog.locator("#siteAddress");
        await code.waitFor();
        assert.equal(await code.inputValue(),"2170");
        assert.equal(await address.inputValue(),"");
        await btn(dialog,"Confirm contact").click();
        await dialog.locator("select").selectOption("back");
        await btn(dialog,"Review draft").click();
        assert.equal(await dialog.locator(".amount strong").innerText(),"$1,895.00");
        assert.match(await dialog.locator(".who").innerText(),/installation postcode\s+2170/i);
        await btn(dialog,"Close").click();
        assert.deepEqual(qa.snapshot(),before);

        await btn(page,"GoHighLevel").click();
        await search.fill(first.name);
        pendingDetail = Promise.withResolvers();
        await dialog.locator(".contact").first().click();
        await dialog.getByText("Checking contact...").waitFor();
        await search.fill(other.name);
        await dialog.locator(".contact").first().click();
        const done = page.waitForResponse(response=>response.url().endsWith("/quote-crm/contact"));
        pendingDetail.resolve();
        pendingDetail = null;
        await done;
        assert.equal(await address.inputValue(),other.address);
        await search.fill(first.name);
        await dialog.locator(".contact").first().click();
        await code.waitFor();
        assert.equal(await code.inputValue(),"");
        assert.equal(await address.inputValue(),"");
        await btn(dialog,"Create quote").click();
        await dialog.getByText("Enter a four-digit installation postcode.").waitFor();
        const manual = isOwner ? "18 Example St, Blacktown NSW 2148" : "";
        if (manual) await address.fill(manual);
        else await code.fill("2148");
        assert.equal(await code.inputValue(),"2148");
        assert.ok(await dialog.evaluate(el=>el.scrollWidth <= el.clientWidth + 1));
        await btn(dialog,"Create quote").click();
        await dialog.waitFor({state:"hidden"});
        assert.equal(await page.locator("#essPostcode").inputValue(),"2148");
        assert.equal(await page.locator("#address").inputValue(),"");
        await page.waitForFunction(()=>window.__calculatorCanRefresh?.());
        const saved = qa.snapshot();
        const added = saved.options.find(opt=>opt.highLevelSite);
        assert.deepEqual(added?.highLevelSite,{businessId:pilot.business.id,contactId:first.id,postcode:"2148",address:manual});
        assert.deepEqual(saved.rows,before.rows);
        assert.deepEqual(saved.options.filter(opt=>opt.id !== added.id),before.options);
        assert.deepEqual(failures,[]);
        Object.assign(first,original);
        console.log("PASS",mobile ? "mobile manual address" : "desktop postcode only","draft, race, new quote persistence, existing quote unchanged");
      }
      console.log("PASS",company.key,"on-demand launcher, simulated sign-in, contact selection, preview, disconnect, no quote changes");
    } catch (e) { console.error(calls,failures,await page.locator("dialog[open]").allInnerTexts()); throw e; }
    finally { await page.close(); await qa.close(); }
  }
} finally { await browser.close(); }
