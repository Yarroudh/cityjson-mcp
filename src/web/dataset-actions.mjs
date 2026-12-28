import * as z from 'zod/v4';
import { filterSchema } from '../core/cityjson-native.mjs';

const reference = z.string().regex(/^[A-Za-z0-9_.:-]{3,300}$/);
const offset = z.number().int().nonnegative().default(0);
const filter = filterSchema.optional();
// Only expose operations on managed files. No raw tool calls, filesystem
// destinations, database connections or extension schema paths.
const actionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('query'), datasetId: reference, filter, offset }),
  z.strictObject({ action: z.literal('statistics'), datasetId: reference, filter, offset }),
  z.strictObject({ action: z.literal('history'), datasetId: reference, offset }),
  z.strictObject({ action: z.literal('compare'), datasetId: reference, baseline: reference, offset }),
  z.strictObject({ action: z.literal('validate'), datasetId: reference }),
  z.strictObject({ action: z.literal('subset'), datasetId: reference, filter: filterSchema }),
  z.strictObject({ action: z.literal('invalid'), datasetId: reference }),
  z.strictObject({ action: z.literal('export'), datasetId: reference,
    format: z.enum(['jsonl', 'obj', 'glb', 'stl', 'b3dm', 'gml']) })
]);

export async function datasetAction(gateway, body, signal) {
  const parsed = actionSchema.safeParse(body);
  if (!parsed.success) throw new Error('Invalid dataset action. ' + parsed.error.issues[0].message);
  const { action, datasetId, ...options } = parsed.data;
  let tool = 'cityjson_' + action;
  if (action === 'invalid') {
    tool = 'cityjson_subset';
    options.invalid_geometry = true;
  }
  if (action === 'query') {
    Object.assign(options, options.filter);
    delete options.filter;
  }
  if (options.offset !== undefined) options.limit = 25;
  if (action === 'export' && options.format === 'gml') {
    tool = 'cityjson_to_citygml';
    delete options.format;
  }
  const result = await gateway.call(tool, { dataset_id: datasetId, ...options }, { signal });
  if (result.isError) {
    let details;
    try { details = JSON.parse(result.modelContent); } catch {}
    throw new Error(details?.error || result.modelContent || 'The operation failed');
  }
  if (action === 'export') {
    if (!result.downloads?.length) throw new Error('The converter returned no downloadable files');
    return { downloads: result.downloads };
  }
  const data = result.structuredContent;
  if (!data) throw new Error('No result returned for ' + action);
  if (action === 'validate') {
    const { schema, geometry, complete, valid } = data;
    return { data: { valid, complete,
      schema: { valid: schema.valid, error: schema.error, report: schema.report },
      geometry: { valid: geometry.valid, error: geometry.error, reportSummary: geometry.reportSummary }
    } };
  }
  if (action === 'subset' || action === 'invalid') {
    const { command, ...summary } = data;
    return { data: summary };
  }
  return { data };
}
