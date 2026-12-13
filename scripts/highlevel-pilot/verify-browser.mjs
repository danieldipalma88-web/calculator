import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { readFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startCalculatorQa, qaModels } from "../qa-calculator-server.mjs";
import { createPilot, installers } from "./server.mjs";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE_PATH || "playwright");
const chrome = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
  (existsSync(chrome) ? chrome : undefined) });
const output = resolve("outputs/highlevel-local");
await mkdir(output, { recursive: true });
const btn = (page, name) => page.getByRole("button", { name, exact: true });
// Wait for the debounced local save between actions, not just its last status label.
const ready = page => page.waitForFunction(() => window.__calculatorCanRefresh?.());
const money = amount => amount.toLocaleString("en-AU", { style: "currency", currency: "AUD" });
async function preview(page, template) {
  await ready(page);
  await btn(page, "Preview full quote").first().click();
  const dialog = page.locator("dialog[open]");
  if (template) await dialog.locator("select").selectOption(template);
  await btn(dialog, "Review draft").click();
  await dialog.locator(".sheet").waitFor();
  return dialog;
}

async function run(key, width, mode) {
  const pilot = key && createPilot(key, { example: mode === "sample" });
  const qa = await startCalculatorQa({ pilot });
  const ctx = await browser.newContext({ viewport: { width, height: width < 500 ? 844 : 960 },
    hasTouch: width < 500, serviceWorkers: "block" });
  const calls = [], errors = [], outside = [];
  const sales = mode === "sales";
  if (sales) await ctx.addCookies([{ name: "qa-role", value: "sales", url: qa.origin }]);
  const snapshot = () => qa.snapshot(sales ? "sales" : "admin");
  await ctx.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== qa.origin) { outside.push(url.origin); return route.abort(); }
    calls.push(url.pathname);
    return route.continue();
  });
  const page = await ctx.newPage();
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(7000);
  const waitSaved = async n => {
    const deadline = Date.now() + 7000;
    while (snapshot().rows.length !== n && Date.now() < deadline) await delay(40);
    await page.waitForFunction(() => window.__calculatorCloudSaveState?.tone === "saved");
    await page.waitForFunction(n => document.querySelectorAll("#currentOptionBody [data-row-id]").length === n, n);
    await page.waitForFunction(() => !window.__calculatorHasPendingQuoteRequest());
    await ready(page);
    assert.equal(snapshot().rows.length, n);
  };
  try {
    await page.goto(qa.origin);
    await page.locator("#certRebateMeta").filter({ hasText: "Verified NSW backup" }).waitFor();
    await ready(page);
    const initial = await page.locator("#certRebateValue").innerText();
    assert.ok(!calls.some(path => path.startsWith("/local-quote/")));
    if (mode === "ordinary") {
      await page.locator("#essPostcode").fill("2170");
      await page.locator("#essPostcode").press("Tab");
      await page.locator("#certRebateValue").filter({ hasText: "$423.34" }).waitFor();
      await ready(page);
      await page.locator('#standardCalculatorSection button[onclick="addToQuote()"]').click();
      await page.locator("#quoteNameModalInput").fill("Manual quote");
      await page.locator("#quoteNameModalSubmit").click();
      await waitSaved(1);
      assert.equal(await page.locator(".pilot-preview").count(), pilot ? 1 : 0);
      assert.ok(!calls.some(path => path.startsWith("/local-quote/")));
      const { finalInc, rebate, unitInc } = snapshot().rows[0];
      return { initial, finalInc, rebate, unitInc, requests: Object.fromEntries([...new Set(calls)].map(
        path => [path, calls.filter(p => p === path).length])),
        writes: qa.events.filter(event => event.type === "write").length };
    }

    if (sales) {
      const contact = installers[key].contacts[1];
      await page.locator("#ductedTab").click();
      await page.locator("#brand").selectOption("Fujitsu");
      await page.locator("#productSearchInput").fill(qaModels.ducted);
      await page.locator("#productSearchList [role=option]").filter({ hasText: qaModels.ducted }).click();
      await page.locator("#replacementBtn").click();
      await page.locator("#certRebateMeta").filter({ hasText: "replacement" }).waitFor();
      await ready(page);
      await page.evaluate(() => {
        document.getElementById("customer").value = "Previous customer";
        document.getElementById("address").value = "Previous address";
        document.getElementById("date").value = "2025-01-01";
      });
      await btn(page, "New quote from contact").click();
      const dialog = page.locator("dialog[open]");
      await dialog.locator("input").fill(key === "green" ? "ja-sam" : "ge-casey");
      await dialog.getByText(/No matching contacts/).waitFor();
      await dialog.locator("input").fill(contact.phone.replaceAll(" ", ""));
      await dialog.locator(".contact").filter({ hasText: contact.email }).click();
      await btn(dialog, "Create local quote").click();
      await dialog.waitFor({ state: "hidden" });
      assert.equal(await page.locator("#essPostcode").inputValue(), contact.postcode);
      await page.locator("#certRebateMeta").filter({ hasText: "Verified NSW backup" }).waitFor();
      await page.locator('#standardCalculatorSection button[onclick="addToQuote()"]').click();
      await waitSaved(1);
      const [row] = snapshot().rows;
      assert.equal(row.state.businessId, installers[key].id);
      assert.equal(row.optionName, contact.name);
      assert.equal(row.state.customer, "");
      assert.equal(row.state.address, "");
      assert.equal(row.state.date, "");
      assert.equal(row.model, qaModels.ducted);
      assert.equal(row.postcode, contact.postcode);
      const review = await preview(page);
      assert.match(await review.innerText(), /Ducted System Quote \(Replacement Install\)/);
      assert.equal(await review.locator(".amount strong").innerText(), money(row.finalInc));
      assert.equal(await review.locator(".deposit").count(), 0);
      assert.equal(qa.snapshot().rows.length, 0);
      assert.doesNotMatch(await review.innerText(), /commission|profit|margin|labour/i);
      await page.screenshot({ path: resolve(output, key + "-ducted-" + width + ".png") });
      console.log("PASS", key, width, "restricted sales, new contact, ducted replacement", money(row.finalInc));
      return;
    }

    const before = snapshot();
    const count = qa.events.filter(e => e.type === "write").length;
    const dialog = await preview(page, "back");
    const expected = installers[key];
    assert.ok((await dialog.innerText()).includes(expected.name));
    assert.equal(await dialog.locator(".amount strong").innerText(), "$1,895.00");
    assert.match(await dialog.locator(".rebate").innerText(), /423\.34/);
    assert.equal(await dialog.locator(".deposit").count(), key === "green" ? 1 : 0);
    assert.ok(await dialog.evaluate(el => [el, el.querySelector("main"), el.querySelector(".sheet")].every(
      part => part.scrollWidth <= part.clientWidth + 1) && el.offsetHeight <= innerHeight));
    await page.screenshot({ path: resolve(output, key + "-split-" + width + ".png") });
    await dialog.locator("summary").click();
    assert.match(await dialog.locator("details").innerText(), /contact.model_number_1/);
    const downloaded = page.waitForEvent("download");
    await btn(dialog, "Download draft").click();
    const path = resolve(output, key + "-sample.html");
    await (await downloaded).saveAs(path);
    const html = await readFile(path, "utf8");
    assert.match(html, /\$1,895\.00/);
    assert.match(html, /AOTG09KMTC\/ASTG09KMTC/);
    assert.doesNotMatch(html, /commission|profit|margin:.*%.*profit|labour|<script|HighLevel|contact\.model|unitInc|fetch\(/i);
    assert.deepEqual(snapshot(), before);
    assert.equal(qa.events.filter(e => e.type === "write").length, count);
    qa.faults.signedOut = true;
    await btn(dialog, "Download draft").click();
    await dialog.locator("#message").filter({ hasText: /verify/ }).waitFor();
    assert.equal(await btn(dialog, "Download draft").isEnabled(), true);
    qa.faults.signedOut = false;
    await btn(dialog, "Close").click();
    await page.locator("#essPostcode").fill("2170");
    await page.locator("#essPostcode").press("Tab");
    await page.locator("#certRebateValue").filter({ hasText: "$423.34" }).waitFor();
    await page.locator('#standardCalculatorSection button[onclick="addToQuote()"]').click();
    await waitSaved(2);
    await btn(page, "Adjust totals").first().click();
    await page.locator("#currentOptionCustomerTotal").fill("4600.01");
    const save = page.waitForResponse(r => r.url().includes("/api/calculator-data") && r.request().method() !== "GET");
    await page.locator('button[onclick="saveCurrentQuoteTotals()"]').click();
    assert.ok((await save).ok());
    await waitSaved(2);
    const copy = snapshot();
    await preview(page, "extended");
    assert.equal(await dialog.locator(".amount strong").innerText(), "$4,600.01");
    assert.equal(await dialog.locator(".item").count(), 2);
    assert.match(await dialog.innerText(), /Installed package/);
    assert.deepEqual(snapshot(), copy);
    await btn(dialog, "Close").click();
    await btn(page, "+ Add option").click();
    await page.locator("#quoteNameModalInput").fill("Alternative");
    await page.locator("#quoteNameModalSubmit").click();
    await page.locator("#quoteChoicesStatus").filter({ hasText: "Option saved." }).waitFor();
    await page.locator(".quoteChoiceSelect").last().click();
    await page.locator('#standardCalculatorSection button[onclick="addToQuote()"]').click();
    await waitSaved(3);
    const alternatives = snapshot();
    await btn(page, "Preview full quote").last().click();
    await dialog.locator("select").selectOption("back");
    await btn(dialog, "Review draft").click();
    await dialog.locator(".sheet").waitFor();
    assert.equal(await dialog.locator(".item").count(), 1);
    assert.equal(await dialog.locator(".amount strong").innerText(), "$1,895.00");
    await btn(dialog, "Close").click();
    await preview(page, "extended");
    assert.equal(await dialog.locator(".amount strong").innerText(), "$4,600.01");
    await btn(dialog, "Close").click();
    await page.locator(".quoteChoiceTotal strong").first().evaluate(el => { el.textContent = "$4,600.02"; });
    await btn(page, "Preview full quote").first().click();
    await dialog.getByText(/check its total/).waitFor();
    assert.equal(await btn(dialog, "Download draft").count(), 0);
    assert.deepEqual(snapshot(), alternatives);
    console.log("PASS", key, width, "split, download, auth loss, adjusted two-system total, stale display");
  } catch (error) {
    console.error(await page.locator("dialog[open]").allInnerTexts(), errors, snapshot().rows.map(r => [r.model, r.finalInc, r.state.finalInc]));
    throw error;
  } finally {
    await ctx.close();
    await qa.close();
    assert.deepEqual(outside, []);
    assert.deepEqual(errors, []);
    assert.ok(!calls.some(p => /send|workflow|opportunit|invoice|delivery/.test(p)));
  }
}

try {
  const baseline = await run(null, 1280, "ordinary");
  assert.deepEqual(await run("green", 1280, "ordinary"), baseline);
  console.log("PASS: ordinary load, rebate, add and save identical", baseline);
  for (const [key, width] of [["green", 1280], ["jimmy", 390]]) {
    await run(key, width, "sample");
    await run(key, width, "sales");
  }
} finally { await browser.close(); }
