import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startCalculatorQa, qaModels } from './qa-calculator-server.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
const baseline = execFileSync('git', ['show', 'c348dcd13980f8325598abd7b0f92e25aae845a5:index.html'], { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
const output = resolve('outputs/multi-rebate-layout-20261209');
await mkdir(output, { recursive: true });
const textIs = (page, id, value) => page.locator(id).filter({ hasText: value }).waitFor({ state: 'attached' });
async function click(locator) {
  await locator.evaluate((element) => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await locator.click();
}
async function waitFor(read, label) {
  for (let tries = 0; tries < 200; tries++) {
    if (await read()) return;
    await delay(50);
  }
  throw new Error('Timed out: ' + label);
}
const financials = (row) => Object.fromEntries(['model', 'postcode', 'install', 'unitInc', 'rebate', 'finalInc', 'labour', 'materialsInc', 'netProfit', 'salespersonCommissionInc', 'commissionInc'].map((key) => [key, row[key]]));
async function run(label, width) {
  const qa = await startCalculatorQa({ html: label === 'baseline' ? baseline : undefined });
  const context = await browser.newContext({ viewport: { width, height: 1000 }, serviceWorkers: 'block' });
  const external = [], errors = [];
  await context.route('**/*', (route) => {
    if (new URL(route.request().url()).origin === qa.origin) return route.continue();
    external.push(route.request().url());
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(qa.origin);
    await textIs(page, '#certRebateMeta', 'Verified NSW backup');
    await click(page.locator('#standardCalculatorSection button[onclick="addToQuote()"]'));
    await page.locator('#quoteNameModalInput').fill('QA existing quote');
    await page.locator('#quoteNameModalSubmit').click();
    await waitFor(() => qa.snapshot().rows.length === 1, 'saved sentinel quote');
    const sentinel = structuredClone(qa.snapshot().rows[0]);
    const storedPrices = qa.snapshot().raw.installerManagedPricesV1;
    await click(page.locator('#multiSplitTab'));
    await page.locator('#multiSplitBrand').selectOption('Rinnai');
    await page.locator('#multiSplitOutdoor option').filter({ hasText: qaModels.multi }).first().waitFor({ state: 'attached' });
    await page.locator('#multiSplitOutdoorSearchInput').fill(qaModels.multi);
    await page.locator('#multiSplitOutdoorSearchList [role=option]').filter({ hasText: qaModels.multi }).click();
    const postcode = page.locator('#multiSplitPostcode');
    await postcode.fill('');
    await postcode.pressSequentially('2550');
    await postcode.press('Tab');
    await click(page.locator('#multiSplitNewBtn'));
    const head = page.getByRole('combobox', { name: 'Indoor head 1 model' });
    if (!await head.count()) await page.locator('#multiSplitAddHeadBtn').click();
    await head.fill('HINRPX25M');
    await page.locator('#multiSplitIndoorModel0SearchList [role=option]').filter({ hasText: 'HINRPX25M' }).click();
    await click(page.getByRole('button', { name: 'Increase indoor head 1 quantity' }));
    await waitFor(() => JSON.parse(qa.snapshot().raw.installerEssSettingsV1 || '{}').postcode === '2550', 'existing debounced postcode save settles');
    await page.waitForLoadState('networkidle');
    const unpricedSnapshot = structuredClone(qa.snapshot());
    const unpricedBefore = qa.events.filter((event) => event.type === 'rebate').length;
    assert.equal(await page.locator('#multiSplitQuickRebateBtn').isEnabled(), true, 'Rebate works without any equipment prices');
    if (label === 'candidate') {
      assert.equal(await page.locator('#multiUnitPriceMissingMessage').isVisible(), false, 'No premature missing-price alert');
      assert.equal(await page.locator('#multiSplitOutdoorPriceInput').getAttribute('placeholder'), 'Not entered');
      assert.equal(await page.locator('#multiSplitTrialCard .multiPriceOptional').count(), 2);
      assert.match(await page.locator('#multiSplitOutdoorPriceInput').getAttribute('aria-label'), /optional for rebate/);
      assert.match(await page.locator('#multiIndoorPrice0').getAttribute('aria-label'), /optional for rebate/);
      assert.equal(await page.locator('#multiSplitOutdoorPriceChip').evaluate((e) => getComputedStyle(e).backgroundColor), 'rgb(255, 255, 255)');
    }
    if (label === 'candidate') qa.faults.delayRebateMs = 1200;
    await click(page.locator('#multiSplitQuickRebateBtn'));
    if (label === 'candidate') {
      await textIs(page, '#multiSplitRebateFreshness', 'Calculating rebate');
      assert.equal(await page.locator('#multiSplitAddToQuoteBtn').isDisabled(), true, 'Unpriced quote action waits for the in-flight rebate');
      assert.equal(await page.locator('#standardFloatingActionBar .floatingAdd').isDisabled(), true, 'Floating quote action also waits');
      // An existing caller must not replace the in-flight loading state with validation.
      await page.evaluate(() => addToQuote());
      await textIs(page, '#multiSplitRebateFreshness', 'Calculating rebate');
      assert.equal(await page.locator('#multiSplitQuickRebateBtn').isDisabled(), true, 'Validation cannot re-enable Calculate while running');
      await page.locator('#multiSplitQuickRebateBtn').press('Enter');
      assert.equal(await page.evaluate(() => multiSplitRebateLoading), true);
      assert.deepEqual(qa.snapshot(), unpricedSnapshot, 'In-flight validation never saves an unpriced quote');
    }
    await textIs(page, '#multiSplitRebateFreshness', 'Rebate up to date');
    qa.faults.delayRebateMs = 0;
    const unpricedResult = await page.locator('#multiSplitRebateValue').textContent();
    const unpricedCalls = qa.events.filter((event) => event.type === 'rebate').length - unpricedBefore;
    assert.equal(await page.locator('#multiSplitOutdoorPriceInput').inputValue(), '');
    assert.equal(await page.locator('#multiIndoorPrice0').inputValue(), '');
    assert.deepEqual(qa.snapshot(), unpricedSnapshot, 'Rebate-only calculation does not save or alter any quotes/prices');
    if (label === 'candidate') {
      await page.locator('#multiSplitTrialCard').screenshot({ path: resolve(output, `optional-prices-${width}.png`) });
      const eventsBeforeAttempt = structuredClone(qa.events);
      const addButton = width <= 800 ? page.locator('#standardFloatingActionBar .floatingAdd') : page.locator('#multiSplitAddToQuoteBtn');
      if (width <= 800) await page.locator('#multiSplitTab').scrollIntoViewIfNeeded();
      assert.equal(await addButton.isEnabled(), true, 'Unpriced quote action remains available to explain required prices');
      await click(addButton);
      await page.locator('#multiUnitPriceMissingMessage').waitFor({ state: 'visible' });
      assert.match(await page.locator('#multiUnitPriceMissingMessage').textContent(), /Equipment prices required for this quote:.*MON2H05B1LA.*HINRPX25M/);
      assert.equal(await page.locator('#quoteNameModal.open').count(), 0, 'Unpriced system cannot reach the save/name step');
      assert.deepEqual(qa.snapshot(), unpricedSnapshot, 'Quote guard does not mutate saved data');
      assert.deepEqual(qa.events, eventsBeforeAttempt, 'Missing-price feedback adds no calculation or write requests');
      // Returning to rebate-only work dismisses quote-specific validation.
      await click(page.locator('#multiSplitQuickRebateBtn'));
      await textIs(page, '#multiSplitRebateFreshness', 'Rebate up to date');
      assert.equal(await page.locator('#multiUnitPriceMissingMessage').isVisible(), false);
      await click(addButton);
      await page.locator('#multiUnitPriceMissingMessage').waitFor({ state: 'visible' });
    }
    for (const [selector, value] of [['#multiSplitOutdoorPriceInput', '1100'], ['#multiSplitIndoorRows .multiSplitPriceInput', '350']]) {
      await page.locator(selector).fill(value);
      await page.locator(selector).press('Tab');
      await page.locator('#multiSplitPriceUseOnce').click();
    }
    await page.waitForLoadState('networkidle');
    const before = qa.events.filter((event) => event.type === 'rebate').length;
    qa.faults.delayRebateMs = 500;
    await click(page.locator('#multiSplitQuickRebateBtn'));
    await textIs(page, '#multiSplitRebateFreshness', 'Calculating rebate');
    assert.equal(await page.locator('#multiSplitQuickRebateBtn').isDisabled(), true);
    await textIs(page, '#multiSplitRebateFreshness', 'Rebate up to date');
    const calls = qa.events.filter((event) => event.type === 'rebate').length - before;
    const result = await page.locator('#multiSplitRebateValue').textContent();
    assert.equal(result, unpricedResult, 'Adding equipment prices cannot change the calculated rebate');
    if (label === 'candidate') assert.equal(await page.locator('#multiUnitPriceMissingMessage').isVisible(), false, 'Price validation clears once all prices are supplied');
    qa.faults.delayRebateMs = 0;
    if (label === 'candidate') {
      const beforeResize = structuredClone(qa.snapshot());
      await page.waitForLoadState('networkidle');
      const eventsBefore = structuredClone(qa.events);
      await page.evaluate(() => { window.qaRebateNode = document.getElementById('multiSplitRebatePanel'); });
      for (const size of [1440, 390, 360, 1100, 1101, width]) {
        await postcode.focus();
        await page.setViewportSize({ width: size, height: 1000 });
        const slot = size > 1100 ? 'multiSplitDesktopRebateSlot' : 'multiSplitMobileRebateSlot';
        await page.locator(`#${slot} > #multiSplitRebatePanel`).waitFor();
        assert.equal(await postcode.inputValue(), '2550');
        assert.equal(await page.locator('#multiSplitRebateValue').textContent(), result);
        assert.equal(await page.evaluate(() => window.qaRebateNode === document.getElementById('multiSplitRebatePanel')), true, 'Same live controls after resizing');
        assert.equal(await page.evaluate(() => document.activeElement.id), 'multiSplitPostcode', 'Focus retained across layout changes');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `No horizontal overflow at ${size}`);
        const order = await page.evaluate(() => {
          const ids = ['multiIndoorSection', 'multiSplitRebatePanel', 'multiInstallSection'];
          return ids.map((id) => [...document.querySelectorAll('[id]')].indexOf(document.getElementById(id)));
        });
        if (size <= 1100) assert.ok(order[0] < order[1] && order[1] < order[2], 'Mobile DOM and keyboard order follows indoor, rebate, installation');
      }
      await delay(600);
      assert.deepEqual(qa.events, eventsBefore, 'Responsive relocation triggers no calculation or save');
      assert.deepEqual(qa.snapshot(), beforeResize, 'Responsive relocation changes no stored data');
      assert.equal(await page.locator('#multiSplitQuickRebateBtn').count(), 1);
      const geometry = await page.locator('#multiSplitRebatePanel').evaluate((panel) => {
        const button = panel.querySelector('button#multiSplitQuickRebateBtn').getBoundingClientRect();
        const amount = panel.querySelector('#multiSplitRebateValue');
        const bounds = panel.getBoundingClientRect();
        return { buttonHeight: button.height, fontSize: parseFloat(getComputedStyle(amount).fontSize), contained: button.left >= bounds.left && button.right <= bounds.right };
      });
      assert.ok(geometry.buttonHeight >= 44 && geometry.fontSize >= 36 && geometry.contained);
      assert.equal(await page.locator('#multiOutdoorSection').evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(237, 245, 255)', 'Outdoor section uses its blue tint');
      assert.equal(await page.locator('#multiIndoorSection').evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(244, 239, 250)', 'Indoor section uses its lavender tint');
      assert.equal(await page.locator('#multiInstallSection').evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(255, 255, 255)', 'Installation costs stay neutral');
      const controlStyles = await page.evaluate(() => {
        const style = (selector) => {
          const element = document.querySelector(selector), css = getComputedStyle(element), rect = element.getBoundingClientRect();
          return { background: css.backgroundColor, color: css.color, shadow: css.boxShadow, height: rect.height, width: rect.width, opacity: Number(css.opacity) };
        };
        return {
          price: style('#multiSplitTrialCard .multiCustomerPrice'),
          amount: style('#multiFinalInc'),
          selectedInstall: style('#multiSplitTrialCard .installTabs .active'),
          selectedTeam: style('#multiSplitTrialCard .labourInstallerOption.active'),
          rebateButton: style('#multiSplitQuickRebateBtn'),
          addHead: style('#multiSplitAddHeadBtn'),
          increase: style('#multiSplitTrialCard .multiSplitQtyControl button:last-child'),
          decrease: style('#multiSplitTrialCard .multiSplitQtyControl button:first-child'),
          remove: style('#multiSplitTrialCard .multiSplitRemoveButton'),
          priceInput: style('#multiSplitOutdoorPriceInput'),
        };
      });
      assert.equal(controlStyles.price.background, 'rgb(21, 37, 61)');
      assert.equal(controlStyles.amount.color, 'rgb(255, 255, 255)');
      for (const name of ['selectedInstall', 'selectedTeam']) {
        assert.equal(controlStyles[name].background, 'rgb(21, 33, 56)');
        assert.equal(controlStyles[name].color, 'rgb(255, 255, 255)');
      }
      for (const name of ['rebateButton', 'addHead', 'increase', 'decrease', 'remove', 'selectedInstall', 'selectedTeam']) {
        assert.ok(controlStyles[name].height >= 44 && controlStyles[name].width >= 44, `${name} remains touch-sized`);
      }
      assert.notEqual(controlStyles.rebateButton.shadow, 'none');
      assert.equal(await page.locator('#multiSplitAddHeadBtn').isDisabled(), true, 'Adding heads stays disabled at the outdoor unit limit');
      assert.equal(controlStyles.addHead.shadow, 'none', 'Disabled add-head control is not raised');
      assert.notEqual(controlStyles.decrease.shadow, 'none', 'Enabled quantity control remains raised');
      assert.equal(controlStyles.increase.shadow, 'none', 'Disabled quantity control is not raised');
      assert.ok(controlStyles.increase.opacity < 1);
      assert.equal(controlStyles.priceInput.background, 'rgb(255, 255, 255)');
      await page.locator('#multiSplitOutdoorPriceInput').focus();
      await waitFor(() => page.locator('#multiSplitOutdoorPriceInput').evaluate((element) => getComputedStyle(element).borderColor === 'rgb(15, 118, 110)'), 'Visible field focus state after the existing transition');
      await page.locator('#multiSplitRebateTitle').click();
      await page.locator('#multiSplitTechnicalDetails').evaluate((element) => { element.open = false; });
      await page.locator('#multiSplitTrialCard').screenshot({ path: resolve(output, `multi-head-${width}.png`) });
      await page.locator('#multiSplitRebatePanel').screenshot({ path: resolve(output, `rebate-${width}.png`) });
    }
    // The same add handler must preserve the original row and all saved business prices.
    await page.evaluate(() => addToQuote());
    await waitFor(() => qa.snapshot().rows.length === 2, 'multi-head quote saved');
    const rows = qa.snapshot().rows;
    assert.deepEqual(rows.find((row) => row.id === sentinel.id), sentinel);
    assert.equal(qa.snapshot().raw.installerManagedPricesV1, storedPrices);
    assert.deepEqual(errors, []);
    assert.deepEqual(external, [], 'No request leaves the local fixture server');
    return { result, calls, unpricedResult, unpricedCalls, quote: financials(rows.find((row) => row.id !== sentinel.id)) };
  } catch (error) {
    await page.screenshot({ path: resolve(output, `failure-${label}-${width}.png`), fullPage: true });
    throw error;
  } finally {
    await context.close();
    await qa.close();
  }
}
try {
  const report = {};
  for (const width of [1440, 390]) {
    const before = await run('baseline', width);
    const after = await run('candidate', width);
    assert.deepEqual(after, before, 'Same rebate, financials and calculation-call count as the deployed layout');
    report[width] = after;
    console.log(`PASS ${width}: baseline parity, same ${after.calls} rebate request(s), no resize requests/saves, quote and prices preserved`);
  }
  await writeFile(resolve(output, 'layout-report.json'), JSON.stringify(report, null, 2));
} finally { await browser.close(); }
