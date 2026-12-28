import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { DatasetManager } from '../src/core/dataset-manager.mjs';
import { objectBBox, queryCityObjects } from '../src/core/cityjson-native.mjs';
import { executableStatus } from '../src/core/command-runner.mjs';
import { CjioAdapter, verifyProjection } from '../src/adapters/cjio.mjs';
import { CjdbAdapter } from '../src/adapters/cjdb.mjs';
import { KnowledgeAdapter } from '../src/adapters/knowledge.mjs';
import { inferValidity } from '../src/adapters/val3dity.mjs';
import { publishFiles } from '../src/adapters/outputs.mjs';
import { getWebConfig } from '../src/web/env.mjs';
import { modelSafeResult } from '../src/web/mcp-gateway.mjs';

const sample = JSON.parse(await fs.readFile(new URL('../examples/minimal.city.json', import.meta.url), 'utf8'));

async function fixture(t) {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'cityjson-correctness-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  return { workspace, workspacePath: name => path.join(workspace, name), assertReadable: p => p };
}

test('invalid filters are rejected even when there are no matches', async () => {
  for (const predicate of [{ greaterThan: 2025 }, {}, { gt: '2025' }, { in: [] }, { gt: 2000, typo: 42 }]) {
    assert.throws(() => queryCityObjects(sample, { ids: ['absent'], attributes: { year: predicate } }));
  }
  assert.throws(() => queryCityObjects(sample, { bbox: [10, 10, 2, 2] }));
  assert.equal(queryCityObjects(sample, { attributes: { yearOfConstruction: { gt: 2025 } } }).totalMatched, 0);
  const cjio = new CjioAdapter({});
  for (const selection of [{ types: ['Building'], ids: ['tree-1'] }, { exclude: true }, { ids: [] }]) {
    await assert.rejects(() => cjio.subset('test.json', selection), /exactly one/);
  }
});

test('large vertex sets and pagination preserve bounds and total counts', () => {
  const vertices = Array.from({ length: 150000 }, (_, i) => [i, 1, -i]);
  assert.deepEqual(objectBBox({ vertices }, { geometry: [{ boundaries: vertices.map((_, i) => i) }] }),
    [0, 1, -149999, 149999, 1, -0]);
  const page = queryCityObjects(sample, { limit: 1, offset: 1 });
  assert.equal(page.totalMatched, 2);
  assert.deepEqual(page.objects.map(o => o.id), ['tree-1']);
});

test('reprojection checks CRS, precision order, scales and decoded extent', async () => {
  const adapter = new CjioAdapter({ load: async () => sample });
  adapter.transform = async (id, name, args) => args;
  assert.deepEqual(await adapter.reproject('a.json', 4326, 8), ['--digit', '8', '4326']);
  adapter.dm.load = async () => ({});
  await assert.rejects(() => adapter.reproject('a.json', 4326), /source EPSG/);
  const model = structuredClone(sample);
  verifyProjection(model, 7415);
  assert.throws(() => verifyProjection(model, 4326), /target CRS/);
  model.transform.scale = [0, 0, 0];
  assert.throws(() => verifyProjection(model, 7415), /invalid transform/);
  model.transform.scale = [1, 1, 1];
  model.metadata.geographicalExtent = [0, 0, 0, 0, 0, 0];
  assert.throws(() => verifyProjection(model, 7415), /extent/);
});

test('validator verdicts honor validity, dataset errors and absent results', () => {
  assert.equal(inferValidity({ validity: false, features: [] }), false);
  assert.equal(inferValidity({ validity: true, features: [{ validity: false }] }), false);
  assert.equal(inferValidity({ features: [], dataset_errors: [{ code: 901 }] }), false);
  assert.equal(inferValidity({ validity: true }), true);
  assert.equal(inferValidity({ features: [] }), null);
});

test('large validation reports retain a usable selection instruction and counts', () => {
  const reportSummary = { invalidFeatureCount: 5000, invalidObjectIds: Array.from({ length: 5000 }, (_, i) => 'building-' + i) };
  const output = JSON.parse(modelSafeResult({ structuredContent: {
    valid: false, complete: true, geometry: { valid: false, validator: 'val3dity', report: {}, reportSummary }
  } }, 500));
  assert.equal(output.invalidFeatureCount, 5000);
  assert.equal(output.truncated, true);
  assert.match(output.selection, /invalid_geometry/);
});

