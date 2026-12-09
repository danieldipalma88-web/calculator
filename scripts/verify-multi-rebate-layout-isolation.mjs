import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

// Exact release before the presentation-only rebate change.
const baseline = execFileSync('git', ['show', 'c348dcd13980f8325598abd7b0f92e25aae845a5:index.html'], { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }).replace(/\r\n/g, '\n');
const candidate = readFileSync(new URL('../index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const scripts = (html) => [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((match) => match[1]).join('\n');
const parse = (html) => ts.createSourceFile('calculator.js', scripts(html), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const before = parse(baseline), after = parse(candidate);
const presentation = after.statements.filter((node) => ts.isFunctionDeclaration(node) && node.name.text === 'initializeMultiSplitRebateLayout');
assert.equal(presentation.length, 1);
const functionText = presentation[0].getText(after);
assert.doesNotMatch(functionText, /fetch|XMLHttpRequest|setTimeout|setInterval|calculate|persist|localStorage|renderMultiSplit|addToQuote/, 'Layout must not calculate, save, poll or fetch');
const filtered = after.statements.filter((node) => node !== presentation[0] && node.getText(after) !== 'initializeMultiSplitRebateLayout();');
// Specify every permitted presentation edit rather than exempting whole functions.
const uiChanges = {
  multiSplitPriceLabel: (s) => s.replace("'Price not set'", "'Price not entered'"),
  renderMultiSplitFinancials: (s) => s.replaceAll("'Price required'", "'Pending prices'"),
  updateQuotePriceValidationUi: (s) => s
    .replace('Price missing for ${formatPriceModelList(multiMissing)}. Equipment prices must be added before this system can be quoted.', 'Equipment prices required for this quote: ${formatPriceModelList(multiMissing)}.')
    .replace('  if(multiSplitViewActive()){', "  if(!multiPriceMissing && $('multiSplitTrialCard')) $('multiSplitTrialCard').classList.remove('quotePriceAttempted');\n  if(multiPriceMissing && $('multiFinalInc')) $('multiFinalInc').placeholder='Quote price pending';\n  if(multiSplitViewActive()){")
    .replace('button.disabled=!readiness.ok;', 'button.disabled=multiSplitRebateLoading||(!readiness.ok&&!readiness.priceMissing);'),
  updateMultiSplitRebateFreshness: (s) => s
    .replace('function updateMultiSplitRebateFreshness(state){', "function updateMultiSplitRebateFreshness(state){\n  if(multiSplitRebateLoading) state='loading';\n  if(state==='loading' && $('multiSplitTrialCard')) $('multiSplitTrialCard').classList.remove('quotePriceAttempted');")
    .replace('addButton.disabled=!readiness.ok;', 'addButton.disabled=multiSplitRebateLoading||(!readiness.ok&&!readiness.priceMissing);'),
  renderMultiSplitTrial: (s) => s
    .replace('  const preserveRebate=!!(options&&options.preserveRebate);', "  const preserveRebate=!!(options&&options.preserveRebate);\n  if(!preserveRebate && $('multiSplitTrialCard')) $('multiSplitTrialCard').classList.remove('quotePriceAttempted');")
    .replace('Price inc GST</label>', 'Price inc GST<span class="multiPriceOptional">Optional for rebate</span></label>')
    .replace('inputmode="decimal" aria-label=', 'inputmode="decimal" placeholder="Not entered" aria-label=')
    .replace('price including GST" value=', 'price including GST, optional for rebate" value='),
  showMultiSplitReadinessMessage: (s) => s.replace('  if(readiness.priceMissing){', "  if(readiness.priceMissing){\n    if($('multiSplitTrialCard')) $('multiSplitTrialCard').classList.add('quotePriceAttempted');"),
};
assert.equal(filtered.length, before.statements.length);
for (let i = 0; i < filtered.length; i++) {
  const node = before.statements[i], name = ts.isFunctionDeclaration(node) ? node.name.text : '';
  const original = node.getText(before);
  const expected = uiChanges[name] ? uiChanges[name](original) : original;
  if (uiChanges[name]) assert.notEqual(expected, original, `Explicit UI changes applied: ${name}`);
  assert.equal(filtered[i].getText(after), expected, `Unchanged calculations, data, guards and non-approved logic: ${name || i}`);
}

const start = '<div class="multiSplitTrialCard', end = '<div class="allModelsCard';
const withoutMulti = (html) => html.slice(0, html.indexOf(start)) + html.slice(html.indexOf(end));
const withoutStylesAndScripts = (html) => html.replace(/<style[^>]*>[\s\S]*?<\/style>|<script[^>]*>[\s\S]*?<\/script>/g, '');
assert.equal(withoutStylesAndScripts(withoutMulti(candidate)), withoutStylesAndScripts(withoutMulti(baseline)), 'All markup outside multi-head is unchanged');
const css = (html) => [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((match) => match[1]).join('\n');
const scoped = (html) => css(html).split('\n').filter((line) => !/^#multiSplitTrialCard(?: |:not\(\.quotePriceAttempted\) )/.test(line.trim())).join('\n');
assert.equal(scoped(candidate), scoped(baseline), 'All CSS changes are scoped to the multi-head workspace');
console.log(`PASS: ${before.statements.length - Object.keys(uiChanges).length} script statements unchanged; six functions have only specified UI edits; formulas, save/quote guards, other pages and catalogue unchanged.`);
