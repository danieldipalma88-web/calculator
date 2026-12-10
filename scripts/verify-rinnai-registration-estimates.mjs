import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { register } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import engine from '../services/nsw-rebate-backup/api/calculate.mjs';
import { createFrontendCalculator } from './monitor-nsw-postcodes-helpers.mjs';

register('./monitor-nsw-postcodes-loader.mjs', import.meta.url);
const { createGemsCalculationMetadata } = await import('../lib/gems-calculation-metadata.ts');
const { conservativeRegistrationIds, GEMS_VERIFIED_INVENTORY_SOURCE: source, GEMS_AIRCON_RESOURCE_IDS: resources } = await import('../lib/gems-model-search.ts');
const fixture = JSON.parse(await readFile(new URL('./fixtures/rinnai-registration-estimates-20261210.json', import.meta.url)));
const records = fixture.records.map(({resource,record})=>({...record,[source]:resource}));
const now = Date.parse(fixture.capturedAt);
const fixed = (rows=records) => createGemsCalculationMetadata({fetchInventory:async()=>rows,now:()=>now});
const optIn = {registrationEstimate:true};
const models = ['07','09','11','18'].map(size=>`DONSR${size}B1/DINLR${size}B1`);
const html = await readFile(new URL('../index.html',import.meta.url),'utf8');
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match=>match[1]).join('\n');
const ast = ts.createSourceFile('calculator.js',script,ts.ScriptTarget.Latest,true);
const names = new Set(['tclRegistrationEstimateIds','registrationEstimateIds','lowestRegistrationCertificates']);
const functions = ast.statements.filter(node=>ts.isFunctionDeclaration(node)&&names.has(node.name?.text));
assert.equal(functions.length,names.size);
const client = vm.runInNewContext(`${functions.map(node=>node.getText(ast)).join('\n')}\n({registrationEstimateIds,lowestRegistrationCertificates})`,{
  normalizeLookup:value=>String(value||'').toUpperCase().replace(/[^A-Z0-9]/g,''),
});

test('Exact reviewed registrations require opt-in and both corroborating public exports',async()=>{
  for(const model of models){
    const ids=conservativeRegistrationIds('Rinnai',model);
    assert.deepEqual(Array.from(client.registrationEstimateIds('Rinnai',model)),ids);
    const reverse=model.split('/').reverse().join(' / ');
    assert.deepEqual(conservativeRegistrationIds('Rinnai',reverse),ids);
    assert.deepEqual(Array.from(client.registrationEstimateIds('Rinnai',reverse)),ids);
    let reads=0;
    await assert.rejects(createGemsCalculationMetadata({fetchInventory:async()=>{reads++;throw Error('outage');}})('Rinnai',model),{code:'GEMS_MODEL_CONFLICT'});
    assert.equal(reads,0,'Old clients never use a single-row fallback');
    const rows=records.filter(row=>row.Model_No===model);
    const result=await fixed(rows)('Rinnai',model,optIn);
    assert.deepEqual(result.registrationEstimate.candidates.map(row=>row.registration),ids);
    assert.deepEqual(await fixed([...rows].reverse())('Rinnai',model,optIn),result);
    for(const row of rows){
      assert.equal(row.SubmitStatus,'Approved');
      assert.ok(resources.includes(row[source]));
      const rest=rows.filter(other=>other!==row);
      for(const patch of [null,{ExpDate:'2000-01-01'},{SubmitStatus:'Pending'},{[source]:undefined},{'Rated AEER':'bad'},{'Residential tcec_mixed':'99999'}]){
        const changed=patch?[...rest,{...row,...patch}]:rest;
        await assert.rejects(fixed(changed)('Rinnai',model,optIn),error=>[404,409,422].includes(error.status));
      }
    }
    await assert.rejects(fixed([...rows,{...rows[0],'Registration Number':'AAC99999'}])('Rinnai',model,optIn),{code:'GEMS_MODEL_CONFLICT'});
    const other=rows.map(row=>({...row,Brand:'Other'}));
    await assert.rejects(fixed(other)('Other',model,optIn),{code:'GEMS_MODEL_CONFLICT'});
    assert.equal(conservativeRegistrationIds('Rinnai',model.replace('B1/','B1LA/')),null);
  }
  for(const size of ['13','15']){
    const model=`DONSR${size}B1/DINLR${size}B1`;
    assert.equal(conservativeRegistrationIds('Rinnai',model),null);
    assert.equal((await fixed()('Rinnai',model)).registrationEstimate,undefined);
  }
});

test('Whole-registration minimum across climates, installation types and rates with primary outage',async t=>{
  const frontend=await createFrontendCalculator({indexHtml:html,fetch:async(url,init)=>{
    if(new URL(url).hostname==='of-sfg-rac-prd.energy.nsw.gov.au') throw new TypeError('Simulated outage');
    assert.equal(new URL(url).hostname,'rebate-portal-nsw-backup.vercel.app');
    return engine.fetch(new Request(url,init));
  }});
  for(const model of models){
    const ids=conservativeRegistrationIds('Rinnai',model);
    const {registrationEstimate:{candidates}}=await fixed()('Rinnai',model,optIn);
    for(const postcode of ['2770','2756','2550','2575']) for(const installType of ['new','replacement']){
      const results=[];
      for(const {registration,meta} of candidates){
        results.push({...await frontend.calculate({postcode,installType,airConditionerType:'ducted_single_split_system',metadata:meta}),registration});
      }
      for(const [escRate,prcRate] of [[23,2.65],[30,2.65],[0,2.65],[23,0]]){
        const selected=client.lowestRegistrationCertificates(results,escRate,prcRate,ids);
        assert.equal(selected.esc*escRate+selected.prc*prcRate,Math.min(...results.map(row=>row.esc*escRate+row.prc*prcRate)));
        const original=results.find(row=>row.registration===selected.registration);
        assert.equal(selected.esc,original.esc);assert.equal(selected.prc,original.prc);
        if(postcode==='2770'&&escRate===23&&prcRate===2.65) t.diagnostic(`${model} ${installType}: ${selected.registration} $${(selected.esc*escRate+selected.prc*prcRate).toFixed(2)}`);
      }
      assert.throws(()=>client.lowestRegistrationCertificates(results.slice(1),23,2.65,ids));
      assert.throws(()=>client.lowestRegistrationCertificates([...results,{...results[0],registration:'unknown'}],23,2.65,ids));
    }
  }
});
