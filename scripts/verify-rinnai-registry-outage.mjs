import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { register } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { createFrontendCalculator } from './monitor-nsw-postcodes-helpers.mjs';
import backup from '../services/nsw-rebate-backup/api/calculate.mjs';

register('./monitor-nsw-postcodes-loader.mjs', import.meta.url);
const { createGemsCalculationMetadata: create, GEMS_RINNAI_SNAPSHOT_MAX_AGE_MS: maxAge } = await import('../lib/gems-calculation-metadata.ts');
const { GEMS_AIRCON_RESOURCE_IDS: resources, conservativeRegistrationIds } = await import('../lib/gems-model-search.ts');
const snapshot = JSON.parse(await readFile(new URL('../lib/gems-rinnai-registrations.json', import.meta.url)));
const capturedAt = Date.parse(snapshot.capturedAt);
const model = 'DONSR18B1/DINLR18B1';
const optIn = { registrationEstimate: true };
const originalFetch = globalThis.fetch;
let now = Date.parse('2026-12-14T02:00:00Z');
let feeds, calls;
const rows = (resource, patch = row => row) => snapshot.records.filter(row => row.resource === resource).map(row => patch(structuredClone(row.record)));
const healthy = patch => resources.map(resource => rows(resource, patch));
const provider = options => create({ now: () => now, ...options });
const lookup = p => p('Rinnai', model, optIn);
const unavailable = promise => assert.rejects(promise, { code: 'GEMS_UNAVAILABLE' });

globalThis.fetch = async (url, init) => {
  const target = new URL(url);
  assert.equal(target.hostname, 'data.gov.au', 'No estimator or other network fallback');
  assert.equal(init.cache, 'no-store');
  assert.equal(init.redirect, 'error');
  const index = resources.findIndex(resource => target.searchParams.get('sql')?.includes(resource));
  assert.notEqual(index, -1);
  calls.push(index);
  const feed = feeds[index];
  if (feed === 'timeout') return new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
  });
  if (feed === 'network') throw new TypeError('Simulated network failure');
  if (typeof feed === 'number') return new Response(null, { status: feed });
  if (feed === 'malformed') return Response.json({ success: true, result: {} });
  if (feed === 'truncated') return Response.json({ success: true, result: { records: [], records_truncated: true } });
  return Response.json({ success: true, result: { records: feed } });
};

test.after(() => { globalThis.fetch = originalFetch; });
test.beforeEach(() => { feeds = [503, 503]; calls = []; now = Date.parse('2026-12-14T02:00:00Z'); });

test('Dual HTTP outage retains every reviewed registration and exact identities only', async () => {
  const p = provider();
  for (const size of ['07', '09', '11', '18']) {
    const pair = `DONSR${size}B1/DINLR${size}B1`;
    const result = await p('Rinnai', pair, optIn);
    assert.equal(result.outageFallback, 'saved-verified-registrations');
    assert.equal(result.snapshotAt, snapshot.capturedAt);
    assert.equal(result.expiresAt, now + 300000);
    assert.deepEqual(result.registrationEstimate.candidates.map(row => row.registration), conservativeRegistrationIds('Rinnai', pair));
    assert.deepEqual(await p('RINNAI', pair.split('/').reverse().join(' / '), optIn), result);
    assert.equal(result.registrationEstimate.policy, 'lower-total-v1');
  }
  assert.deepEqual(calls.sort(), [0, 1], 'Brand outage cooldown coalesces recovery without extra network calls');
  await assert.rejects(p('Rinnai', model), { code: 'GEMS_MODEL_CONFLICT' });
  for (const pair of ['DONSR18B1', 'DONSR18B1LA/DINLR18B1', 'DONSR18B1/DINLR18B1LA', 'DONSR18B1/DINLR18B13', 'DONSR13B1/DINLR13B1', 'DONSR15B1/DINLR15B1']) {
    await unavailable(p('Rinnai', pair, optIn));
  }
  await unavailable(p('Other', model, optIn));
});

