import fs from 'node:fs/promises';
import * as z from 'zod/v4';

export async function readCityJSON(filePath) {
  const text = await fs.readFile(filePath, 'utf8');
  return parseCityJSON(text);
}

export function parseCityJSON(text) {
  let json;
  try { json = JSON.parse(text); }
  catch (error) { throw new Error(`Invalid JSON: ${error.message}`); }
  if (json?.type !== 'CityJSON') throw new Error(`Expected root type CityJSON, got ${JSON.stringify(json?.type)}`);
  if (!json.CityObjects || typeof json.CityObjects !== 'object' || Array.isArray(json.CityObjects) || !Array.isArray(json.vertices)) throw new Error('Missing CityObjects or vertices');
  return json;
}

const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const attributesSchema = z.record(z.string().min(1), z.union([
  scalar,
  z.strictObject({
    eq: scalar.optional(), neq: scalar.optional(),
    gt: z.number().optional(), gte: z.number().optional(),
    lt: z.number().optional(), lte: z.number().optional(),
    contains: z.string().optional(), in: z.array(scalar).min(1).optional()
  }).refine(value => Object.keys(value).length > 0, 'Specify at least one attribute operator')
])).refine(value => Object.keys(value).length > 0, 'Specify at least one attribute');

export const bboxSchema = z.tuple([z.number(), z.number(), z.number(), z.number()])
  .refine(([x, y, xmax, ymax]) => x <= xmax && y <= ymax, 'Bounding box minima must not exceed maxima')
  .describe('2D bbox [minX, minY, maxX, maxY] in the dataset CRS.');

export function dequantizeVertex(vertex, transform) {
  if (!transform?.scale || !transform?.translate) return vertex;
  return vertex.map((v, i) => v * transform.scale[i] + transform.translate[i]);
}

function extendBounds(bounds, vertex, transform) {
  const point = dequantizeVertex(vertex, transform);
  for (let i = 0; i < 3; i++) {
    if (!Number.isFinite(point[i])) throw new Error('Invalid vertex coordinates');
    bounds[i] = Math.min(bounds[i], point[i]);
    bounds[i + 3] = Math.max(bounds[i + 3], point[i]);
  }
}

function emptyBounds() {
  return [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
}

export function vertexBounds(cityjson) {
  const bounds = emptyBounds();
  for (const vertex of cityjson.vertices) extendBounds(bounds, vertex, cityjson.transform);
  return cityjson.vertices.length ? bounds : null;
}

export function objectBBox(cityjson, cityObject, includeChildren = false) {
  const bounds = emptyBounds();
  function visit(value) {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
    } else if (Number.isInteger(value) && cityjson.vertices[value]) {
      extendBounds(bounds, cityjson.vertices[value], cityjson.transform);
    } else {
      throw new Error('Invalid geometry or vertex index in object boundaries');
    }
  }
  const pending = [cityObject];
  const visited = new Set();
  while (pending.length) {
    const current = pending.pop();
    if (visited.has(current)) continue;
    visited.add(current);
    for (const geom of current.geometry || []) visit(geom.boundaries);
    if (!includeChildren) continue;
    for (const id of current.children || []) {
      if (!Object.hasOwn(cityjson.CityObjects, id)) throw new Error('Missing child object ' + id);
      pending.push(cityjson.CityObjects[id]);
    }
  }
  return bounds[0] === Infinity ? null : bounds;
}

function intersects2d(a, b) {
  return !(a[3] < b[0] || a[0] > b[2] || a[4] < b[1] || a[1] > b[3]);
}

function matchesAttributes(attributes, predicates) {
  for (const [key, expected] of predicates) {
    if (!attributes || !Object.hasOwn(attributes, key)) return false;
    const actual = attributes[key];
    if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
      if ('eq' in expected && actual !== expected.eq) return false;
      if ('neq' in expected && actual === expected.neq) return false;
      if (('gt' in expected || 'gte' in expected || 'lt' in expected || 'lte' in expected) && !Number.isFinite(actual)) return false;
      if ('gte' in expected && !(actual >= expected.gte)) return false;
      if ('lte' in expected && !(actual <= expected.lte)) return false;
      if ('gt' in expected && !(actual > expected.gt)) return false;
      if ('lt' in expected && !(actual < expected.lt)) return false;
      if ('contains' in expected && (typeof actual !== 'string' || !actual.includes(expected.contains))) return false;
      if ('in' in expected && (!Array.isArray(expected.in) || !expected.in.includes(actual))) return false;
    } else if (actual !== expected) return false;
  }
  return true;
}

