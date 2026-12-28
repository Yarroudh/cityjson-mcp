import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { statistics, compareModels, selectionRoots } from '../src/core/analysis.mjs';
import { queryCityObjects, matchingObjects, filterSchema, objectBBox } from '../src/core/cityjson-native.mjs';
import { DatasetManager } from '../src/core/dataset-manager.mjs';
import { datasetAction } from '../src/web/dataset-actions.mjs';

const sample = JSON.parse(await readFile(new URL('../examples/minimal.city.json', import.meta.url)));

test('statistics cover every match, distinguish missing from null and count each LoD once per object', () => {
  const model = structuredClone(sample);
  const object = model.CityObjects['building-1'];
  object.geometry.push(structuredClone(object.geometry[0]));
  for (const [i, height] of [2, null, 6, '88'].entries()) {
    model.CityObjects['building-' + (i + 2)] = { ...object, attributes: { height } };
  }
  const data = statistics(model, { filter: { types: ['Building'] }, limit: 1 });
  assert.equal(data.totalMatched, 5);
  assert.equal(data.lods['2.2'], 5);
  assert.equal(data.geometryTypes.MultiSurface, 10);
  assert.equal(data.attributeCount, 3);
  assert.deepEqual(data.bounds, [100, 200, 0, 110, 210, 0]);
  assert.deepEqual(data.attributes, [
    { name: 'height', present: 4, missing: 1, nulls: 1, numeric: 2, min: 2, mean: 4, max: 6 }
  ]);
  assert.equal(statistics(model, { filter: { types: ['Road'] } }).bounds, null);
});

test('one filter drives query pages, statistics and full subset IDs beyond the page limit', () => {
  const model = { ...sample, CityObjects: Object.fromEntries(Array.from({ length: 5100 }, (_, i) =>
    ['BLDG-' + i, sample.CityObjects['building-1']])) };
  const filter = { types: ['Building'], id_contains: 'bldg-', lods: ['2.2'], attributes: { yearOfConstruction: { gt: 2000 } } };
  assert.equal(queryCityObjects(model, { ...filter, limit: 1, offset: 5099 }).objects[0].id, 'BLDG-5099');
  assert.equal(statistics(model, { filter }).totalMatched, 5100);
  assert.equal(Array.from(matchingObjects(model, filter)).length, 5100);
  assert.throws(() => filterSchema.parse({ types: ['Building'], limit: 1 }));
  assert.throws(() => filterSchema.parse({ include_children: true }));
});

test('descendant geometry is opt-in, handles cycles and finds roots for parts', () => {
  const model = structuredClone(sample);
  const part = model.CityObjects['building-1'];
  part.parents = ['parent'];
  model.CityObjects.parent = { type: 'Building', children: ['building-1'] };
  const query = { ids: ['parent'], bbox: [99, 199, 101, 201] };
  assert.equal(queryCityObjects(model, query).totalMatched, 0);
  assert.equal(queryCityObjects(model, { ...query, include_children: true }).totalMatched, 1);
  assert.deepEqual(selectionRoots(model, ['building-1']), ['parent']);
  part.children = ['parent'];
  assert.deepEqual(objectBBox(model, part, true), [100, 200, 0, 110, 210, 0]);
  model.CityObjects.parent.parents = ['building-1'];
  assert.throws(() => selectionRoots(model, ['building-1']), /top-level/);
});

test('comparison follows decoded coordinates through vertex reindexing and reports field and dataset changes', () => {
  const model = structuredClone(sample);
  model.vertices.reverse();
  model.CityObjects['tree-1'].geometry[0].boundaries = [0];
  model.CityObjects['building-1'].geometry[0].boundaries = [[[4, 3, 2, 1]]];
  assert.equal(compareModels(sample, model).counts.unchanged, 2);
  model.vertices[1][0]++;
  model.metadata.referenceSystem = 'other';
  model.CityObjects['building-1'].attributes.name = 'Edited';
  delete model.CityObjects['tree-1'];
  model.CityObjects.road = { type: 'Road' };
  const result = compareModels(sample, model, { limit: 1 });
  assert.deepEqual(result.counts, { added: 1, removed: 1, changed: 1, unchanged: 0 });
  assert.deepEqual(result.datasetChanges, ['metadata']);
  assert.deepEqual(result.changes, [{ id: 'building-1', status: 'changed', fields: ['attributes', 'geometry'] }]);
  assert.equal(compareModels(sample, model, { offset: 2 }).changes[0].id, 'road');
});

test('history follows merge branches once, flags unavailable parents and omits internal paths', () => {
  const dm = new DatasetManager({});
  for (const [id, parents] of [['merged', ['a', 'b']], ['a', ['root']], ['b', ['root', 'absent']], ['root', []]]) {
    dm.datasets.set(id, { id, filename: id + '.json', path: '/private/data', parents });
  }
  const { totalVersions, missingParents, versions } = dm.history('merged', { offset: 1, limit: 2 });
  assert.equal(totalVersions, 4);
  assert.equal(missingParents, 1);
  assert.deepEqual(versions.map(v => v.filename), ['a.json', 'b.json']);
  assert.ok(versions.every(v => !('path' in v) && !('id' in v)));
});

test('direct dataset actions accept only supported options and preserve cancellation and pagination', async () => {
  const signal = new AbortController().signal;
  const calls = [];
  const gateway = { async call(name, args, options) {
    calls.push({ name, args });
    assert.equal(options.signal, signal);
    return { structuredContent: { totalMatched: 0 } };
  } };
  const datasetId = 'file.json';
  for (const fields of [
    { action: 'db_import' }, { action: 'export', format: 'obj', destination: 'existing.obj' },
    { action: 'query', filter: { dataset_id: 'other.json' } }, { action: 'subset', filter: {} }
  ]) await assert.rejects(datasetAction(gateway, { datasetId, ...fields }, signal), /Invalid dataset action/);
  const result = await datasetAction(gateway, { action: 'query', datasetId, offset: 25, filter: { types: ['Road'] } }, signal);
  assert.equal(result.data.totalMatched, 0);
  assert.deepEqual(calls, [{ name: 'cityjson_query', args: { dataset_id: datasetId, limit: 25, offset: 25, types: ['Road'] } }]);
});