test('concurrent writers preserve distinct datasets and can still read legacy entries', async t => {
  const policy = await fixture(t);
  const old = { id: 'cj_123456789abc', filename: 'old.json', path: policy.workspacePath('legacy.json') };
  await fs.writeFile(old.path, JSON.stringify(sample));
  await fs.writeFile(policy.workspacePath('.datasets.json'), JSON.stringify({ datasets: [old] }));
  const managers = [new DatasetManager(policy), new DatasetManager(policy)];
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    managers[i % 2].importContent(JSON.stringify({ ...sample, metadata: { i } }), 'same.json')));
  assert.equal(new Set(results.map(r => r.filename)).size, 8);
  const restored = new DatasetManager(policy);
  assert.equal(restored.datasets.size, 9);
  assert.equal(restored.get(old.filename).id, old.id);
  for (const [i, result] of results.entries()) {
    assert.equal((await restored.load(result.filename)).metadata.i, i);
    assert.equal(managers[0].get(result.filename).id, result.datasetId);
  }
  const broken = structuredClone(sample);
  broken.CityObjects['building-1'].geometry = {};
  await assert.rejects(() => restored.importContent(JSON.stringify(broken), 'bad.json'), /geometry array/);
  assert.throws(() => restored.get('bad.json'), /unavailable/);
  assert.equal(new DatasetManager(policy).datasets.size, 9);
});

test('existing sidecars are preserved and failed exports leave no partial copies', async t => {
  const policy = await fixture(t);
  const dir = policy.workspacePath('output');
  await fs.mkdir(dir);
  const files = ['sample.obj', 'sample.mtl'].map(policy.workspacePath);
  for (const file of files) await fs.writeFile(file, 'new');
  await fs.writeFile(path.join(dir, 'sample.mtl'), 'old');
  await assert.rejects(() => publishFiles({ pathPolicy: { assertWritable: p => p } }, files, dir), /EEXIST/);
  assert.deepEqual(await fs.readdir(dir), ['sample.mtl']);
  assert.equal(await fs.readFile(path.join(dir, 'sample.mtl'), 'utf8'), 'old');
});

test('database preflight identifies incompatible geometry before making any calls', async () => {
  const adapter = new CjdbAdapter({ load: async () => sample }, {});
  await assert.rejects(() => adapter.importDataset('test.json', {}), /MultiPoint.*tree-1/);
});

test('failed executable probes and native Ollama configuration are reported consistently', async () => {
  assert.equal((await executableStatus(process.execPath, ['-e', 'process.exit(1)'])).available, false);
  const config = getWebConfig({ MODEL_PROVIDER: 'ollama', MODEL_BASE_URL: 'http://ollama:11434/v1',
    OLLAMA_BASE_URL: 'http://host.docker.internal:11434/v1' });
  assert.equal(config.baseUrl, 'http://host.docker.internal:11434/v1');
  assert.equal(config.ollamaBaseUrl, config.baseUrl);
});

test('stdio preserves reserved attribute names and resolves renamed downloads to original bytes', async t => {
  const policy = await fixture(t);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('../src/index.mjs', import.meta.url))],
    env: { CITYJSON_MCP_INPUT: policy.workspace, CITYJSON_MCP_WORKSPACE: policy.workspace }
  }));
  t.after(() => client.close());
  const model = structuredClone(sample);
  const attributes = { path: 'canal', datasetId: 'survey', nested: { sourcePath: 'field' } };
  model.CityObjects['building-1'].attributes = attributes;
  const content = JSON.stringify(model);
  const dataset_id = 'original.city.json';
  const call = (name, args) => client.callTool({ name, arguments: args });
  await call('cityjson_import_text', { filename: dataset_id, content });
  const typo = await call('cityjson_query', { dataset_id, type: 'Tree' });
  assert.equal(typo.isError, true);
  const result = await call('cityjson_query', { dataset_id, attributes: { path: 'canal' } });
  assert.deepEqual(result.structuredContent.objects[0].attributes, attributes);
  const output = await call('cityjson_download', { dataset_id, filename: 'renamed.city.json' });
  const link = output.content.find(item => item.type === 'resource_link');
  assert.equal(link.name, 'renamed.city.json');
  assert.equal((await client.readResource({ uri: link.uri })).contents[0].text, content);
  assert.equal(output.content.find(item => item.type === 'resource').resource.text, content);
  assert.equal(output.structuredContent.path, undefined);
});

test('reference requests respect cancellation and search result limits', async t => {
  const knowledge = new KnowledgeAdapter();
  const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    signal.throwIfAborted();
    return new Response('AAAAA centre BBBBB');
  });
  const result = await knowledge.specRead({ query: 'centre', maxChars: 10 });
  assert.equal(result.text.length, 10);
  assert.match(result.text, /centre/);
  controller.abort();
  const options = { signal: controller.signal };
  for (const request of [
    () => knowledge.specRead(options),
    () => knowledge.extensionsRegistry(options),
    () => knowledge.schemaRead(undefined, options),
    () => knowledge.extensionSchema('test', '1.0.0', options)
  ]) await assert.rejects(request, { name: 'AbortError' });
});