export function summarizeCityJSON(cityjson) {
  const typeCounts = Object.create(null);
  const lods = new Set();
  const attributes = new Set();
  for (const obj of Object.values(cityjson.CityObjects)) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || (obj.geometry !== undefined && !Array.isArray(obj.geometry))) {
      throw new Error('Expected each CityObject to be an object with an optional geometry array');
    }
    typeCounts[obj.type] = (typeCounts[obj.type] || 0) + 1;
    for (const key of Object.keys(obj.attributes || {})) attributes.add(key);
    for (const geom of obj.geometry || []) if (geom.lod !== undefined) lods.add(String(geom.lod));
  }
  return {
    type: cityjson.type,
    version: cityjson.version,
    cityObjectCount: Object.keys(cityjson.CityObjects).length,
    vertexCount: cityjson.vertices.length,
    typeCounts,
    lods: [...lods].sort(),
    attributeNames: [...attributes].sort(),
    metadata: cityjson.metadata || {},
    transform: cityjson.transform || null,
    extensions: cityjson.extensions || {}
  };
}

export const filterFields = {
  ids: z.array(z.string().min(1)).min(1).optional(),
  id_contains: z.string().min(1).optional().describe('Case-insensitive substring of a CityObject ID.'),
  types: z.array(z.string().min(1)).min(1).optional(),
  lods: z.array(z.string().min(1)).min(1).optional().describe('Match any of these LoDs on the object itself.'),
  bbox: bboxSchema.optional(),
  include_children: z.boolean().optional().describe('Include descendant geometry when computing bounding boxes.'),
  attributes: attributesSchema.optional()
};

export const filterSchema = z.strictObject(filterFields).refine(
  filter => Object.keys(filter).some(key => key !== 'include_children'),
  'Supply at least one filter condition'
);

export function* matchingObjects(cityjson, query = {}) {
  const lods = query.lods && new Set(query.lods);
  const fragment = query.id_contains?.toLowerCase();
  const ids = query.ids ? new Set(query.ids) : null;
  const types = query.types ? new Set(query.types) : null;
  const bbox = query.bbox === undefined ? null : bboxSchema.parse(query.bbox);
  const predicates = query.attributes === undefined ? [] : Object.entries(attributesSchema.parse(query.attributes));
  for (const id of Object.keys(cityjson.CityObjects)) {
    const obj = cityjson.CityObjects[id];
    if (ids && !ids.has(id)) continue;
    if (fragment && !id.toLowerCase().includes(fragment)) continue;
    if (types && !types.has(obj.type)) continue;
    if (lods && !obj.geometry?.some(g => g.lod != null && lods.has(String(g.lod)))) continue;
    if (!matchesAttributes(obj.attributes, predicates)) continue;
    let calculatedBBox = null;
    if (bbox) {
      calculatedBBox = objectBBox(cityjson, obj, query.include_children);
      if (!calculatedBBox || !intersects2d(calculatedBBox, bbox)) continue;
    }
    yield { id, obj, calculatedBBox };
  }
}

export function queryCityObjects(cityjson, query = {}) {
  const limit = Math.min(Math.max(query.limit || 100, 1), 5000);
  const offset = Math.max(query.offset || 0, 0);
  const matched = [];
  let totalMatched = 0;

  for (const { id, obj, calculatedBBox } of matchingObjects(cityjson, query)) {
    totalMatched++;
    if (totalMatched <= offset || matched.length >= limit) continue;
    matched.push({
      id,
      type: obj.type,
      attributes: obj.attributes || {},
      lods: [...new Set((obj.geometry || []).map(g => String(g.lod)).filter(v => v !== 'undefined'))],
      bbox: calculatedBBox,
      parents: obj.parents || [],
      children: obj.children || []
    });
  }

  return { totalMatched, offset, limit, objects: matched };
}