test('Both public feeds denying access preserves the same complete estimate without extra calls', async () => {
  const expected = await lookup(provider());
  feeds = [403, 403];
  calls = [];
  const hosted = provider();
  assert.deepEqual(await lookup(hosted), expected);
  assert.deepEqual(await lookup(hosted), expected);
  assert.deepEqual(calls.sort(), [0, 1]);
  for (const pair of [[403, healthy()[1]], [healthy()[0], 403], [403, 503], [403, 'malformed'], [403, 'network'], [401, 401]]) {
    feeds = pair;
    await unavailable(lookup(provider()));
  }
});

test('Partial, malformed, rejected, truncated or arbitrary network failures are not complete outages', async () => {
  for (const pair of [[503, []], [[], 503], [503, 403], [429, 503], [500, 503], [503, 'malformed'], ['truncated', 503], ['network', 503]]) {
    feeds = pair;
    await unavailable(lookup(provider()));
  }
  feeds = [502, 504];
  assert.equal((await lookup(provider())).registrationEstimate.candidates.length, 3);
});

test('Normal healthy path remains byte-equivalent in candidate metadata and has no fallback provenance', async () => {
  const saved = await lookup(provider());
  feeds = healthy();
  const normal = await lookup(provider());
  assert.deepEqual(normal.meta, saved.meta);
  assert.deepEqual(normal.registrationEstimate, saved.registrationEstimate);
  assert.equal(normal.outageFallback, undefined);
  assert.equal(normal.snapshotAt, undefined);
  assert.equal(normal.expiresAt, now + 3600000);
});

test('Bundled evidence has a hard freshness boundary and cannot be future-dated', async () => {
  now = capturedAt - 1;
  await unavailable(lookup(provider()));
  now = capturedAt + maxAge - 1;
  assert.equal((await lookup(provider())).expiresAt, capturedAt + maxAge);
  now++;
  await unavailable(lookup(provider()));
});

test('New shared-cache evidence survives provider restart and bundled expiry without extending its age', async () => {
  let shared;
  now = capturedAt + maxAge - 1000;
  feeds = healthy(row => {
    if (row.Model_No === model) row['Residential TCSPF_mixed'] = String(Number(row['Residential TCSPF_mixed']) + 0.1);
    return row;
  });
  const first = provider({ wrapInventory: load => async brand => (shared = await load(brand)) });
  const verified = await lookup(first);
  const verifiedAt = now;
  shared = JSON.parse(JSON.stringify(shared));
  now += 3600001;
  feeds = [503, 503];
  const restarted = provider({ wrapInventory: () => async () => shared });
  const recovered = await lookup(restarted);
  assert.deepEqual(recovered.registrationEstimate, verified.registrationEstimate, 'Use newer ratings, not bundled ratings');
  assert.equal(recovered.snapshotAt, new Date(verifiedAt).toISOString());
  assert.equal(shared.verifiedAt, verifiedAt);
  now = verifiedAt + maxAge - 1;
  assert.equal((await lookup(restarted)).expiresAt, verifiedAt + maxAge);
  now++;
  await unavailable(lookup(restarted));
});

test('Newer missing, withdrawn, conflicting, expired or incomplete evidence vetoes the snapshot across restart', async () => {
  for (const change of ['absent', 'withdrawn', 'unexpected', 'missing-source', 'ratings', 'expiry', 'incomplete']) {
    let shared;
    feeds = healthy(row => {
      if (row.Model_No === model && row['Registration Number'] === 'AAC8199') {
        if (change === 'withdrawn') row.SubmitStatus = 'Cancelled';
        if (change === 'unexpected') row['Registration Number'] = 'AAC99999';
        if (change === 'expiry') row.ExpDate = '2026-12-14';
        if (change === 'incomplete') row['Residential HSPF_cold'] = '';
      }
      return row;
    });
    if (change === 'absent') feeds = feeds.map(feed => feed.filter(row => row.Model_No !== model));
    if (change === 'missing-source') feeds[0] = feeds[0].filter(row => row.Model_No !== model || row['Registration Number'] !== 'AAC8199');
    if (change === 'ratings') feeds[0].find(row => row.Model_No === model && row['Registration Number'] === 'AAC8199')['Residential tcec_mixed'] = '9999';
    const first = provider({ wrapInventory: load => async brand => (shared = await load(brand)) });
    await lookup(first).catch(() => {});
    assert.ok(shared, change);
    now += 86400000;
    feeds = [503, 503];
    const restored = provider({ wrapInventory: () => async () => JSON.parse(JSON.stringify(shared)) });
    await assert.rejects(lookup(restored), error => ['GEMS_MODEL_REJECTED', 'GEMS_MODEL_CONFLICT', 'GEMS_MODEL_INCOMPLETE'].includes(error.code), change);
  }
});

