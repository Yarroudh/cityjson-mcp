// Run inside a fresh toolbox container with no persistent volumes.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { McpGateway } from '../src/web/mcp-gateway.mjs';

const gateway = new McpGateway();
await gateway.connect();

async function call(name, args) {
  const result = await gateway.call(name, args);
  assert.equal(result.isError, false, name + ' failed ' + result.modelContent.slice(-500));
  return result;
}

try {
  const sample = JSON.parse(await fs.readFile(new URL('../examples/minimal.city.json', import.meta.url), 'utf8'));
  delete sample.CityObjects['tree-1'];
  sample.vertices.pop();
  sample.metadata.referenceSystem = 'https://www.opengis.net/def/crs/EPSG/0/3857';
  const add = async (filename, model) => (await call('cityjson_import_text', {
    filename, content: JSON.stringify(model)
  })).structuredContent.filename;
  const dataset_id = await add('building.city.json', sample);
  const family = structuredClone(sample);
  family.CityObjects['building-1'].children = ['part'];
  family.CityObjects.part = { type: 'BuildingPart', parents: ['building-1'], geometry: family.CityObjects['building-1'].geometry };
  delete family.CityObjects['building-1'].geometry;
  const source = await add('family.city.json', family);
  const filter = { types: ['BuildingPart'], lods: ['2.2'], bbox: [99, 199, 101, 201] };
  const subsetResult = await call('cityjson_subset', { dataset_id: source, filter });
  assert.equal(subsetResult.structuredContent.matchedCount, 1);
  assert.equal(subsetResult.structuredContent.cityObjectCount, 2);
  const outputName = subsetResult.structuredContent.filename;
  const stats = await call('cityjson_statistics', { dataset_id: outputName, filter });
  assert.equal(stats.structuredContent.totalMatched, 1);
  const history = await call('cityjson_history', { dataset_id: outputName });
  assert.equal(history.structuredContent.versions[1].filename, source);
  const diff = await call('cityjson_compare', { baseline: source, dataset_id: outputName });
  assert.equal(diff.structuredContent.counts.unchanged, 2);
  console.log('Combined filters, hierarchy, statistics, comparison and history passed');

  const validation = await call('cityjson_validate', { dataset_id });
  assert.equal(validation.structuredContent.valid, true);
  const invalid = structuredClone(sample);
  invalid.CityObjects['building-1'].geometry[0].boundaries = [[[0, 2, 1, 3]]];
  const invalidId = await add('invalid.city.json', invalid);
  const subset = await call('cityjson_subset', { dataset_id: invalidId, invalid_geometry: true });
  assert.equal(subset.structuredContent.cityObjectCount, 1);
  invalid.CityObjects['building-1'].geometry[0].boundaries = [[[0, 1, 2, 7]]];
  const badIndex = await add('bad-index.city.json', invalid);
  const verdict = (await call('cityjson_validate', { dataset_id: badIndex })).structuredContent;
  assert.equal(verdict.schema.valid, false);
  if (verdict.geometry.signal || verdict.geometry.error) {
    assert.equal(verdict.geometry.valid, null);
    assert.equal(verdict.complete, false);
  }
  console.log('Validation and invalid geometry selection passed');

  for (const digit of [undefined, 6, 9]) {
    const result = await call('cityjson_reproject', { dataset_id, epsg: 4326, digit });
    const output = result.structuredContent;
    const object = await call('cityjson_get_object', { dataset_id: output.filename, object_id: 'building-1' });
    const [x, y, , maxX, maxY] = object.structuredContent.bbox;
    const tolerance = 10 ** -(digit ?? 8);
    assert.ok(output.transform.scale.every(n => n > 0 && n <= tolerance));
    assert.ok(Math.abs(x - 0.001796630568) < tolerance && Math.abs(y - 0.000898315284) < tolerance);
    assert.ok(Math.abs(maxX - 0.001886462096) < tolerance && Math.abs(maxY - 0.000988146813) < tolerance);
  }
  const original = await call('cityjson_download', { dataset_id });
  assert.deepEqual(JSON.parse(await fs.readFile(original.downloads[0].path)), sample);
  console.log('Reprojection and original preservation passed');

  for (const format of ['jsonl', 'obj', 'glb', 'stl', 'b3dm']) {
    const result = await call('cityjson_export', { dataset_id, format });
    const [file] = result.downloads;
    assert.ok(file.filename.endsWith('.' + format));
    const data = await fs.readFile(file.path);
    assert.ok(data.length > 0 && data.length === file.sizeBytes);
    if (format === 'glb') assert.equal(data.toString('ascii', 0, 4), 'glTF');
    if (format === 'b3dm') assert.equal(data.toString('ascii', 0, 4), 'b3dm');
    if (format === 'jsonl') assert.equal(JSON.parse(data.toString().trim().split('\n')[1]).type, 'CityJSONFeature');
  }
  const gml = await call('cityjson_to_citygml', { dataset_id });
  const converted = await call('citygml_to_cityjson', { source: gml.downloads[0].path });
  assert.equal(converted.structuredContent.derived.cityObjectCount, 1);
  console.log('All export formats and CityGML conversion passed');
} finally {
  await gateway.close();
}
