import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';
import { visibleCalculatorData } from '../lib/quote-data-visibility.ts';
import { applyQuoteLibraryEdit, quoteLibraryResponseRow } from '../lib/quote-library-edit.ts';

const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const script = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(match => match[1]).join('\n');
const ast = ts.createSourceFile('calculator.js', script, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const functions = new Map(ast.statements.filter(ts.isFunctionDeclaration).map(node => [node.name.text, node.getText(ast)]));
const rowsKey = 'installerMasterQuoteLogV1';
const defsKey = 'installerQuoteOptionDefsV1';
const clone = value => structuredClone(value);
const fixture = {
  id: 'saved-system', optionId: 'saved-option', type: 'Split', brand: 'Rinnai', size: '7.0kW',
  model: 'HONRPX70/HINRPX70M', install: 'Replacement', timestamp: 100, syncUpdatedAt: 100,
  finalInc: 2000, unitInc: 1210, labour: 500, materialsInc: 200, miscInc: 0, powerCost: 0,
  rebate: 1105.44, labourTreatment: 'Retained', commissionType: 'agency', commissionModelOn: true,
  agencyCommissionRate: 25, commissionRate: 25, salespersonCommissionRate: 40,
  agencyCommissionInc: 451.50, commissionInc: 451.50, salespersonCommissionInc: 180.60,
  salespersonGstRegistered: true, salespersonCommission: 180.60 / 1.1,
  salespersonCommissionGst: 180.60 - 180.60 / 1.1, netProfit: 1231.35,
  state: { systemType: 'split', businessId: 'fixture-business', postcode: '2200',
    rebate: '1105.44', commissionType: 'agency', agencyCommissionRate: 25,
    salespersonCommissionRate: 40, salespersonGstRegistered: true },
};
function stored(row = fixture) {
  return { [rowsKey]: JSON.stringify([row]), [defsKey]: JSON.stringify([{ id: row.optionId, name: 'Fixture quote' }]) };
}
function projected(row, privateVisible = false, salesVisible = true) {
  return JSON.parse(visibleCalculatorData(stored(row), privateVisible, salesVisible)[rowsKey])[0];
}
function browser(privateVisible = false, salesVisible = true) {
  const context = {
    calculatorUserContext: () => ({ salespersonCommissionRate: 50, agencyCommissionRate: 25, salespersonGstRegistered: false }),
    canSeeCommissionDetails: () => false, canSeeProfitDetails: () => privateVisible,
    canSeeSalespersonCommission: () => salesVisible, canSeeAgencyProfit: () => privateVisible,
    normalizeCommissionRate: Number, effectiveCommissionType: () => 'agency',
    quoteRowsMissingPriceModels: () => [], $: () => null,
    money: value => '$' + Number(value).toFixed(2), htmlEscape: value => String(value),
    removeExpiredQuoteRows: rows => rows, ensureOptionDefs() {}, renderOptionSelectors() {}, updateWonJobsCount() {},
    persistQuotes() { context.persisted = clone(context.quotes); },
    renderCurrentOptionPanel() { context.profitHtml = context.quoteChoiceProfitHtml(context.quotes); },
    quoteLibraryGroupData: () => [], quoteLibraryFamilyGroups: () => [], drawerIsOpen: () => false,
  };
  vm.createContext(context);
  for (const name of [
    'finiteMoneyNumber', 'savedMiscInc', 'savedMaterialsInc', 'savedPowerOrElectricianEx',
    'quoteUsesPowerCost', 'quoteStateDisablesRebates', 'savedQuoteStoredRebate',
    'commissionRatePercent', 'savedQuoteCommissionType', 'savedQuoteAgencyCommissionRate',
    'savedQuoteSalespersonCommissionRate', 'salespersonGstRegistered', 'recomputeSavedQuote',
    'normalizeQuoteLocation', 'agencyProfitAfterSalesInc', 'groupTotals',
    'quoteLibraryStoredAmount', 'quoteChoiceProfitHtml', 'renderQuotes',
  ]) {
    assert.ok(functions.has(name), name);
    vm.runInContext(functions.get(name), context);
  }
  return context;
}
function render(row, privateVisible = false, salesVisible = true) {
  const context = browser(privateVisible, salesVisible);
  context.quotes = [projected(row, privateVisible, salesVisible)];
  context.quoteOptionDefs = [{ id: row.optionId, name: 'Fixture quote' }];
  context.renderQuotes();
  return context;
}

test('restricted draft rendering matches admin using the saved payable, not the current 50% rate', () => {
  const before = clone(fixture);
  for (const privateVisible of [false, true]) {
    const context = render(fixture, privateVisible);
    assert.equal(context.quotes[0].salespersonCommissionInc, 180.60);
    assert.equal(context.persisted[0].salespersonCommissionInc, 180.60);
    assert.equal(context.quotes[0].netProfit, 1231.35);
    assert.match(context.profitHtml, /Salesperson commission payable<\/dt><dd>\$180\.60/);
    if (privateVisible) assert.match(context.profitHtml, /Agency profit inc GST<\/dt><dd>\$270\.90/);
    else {
      assert.doesNotMatch(context.profitHtml, /Agency profit|40%|50%/);
      assert.equal(context.quotes[0].salespersonCommissionRate, undefined);
      assert.equal(context.quotes[0].state.salespersonCommissionRate, undefined);
      assert.equal(context.quotes[0].agencyCommissionInc, undefined);
    }
  }
  assert.deepEqual(fixture, before, 'Reading a quote cannot modify the source snapshot');
});

test('saved GST treatment, zero, numeric strings, and won payables survive repeated rendering', () => {
  for (const flag of [true, false, undefined]) for (const wonAt of ['', '2026-12-01']) {
    const row = clone(fixture);
    if (flag === undefined) { delete row.salespersonGstRegistered; delete row.state.salespersonGstRegistered; }
    else { row.salespersonGstRegistered = flag; row.state.salespersonGstRegistered = flag; }
    row.wonAt = wonAt;
    for (const amount of [0, '0', 180.60, '180.60']) for (const privateVisible of [false, true]) {
      row.salespersonCommissionInc = amount;
      const context = render(row, privateVisible);
      const saved = clone(context.quotes[0]);
      context.renderQuotes();
      assert.equal(Number(context.quotes[0].salespersonCommissionInc), Number(amount));
      assert.deepEqual(clone(context.quotes[0]), saved);
      assert.equal(context.quotes[0].salespersonGstRegistered, flag);
      if (wonAt) assert.equal(context.recomputeSavedQuote(context.quotes[0], true), context.quotes[0], 'Even explicit recalculation cannot reprice a won job');
    }
  }
});

test('missing legacy payables and explicit local price edits still calculate from saved terms', () => {
  const context = browser(true);
  for (const amount of [undefined, null, '', NaN]) {
    const row = { ...clone(fixture), salespersonCommissionInc: amount };
    context.recomputeSavedQuote(row);
    assert.ok(Number.isFinite(row.salespersonCommissionInc));
    assert.equal(row.salespersonCommissionRate, 40);
  }
  const original = context.recomputeSavedQuote({ ...clone(fixture), salespersonCommissionInc: undefined });
  const edited = { ...clone(original), finalInc: original.finalInc + 110 };
  context.recomputeSavedQuote(edited, true);
  assert.ok(Math.abs(edited.salespersonCommissionInc - original.salespersonCommissionInc - 11) < 1e-8);
  assert.equal(edited.salespersonCommissionRate, 40);
  assert.equal(edited.salespersonGstRegistered, true);
  assert.equal(context.recomputeSavedQuote(edited), edited, 'Following render retains the updated amount');
});

test('server price edits recalculate using saved rates and GST before either view renders them', () => {
  for (const gstRegistered of [false, true]) {
    const row = clone(fixture);
    row.salespersonGstRegistered = row.state.salespersonGstRegistered = gstRegistered;
    const expectedRow = quoteLibraryResponseRow(row, false, true);
    const result = applyQuoteLibraryEdit(stored(row), {
      rowId: row.id, optionId: row.optionId, expectedRow,
      row: { ...clone(expectedRow), finalInc: 2110 }, saveId: 'fixture-price-edit-0001',
    }, false, 1000);
    assert.ok(!('error' in result), result.error);
    const cashProfit = 2110 / 1.1 - 1210 / 1.1 - 200 / 1.1 + 1105.44;
    const payable = cashProfit * .25 * .40 * (gstRegistered ? 1.1 : 1);
    assert.ok(Math.abs(result.row.salespersonCommissionInc - payable) < 1e-8);
    assert.equal(result.row.state.salespersonCommissionRate, 40);
    assert.equal(result.row.salespersonGstRegistered, gstRegistered);
    for (const privateVisible of [false, true]) {
      assert.equal(render(result.row, privateVisible).quotes[0].salespersonCommissionInc, result.row.salespersonCommissionInc);
    }
    assert.deepEqual(row.state, { ...fixture.state, salespersonGstRegistered: gstRegistered });
    assert.equal(row.finalInc, fixture.finalInc);
  }
});

test('views without commission permission do not receive saved payables or private rates', () => {
  const row = projected(fixture, false, false);
  assert.equal(row.salespersonCommissionInc, undefined);
  assert.equal(row.netProfit, undefined);
  assert.equal(row.salespersonCommissionRate, undefined);
  assert.equal(row.state.salespersonCommissionRate, undefined);
  assert.equal(browser(false, false).quoteChoiceProfitHtml([row]), '');
});

test('both explicit distribution paths opt in to recalculation, never the read-only render paths', () => {
  for (const name of ['applyEvenDistribution', 'applyCurrentOptionDistribution']) {
    assert.match(functions.get(name), /recomputeSavedQuote\(r,true\)/, name);
  }
  assert.doesNotMatch(functions.get('renderQuotes'), /recomputeSavedQuote\([^\n]*,true\)/);
});