test('2777 replacement calculates all candidates, selects an intact minimum and retains the estimate label offline', async t => {
  const saved = await lookup(provider());
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]).join('\n');
  const ast = ts.createSourceFile('calculator.js', script, ts.ScriptTarget.Latest, true);
  const names = new Set(['lowestRegistrationCertificates', 'rebateEstimateNote', 'calculateResolvedCertificates',
    'fetchGemsModelMetadata', 'modelMetaScore', 'isUsableModelMeta']);
  const functions = ast.statements.filter(node => ts.isFunctionDeclaration(node) && names.has(node.name?.text));
  assert.equal(functions.length, names.size);
  const frontend = await createFrontendCalculator({ indexHtml: html, fetch: async (url, init) => {
    if (new URL(url).hostname === 'of-sfg-rac-prd.energy.nsw.gov.au') throw new TypeError('Primary engine offline');
    assert.equal(new URL(url).hostname, 'rebate-portal-nsw-backup.vercel.app');
    return backup.fetch(new Request(url, init));
  }});
  const results = [];
  const client = vm.runInNewContext(`${functions.map(node => node.getText(ast)).join('\n')}\n({calculateResolvedCertificates,rebateEstimateNote,fetchGemsModelMetadata})`, {
    Date: { now: () => now },
    AbortController, setTimeout, clearTimeout,
    essCache: { gemsByLookup: {} },
    normaliseBrandName: value => value,
    normaliseModelName: value => value,
    rebateLookupBrandCandidates: value => [value],
    rebateLookupModelSearchCandidates: value => [value],
    toNumber: Number,
    fetch: async url => {
      const target = new URL(url, 'https://calculator.test');
      assert.equal(target.pathname, '/api/gems-model-metadata');
      assert.equal(target.searchParams.get('registrationEstimate'), 'lower-total-v1');
      return Response.json(saved);
    },
    normalizeLookup: value => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, ''),
    registrationEstimateIds: conservativeRegistrationIds,
    calculateCertificatesForModel: async meta => {
      const result = await frontend.calculate({ postcode: '2777', installType: 'replacement', airConditionerType: 'ducted_single_split_system', metadata: meta });
      results.push(result);
      return result;
    },
  });
  const resolved = await client.fetchGemsModelMetadata('Rinnai', model);
  assert.deepEqual(JSON.parse(JSON.stringify(resolved.registrationEstimate)), saved.registrationEstimate);
  for (const [escRate, prcRate] of [[23, 2.65], [30, 2.65], [0, 2.65], [23, 0]]) {
    results.length = 0;
    const selected = await client.calculateResolvedCertificates(resolved, {}, { airConditionerType: 'ducted_single_split_system' }, escRate, prcRate);
    assert.equal(results.length, 3);
    assert.ok(results.every(row => row.esc > 0 && row.prc > 0));
    assert.equal(selected.esc * escRate + selected.prc * prcRate, Math.min(...results.map(row => row.esc * escRate + row.prc * prcRate)));
    assert.ok(results.some(row => row.esc === selected.esc && row.prc === selected.prc));
    assert.equal(selected.registrationEstimate.displayAsEstimate, true);
    assert.match(client.rebateEstimateNote(selected.registrationEstimate), /Conservative rebate estimate: lowest verified GEMS registration result/);
    t.diagnostic(`2777 replacement ESC $${escRate} / PRC $${prcRate}: ${selected.registration} $${(selected.esc * escRate + selected.prc * prcRate).toFixed(2)}`);
  }
  now = saved.expiresAt;
  await assert.rejects(client.calculateResolvedCertificates(saved, {}, { airConditionerType: 'ducted_single_split_system' }, 23, 2.65), /expired/);
});

test('Both feed header timeouts recover within the unchanged browser ten-second budget', async () => {
  feeds = ['timeout', 'timeout'];
  const start = performance.now();
  assert.equal((await lookup(provider())).outageFallback, 'saved-verified-registrations');
  assert.ok(performance.now() - start < 10000);
  assert.deepEqual(calls.sort(), [0, 1]);
});
