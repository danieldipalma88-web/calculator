import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

// Published release before the local multi-head finishing pass.
const baseline = execFileSync('git', ['show', '8389c331eb5259b51da29adcff7884f2872c0e90:index.html'], { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }).replace(/\r\n/g, '\n');
const candidate = readFileSync(new URL('../index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const scripts = (html) => [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((match) => match[1]).join('\n');
const parse = (html) => ts.createSourceFile('calculator.js', scripts(html), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const before = parse(baseline), after = parse(candidate);

// Allow rearranged HTML, but every dynamic row value, price expression and
// action argument must remain identical. Only two helper-text IDs are new.
function indoorTemplate(source) {
  const clean = source
    .replace(' aria-describedby="multiIndoorPriceOptional${rowIndex}"', '')
    .replace(' id="multiIndoorPriceOptional${rowIndex}"', '');
  const tree = ts.createSourceFile('render.js', clean, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const templates = [];
  function visit(node) {
    if (ts.isReturnStatement(node) && node.expression && ts.isTemplateExpression(node.expression) && node.expression.head.text.startsWith('<div class="multiSplitIndoorRow">')) templates.push(node.expression);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.equal(templates.length, 1, 'Exactly one indoor row template');
  const template = templates[0];
  assert.doesNotMatch(template.getText(tree), /<script|on[a-z]+="(?!(?:updateMultiSplitIndoorRow|beginMultiSplitPriceEdit|adjustMultiSplitIndoorQty|removeMultiSplitIndoorRow)\()/, 'Only the existing control handlers');
  return {
    expressions: template.templateSpans.map((span) => span.expression.getText(tree)),
    code: clean.slice(0, template.getStart(tree)) + '__INDOOR_PRESENTATION__' + clean.slice(template.end),
  };
}
const uiChanges = {
  modelSearchDetails: (s) => s
    .replace("  return {label:", "  const multi=option.value===''?null:select.id==='multiSplitOutdoor'?MULTI_SPLIT_OUTDOORS[Number(option.value)]:/^multiSplitIndoorModel\\d+$/.test(select.id)?ALL_MODELS_MULTI_INDOORS[Number(option.value)]:null;\n  return {label:")
    .replace(':text,search:', ":text,selectionLabel:multi?`${multi.model} / ${multi.capacity}`:'',search:"),
  setupModelSearchPicker: (s) => s.replace(
    "function selectedLabel(){return select.selectedOptions[0]?modelSearchDetails(select,select.selectedOptions[0]).label:'';}",
    "function selectedLabel(){const details=select.selectedOptions[0]?modelSearchDetails(select,select.selectedOptions[0]):null;return details?(details.selectionLabel||details.label):'';}"),
  renderMultiSplitTrial: (s) => s
    .replace("  if($('multiSplitOutdoorPriceInput'))", "  if($('multiSplitPhase')) $('multiSplitPhase').textContent=outdoor?(outdoor.phase||'Not listed'):'Select outdoor';\n  if($('multiSplitOutdoorPriceInput'))")
    .split('\n').filter((line) => !line.includes("if($('multiSplitSelectedModel'))") && !line.includes("if($('multiSplitSelectedMeta'))")).join('\n')
    .replace('`Max ${maxHeads||\'?\'} indoor heads. ${capacityText}.`', "`${maxHeads?`Up to ${maxHeads} indoor units`:'Head limit not listed'}. ${capacityText}.`"),
};
assert.equal(after.statements.length, before.statements.length, 'No new top-level executable statements, listeners or requests');
for (let i = 0; i < before.statements.length; i++) {
  const node = before.statements[i], name = ts.isFunctionDeclaration(node) ? node.name.text : '';
  const original = node.getText(before);
  let expected = uiChanges[name] ? uiChanges[name](original) : original;
  let actual = after.statements[i].getText(after);
  if (uiChanges[name]) assert.notEqual(expected, original, `Explicit UI changes applied: ${name}`);
  if (name === 'renderMultiSplitTrial') {
    const previousRow = indoorTemplate(expected), currentRow = indoorTemplate(actual);
    assert.deepEqual(currentRow.expressions, previousRow.expressions, 'All dynamic indoor values and control arguments unchanged');
    expected = previousRow.code;
    actual = currentRow.code;
  }
  assert.equal(actual, expected, `Unchanged calculations, data, guards and non-approved logic: ${name || i}`);
}

const start = '<div class="multiSplitTrialCard', end = '<div class="allModelsCard';
const withoutMulti = (html) => html.slice(0, html.indexOf(start)) + html.slice(html.indexOf(end));
const withoutStylesAndScripts = (html) => html.replace(/<style[^>]*>[\s\S]*?<\/style>|<script[^>]*>[\s\S]*?<\/script>/g, '');
assert.equal(withoutStylesAndScripts(withoutMulti(candidate)), withoutStylesAndScripts(withoutMulti(baseline)), 'All markup outside multi-head is unchanged');
const css = (html) => [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((match) => match[1]).join('\n');
const scoped = (html) => css(html).split('\n').filter((line) => !/^#multiSplitTrialCard(?: |:not\(\.quotePriceAttempted\) )/.test(line.trim())).join('\n').replace('@media(prefers-reduced-motion:reduce){\n}\n', '');
assert.equal(scoped(candidate), scoped(baseline), 'All CSS changes are scoped to the multi-head workspace');
console.log(`PASS: ${before.statements.length - Object.keys(uiChanges).length} script statements unchanged; only specified display edits in three functions; formulas, quote guards, other pages and catalogue unchanged.`);
