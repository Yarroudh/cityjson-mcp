import { isDeepStrictEqual } from 'node:util';
import { matchingObjects, objectBBox, dequantizeVertex } from './cityjson-native.mjs';

function increment(counts, key) {
  counts[key] = (counts[key] || 0) + 1;
}

// Aggregate over the same stream used by query and subset. Pagination only
// affects the returned attribute table, never counts or numeric summaries.
export function statistics(model, { filter, limit = 100, offset = 0 } = {}) {
  const types = Object.create(null);
  const lods = Object.create(null);
  const geometryTypes = Object.create(null);
  const fields = new Map();
  let totalMatched = 0;
  let withoutGeometry = 0;
  let bounds = null;
  for (const { obj, calculatedBBox } of matchingObjects(model, filter)) {
    totalMatched++;
    increment(types, obj.type);
    const box = calculatedBBox || objectBBox(model, obj, filter?.include_children);
    if (!box) withoutGeometry++;
    else if (!bounds) bounds = box;
    else for (let i = 0; i < 6; i++) bounds[i] = i < 3 ? Math.min(bounds[i], box[i]) : Math.max(bounds[i], box[i]);
    const levels = new Set();
    for (const geometry of obj.geometry || []) {
      increment(geometryTypes, geometry.type);
      if (geometry.lod != null) levels.add(String(geometry.lod));
    }
    for (const level of levels) increment(lods, level);
    for (const [name, value] of Object.entries(obj.attributes || {})) {
      if (!fields.has(name)) fields.set(name, { name, present: 0, nulls: 0, numeric: 0 });
      const field = fields.get(name);
      field.present++;
      if (value === null) field.nulls++;
      if (!Number.isFinite(value)) continue;
      field.numeric++;
      field.min = Math.min(field.min ?? value, value);
      field.max = Math.max(field.max ?? value, value);
      if (field.numeric === 1) field.mean = value;
      else {
        const delta = value - field.mean;
        field.mean = Number.isFinite(delta) ? field.mean + delta / field.numeric
          : field.mean * ((field.numeric - 1) / field.numeric) + value / field.numeric;
      }
    }
  }
  const attributes = [...fields.keys()].sort().slice(offset, offset + limit).map(name => {
    const field = fields.get(name);
    return { ...field, missing: totalMatched - field.present };
  });
  return { totalMatched, types, lods, geometryTypes, bounds, withoutGeometry,
    attributeCount: fields.size, offset, limit, attributes };
}

// Compare coordinates in dataset units so compacting vertex indices alone
// doesn't mark every object as changed. Preserve ring and geometry order.
function geometryData(model, geometries = []) {
  function coordinates(index) {
    if (Array.isArray(index)) return index.map(coordinates);
    if (!Number.isInteger(index) || !model.vertices[index]) throw new Error('Invalid vertex index in comparison');
    return dequantizeVertex(model.vertices[index], model.transform);
  }
  return geometries.map(geometry => ({ ...geometry, boundaries: coordinates(geometry.boundaries) }));
}

function changedFields(before, after, id) {
  const left = before.CityObjects[id], right = after.CityObjects[id];
  const fields = [];
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    if (key === 'geometry') {
      if (!isDeepStrictEqual(geometryData(before, left.geometry), geometryData(after, right.geometry))) fields.push(key);
    } else if (!isDeepStrictEqual(left[key], right[key])) fields.push(key);
  }
  return fields;
}

export function compareModels(before, after, { offset = 0, limit = 100 } = {}) {
  const counts = { added: 0, removed: 0, changed: 0, unchanged: 0 };
  const changes = [];
  let totalChanges = 0;
  function record(id, status, fields) {
    counts[status]++;
    if (status === 'unchanged') return;
    if (totalChanges++ >= offset && changes.length < limit) changes.push({ id, status, ...(fields && { fields }) });
  }
  for (const id of Object.keys(before.CityObjects)) {
    if (!Object.hasOwn(after.CityObjects, id)) record(id, 'removed');
    else {
      const fields = changedFields(before, after, id);
      record(id, fields.length ? 'changed' : 'unchanged', fields);
    }
  }
  for (const id of Object.keys(after.CityObjects)) if (!Object.hasOwn(before.CityObjects, id)) record(id, 'added');
  const datasetChanges = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key =>
    !['CityObjects', 'vertices'].includes(key) && !isDeepStrictEqual(before[key], after[key]));
  return { counts, datasetChanges, beforeCRS: before.metadata?.referenceSystem ?? null,
    afterCRS: after.metadata?.referenceSystem ?? null, totalChanges, offset, limit, changes };
}

// cjio expands top-level objects to include children. Resolve a matching
// BuildingPart to its root so that a child-only match is never dropped.
export function selectionRoots(model, ids) {
  const roots = new Set(), visited = new Set(), queue = [...ids];
  while (queue.length) {
    const id = queue.pop();
    if (visited.has(id)) continue;
    visited.add(id);
    if (!Object.hasOwn(model.CityObjects, id)) throw new Error('Missing CityObject ' + id);
    const parents = model.CityObjects[id].parents;
    if (!parents?.length) roots.add(id);
    else for (const parent of parents) queue.push(parent);
  }
  if (!roots.size) throw new Error('No top-level objects found for the selection');
  return [...roots];
}
