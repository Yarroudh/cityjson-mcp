import * as z from 'zod/v4';
import { registerDownloads } from './downloads.mjs';
import { jsonResult, errorResult } from '../util/mcp-result.mjs';
import { queryCityObjects, objectBBox, filterFields, filterSchema, matchingObjects, bboxSchema as bbox } from '../core/cityjson-native.mjs';
import { statistics, compareModels, selectionRoots } from '../core/analysis.mjs';

const page = {
  limit: z.number().int().min(1).max(500).default(100),
  offset: z.number().int().min(0).default(0)
};
const datasetId = z.string().min(3).describe('Filename returned by cityjson_open, cityjson_import, or a transformation. Internal dataset handles also work for compatibility.');
const dbConnection = z.object({
  host: z.string().min(1),
  user: z.string().min(1),
  database: z.string().min(1),
  schema: z.string().min(1).regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
});

function safe(handler) {
  return async (args, ctx) => {
    try { return await handler(args || {}, ctx); }
    catch (error) {
      if (ctx?.mcpReq?.signal?.aborted || error?.name === 'AbortError') throw error;
      return errorResult(error);
    }
  };
}

function commandOptions(ctx) {
  return { signal: ctx?.mcpReq?.signal };
}

async function reportProgress(ctx, progress, total, message) {
  const progressToken = ctx?.mcpReq?._meta?.progressToken;
  if (progressToken === undefined) return;
  await ctx.mcpReq.notify({
    method: 'notifications/progress',
    params: { progressToken, progress, total, message }
  });
}

// Keep large face reports off the web stdio transport. The complete file
// stays in the workspace and invalid_geometry reads the full set server-side.
function validationResult(geometry) {
  if (process.env.CITYJSON_MCP_WEB_HOST !== '1' || !geometry.reportSummary) return geometry;
  const { report, stdout, reportSummary, ...rest } = geometry;
  const { invalidFeatures, invalidObjectIds, ...counts } = reportSummary;
  const limited = invalidFeatures.length > 100;
  return {
    ...rest,
    reportSummary: {
      ...counts,
      invalidFeatures: invalidFeatures.slice(0, 100),
      invalidObjectIds: invalidObjectIds.slice(0, 100),
      truncated: limited,
      ...(limited && { selection: 'Use cityjson_subset with invalid_geometry=true for the complete set.' })
    }
  };
}

function commandSummary(result) {
  if (!result) return undefined;
  return { durationMs: result.durationMs, stderr: result.stderr?.trim() || undefined, stdout: result.stdout?.trim() || undefined };
}

export function registerTools(server, deps) {
  const downloads = registerDownloads(server);
  const { dm, cjio, cjval, val3dity, citygml, cjdb, knowledge, pathPolicy } = deps;

  server.registerTool('cityjson_backend_status', {
    title: 'CityJSON backend status',
    description: 'Check which external CityJSON/CityGML engines are installed and callable. Run this first when a backend-dependent operation fails.',
    inputSchema: z.object({})
  }, safe(async () => jsonResult({
    pathPolicy: pathPolicy.describe(),
    backends: {
      cjio: await cjio.status(),
      cjval: await cjval.status(),
      val3dity: await val3dity.status(),
      citygmlTools: await citygml.status(),
      cjdb: await cjdb.status()
    }
  })));

  server.registerTool('cityjson_open', {
    title: 'Open a CityJSON file',
    description: 'Open a CityJSON file from an optional configured project or data folder by filename, relative path, or full server-visible path. The server snapshots the file and returns its filename for later tools.',
    inputSchema: z.object({
      source: z.string().min(1).describe('CityJSON filename or relative path in an optional configured data folder, or full server-visible path. For an attached file, use cityjson_upload.')
    })
  }, safe(async ({ source }) => jsonResult(await dm.open(source))));

  server.registerTool('cityjson_list_imports', {
    title: 'List CityJSON input files',
    description: 'List JSON files in the configured input inbox. Use this when the user did not name an attached/imported file or when cityjson_import reports multiple candidates. Returns filenames only; never ask the user for an absolute path.',
    inputSchema: z.object({})
  }, safe(async () => jsonResult(await dm.listImports())));

  server.registerTool('cityjson_import', {
    title: 'Import CityJSON from the input inbox',
    description: 'Register a CityJSON file already placed in the configured input inbox and return its filename. This is for clients with an upload bridge, such as Datum. If filename is omitted, the inbox must contain exactly one JSON file.',
    inputSchema: z.object({
      filename: z.string().min(1).max(255).optional().describe('Filename shown by cityjson_list_imports or supplied by the chat application attachment metadata.'),
      display_filename: z.string().min(1).max(255).optional().describe('Original user-visible filename when an upload bridge stores the file under a generated name.')
    })
  }, safe(async ({ filename, display_filename }) => jsonResult(await dm.importFile(filename, display_filename))));

  server.registerTool('cityjson_import_text', {
    title: 'Import a small CityJSON text document',
    description: 'Import a small complete CityJSON document already available as text, including a small chat attachment exposed to the model by the client. Preserve the original filename. For missing, incomplete, or large attachments, use cityjson_upload.',
    inputSchema: z.object({
      content: z.string().min(2).describe('Complete UTF-8 CityJSON document as JSON text.'),
      filename: z.string().min(1).max(200).default('import.city.json').describe('Display filename used for the managed workspace copy.')
    })
  }, safe(async ({ content, filename }) => jsonResult(await dm.importContent(content, filename))));

  server.registerTool('cityjson_download', {
    title: 'Download CityJSON content',
    description: 'Prepare an opened or transformed dataset for download. The web host streams the managed file directly; standalone MCP clients receive an embedded application/json resource within the configured inline-size limit.',
    inputSchema: z.object({
      dataset_id: datasetId,
      filename: z.string().min(1).max(200).optional().describe('Optional suggested download filename.')
    })
  }, safe(async ({ dataset_id, filename }) => {
    const reference = await dm.downloadReference(dataset_id, filename);
    return downloads.dataset(reference);
  }));

  server.registerTool('cityjson_info', {
    title: 'Inspect CityJSON',
    description: 'Return metadata, object counts, types, LoDs, attribute names, transform and extensions for an opened dataset.',
    inputSchema: z.object({ dataset_id: datasetId })
  }, safe(async ({ dataset_id }) => jsonResult(await dm.inspect(dataset_id))));

  server.registerTool('cityjson_save', {
    title: 'Save CityJSON',
    description: 'Copy an opened/derived CityJSON dataset to an explicit destination path.',
    inputSchema: z.object({ dataset_id: datasetId, destination: z.string().min(1), overwrite: z.boolean().default(false) })
  }, safe(async ({ dataset_id, destination, overwrite }) => jsonResult(await dm.save(dataset_id, destination, overwrite))));

  server.registerTool('cityjson_list_objects', {
    title: 'List CityObjects',
    description: 'List CityObjects with IDs, types, selected attributes and LoDs. Supports filtering by CityObject type and pagination.',
    inputSchema: z.strictObject({ dataset_id: datasetId, types: z.array(z.string().min(1)).min(1).optional(), limit: z.number().int().min(1).max(5000).default(100), offset: z.number().int().min(0).default(0) })
  }, safe(async ({ dataset_id, types, limit, offset }) => {
    const json = await dm.load(dataset_id);
    return jsonResult(queryCityObjects(json, { types, limit, offset }));
  }));

  server.registerTool('cityjson_get_object', {
    title: 'Get CityObject',
    description: 'Return one complete CityObject and a computed real-world bounding box derived from referenced vertices.',
    inputSchema: z.object({ dataset_id: datasetId, object_id: z.string().min(1), include_children: filterFields.include_children })
  }, safe(async ({ dataset_id, object_id, include_children }) => {
    const json = await dm.load(dataset_id);
    const object = json.CityObjects[object_id];
    if (!Object.hasOwn(json.CityObjects, object_id)) throw new Error(`CityObject not found: ${object_id}`);
    return jsonResult({ id: object_id, bbox: objectBBox(json, object, include_children), object });
  }));

  server.registerTool('cityjson_query', {
    title: 'Query CityObjects',
    description: 'Query CityObjects by IDs, ID substring, types, LoDs, 2D bbox and attribute predicates. Attribute predicates support eq, neq, gt, gte, lt, lte, contains and in.',
    inputSchema: z.strictObject({
      dataset_id: datasetId,
      ...filterFields,
      limit: z.number().int().min(1).max(5000).default(100),
      offset: z.number().int().min(0).default(0)
    })
  }, safe(async ({ dataset_id, ...query }) => jsonResult(queryCityObjects(await dm.load(dataset_id), query))));

  server.registerTool('cityjson_statistics', {
    title: 'Summarize objects and attributes',
    description: 'Compute counts by type, LoD and geometry, decoded bounds, missing attributes and numeric ranges and means across every matching object. Only attribute rows are paginated.',
    inputSchema: z.strictObject({ dataset_id: datasetId, filter: filterSchema.optional(), ...page })
  }, safe(async ({ dataset_id, ...options }) => jsonResult(statistics(await dm.load(dataset_id), options))));

  server.registerTool('cityjson_compare', {
    title: 'Compare two datasets',
    description: 'Compare a baseline file with the current file by CityObject ID. Count additions, removals and changes, list changed fields and report dataset-level differences. Coordinates are decoded without reprojection.',
    inputSchema: z.strictObject({ baseline: datasetId.describe('Earlier filename used for comparison.'), dataset_id: datasetId, ...page })
  }, safe(async ({ baseline, dataset_id, ...options }) => {
    const [before, after] = await Promise.all([dm.load(baseline), dm.load(dataset_id)]);
    return jsonResult(compareModels(before, after, options));
  }));

  server.registerTool('cityjson_history', {
    title: 'Trace dataset history',
    description: 'List the current file and its ancestors, including operation, creation time and parent filenames. Use these filenames to compare or retrieve earlier versions.',
    inputSchema: z.strictObject({ dataset_id: datasetId, ...page })
  }, safe(async ({ dataset_id, ...options }) => jsonResult(dm.history(dataset_id, options))));

  server.registerTool('cityjson_validate_schema', {
    title: 'Validate CityJSON syntax and schema',
    description: 'Validate a dataset with the official cjval validator: JSON syntax, CityJSON schemas, extensions and additional structural consistency checks.',
    inputSchema: z.object({ dataset_id: datasetId, extension_schemas: z.array(z.string()).default([]) })
  }, safe(async ({ dataset_id, extension_schemas }, ctx) => {
    await reportProgress(ctx, 0, 1, 'Running structural validation');
    const result = await cjval.validate(dataset_id, extension_schemas, commandOptions(ctx));
    await reportProgress(ctx, 1, 1, 'Structural validation complete');
    return jsonResult(result);
  }));

  server.registerTool('cityjson_validate_geometry', {
    title: 'Validate 3D geometry',
    description: 'Validate CityJSON 3D primitives with val3dity according to ISO 19107 concepts and CityJSON-specific geometric checks. Returns a report summary. Use cityjson_subset with invalid_geometry=true for all invalid objects.',
    inputSchema: z.object({ dataset_id: datasetId, verbose: z.boolean().default(false) })
  }, safe(async ({ dataset_id, verbose }, ctx) => {
    await reportProgress(ctx, 0, 1, 'Running geometric validation');
    const result = await val3dity.validate(dataset_id, { verbose, ...commandOptions(ctx) });
    await reportProgress(ctx, 1, 1, 'Geometric validation complete');
    return jsonResult(validationResult(result));
  }));

  server.registerTool('cityjson_validate', {
    title: 'Validate CityJSON completely',
    description: 'Run cjval and val3dity and return one combined structural + geometric validation result. Use cityjson_subset with invalid_geometry=true to select every invalid geometry.',
    inputSchema: z.object({ dataset_id: datasetId })
  }, safe(async ({ dataset_id }, ctx) => {
    await reportProgress(ctx, 0, 2, 'Starting structural and geometric validation');
    let completed = 0;
    const tracked = async (promise, message) => {
      try { return await promise; }
      finally {
        completed += 1;
        await reportProgress(ctx, completed, 2, message);
      }
    };
    const [schema, geometry] = await Promise.allSettled([
      tracked(cjval.validate(dataset_id, [], commandOptions(ctx)), 'Structural validation complete'),
      tracked(val3dity.validate(dataset_id, commandOptions(ctx)), 'Geometric validation complete')
    ]);
    ctx?.mcpReq?.signal?.throwIfAborted();
    const schemaResult = schema.status === 'fulfilled' ? schema.value : { valid: null, error: schema.reason?.message };
    const geometryResult = geometry.status === 'fulfilled' ? geometry.value : { valid: null, error: geometry.reason?.message };
    const complete = typeof schemaResult.valid === 'boolean' && typeof geometryResult.valid === 'boolean';
    const valid = complete ? (schemaResult.valid === true && geometryResult.valid === true) : null;
    return jsonResult({ datasetId: dataset_id, complete, valid, schema: schemaResult, geometry: validationResult(geometryResult) });
  }));

  server.registerTool('cityjson_subset', {
    title: 'Create CityJSON subset',
    description: 'Create a derived CityJSON subset with cjio using exactly one of IDs, bbox, radius, random count, CityObject types, invalid_geometry or filter. Use filter to combine query conditions across all pages. ID, type and filter selections keep whole parent families. Returns a new filename.',
    inputSchema: z.strictObject({
      dataset_id: datasetId,
      ids: z.array(z.string().min(1)).min(1).optional(),
      bbox: bbox.optional(),
      radius: z.tuple([z.number(), z.number(), z.number().positive()]).optional(),
      random: z.number().int().positive().optional(),
      types: z.array(z.string().min(1)).min(1).optional(),
      filter: filterSchema.optional().describe('Combine query conditions over every matching object. Omit limit and offset.'),
      invalid_geometry: z.boolean().optional().describe('Run val3dity and use all invalid object IDs, even when the displayed report was shortened.'),
      exclude: z.boolean().default(false)
    })
  }, safe(async ({ dataset_id, invalid_geometry, filter, ...options }, ctx) => {
    const selectors = [options.ids, options.types, options.bbox, options.radius, options.random, invalid_geometry, filter];
    if (selectors.filter(Boolean).length !== 1) {
      throw new Error('Choose exactly one subset selector. Use filter to combine query conditions.');
    }
    const command = commandOptions(ctx);
    if (invalid_geometry) {
      const result = await val3dity.validate(dataset_id, command);
      const ids = result.reportSummary?.invalidObjectIds;
      if (result.valid === null || !ids || ids.length !== result.reportSummary.invalidFeatureCount) {
        throw new Error('Could not obtain a complete set of invalid object IDs');
      }
      if (!ids.length) throw new Error('No invalid object IDs were reported');
      options.ids = ids;
    }
    let matchedCount;
    if (filter || options.types || options.ids) {
      const model = await dm.load(dataset_id);
      const conditions = filter || { types: options.types };
      const matched = new Set(options.ids || Array.from(matchingObjects(model, conditions), match => match.id));
      matchedCount = matched.size;
      if (!matchedCount) throw new Error('No objects match the supplied filter');
      options = { ids: selectionRoots(model, matched), exclude: options.exclude };
      command.validate = output => {
        for (const id of matched) {
          if (Object.hasOwn(output.CityObjects, id) === options.exclude) {
            throw new Error('The subset did not preserve the requested selection for ' + id);
          }
        }
      };
    }
    const r = await cjio.subset(dataset_id, options, command);
    return jsonResult({ ...r.derived, matchedCount, backend: 'cjio', command: commandSummary(r.result) });
  }));

  server.registerTool('cityjson_filter_lod', {
    title: 'Filter CityJSON LoD',
    description: 'Keep only one level of detail using cjio lod_filter. Returns a new filename.',
    inputSchema: z.object({ dataset_id: datasetId, lod: z.string().min(1) })
  }, safe(async ({ dataset_id, lod }, ctx) => {
    const r = await cjio.filterLod(dataset_id, lod, commandOptions(ctx)); return jsonResult({ ...r.derived, backend: 'cjio', command: commandSummary(r.result) });
  }));

  server.registerTool('cityjson_reproject', {
    title: 'Reproject CityJSON',
    description: 'Reproject coordinates to a target EPSG CRS with cjio. The source file must already define a CRS. Returns a new filename.',
    inputSchema: z.object({ dataset_id: datasetId, epsg: z.number().int().positive(), digit: z.number().int().min(1).max(12).optional() })
  }, safe(async ({ dataset_id, epsg, digit }, ctx) => {
    const r = await cjio.reproject(dataset_id, epsg, digit, commandOptions(ctx)); return jsonResult({ ...r.derived, backend: 'cjio', command: commandSummary(r.result) });
  }));

  server.registerTool('cityjson_assign_crs', {
    title: 'Assign CityJSON CRS',
    description: 'Assign/update the EPSG reference without changing coordinate values using cjio. Returns a new filename.',
    inputSchema: z.object({ dataset_id: datasetId, epsg: z.number().int().positive() })
  }, safe(async ({ dataset_id, epsg }, ctx) => { const r = await cjio.assignCrs(dataset_id, epsg, commandOptions(ctx)); return jsonResult({ ...r.derived, backend: 'cjio' }); }));

  server.registerTool('cityjson_translate', {
    title: 'Translate CityJSON coordinates',
    description: 'Translate CityJSON coordinates with cjio. With minxyz, coordinates are shifted relative to the supplied minimum; without it cjio uses the model minimum.',
    inputSchema: z.object({ dataset_id: datasetId, minxyz: z.tuple([z.number(), z.number(), z.number()]).optional() })
  }, safe(async ({ dataset_id, minxyz }, ctx) => { const r = await cjio.translate(dataset_id, minxyz, commandOptions(ctx)); return jsonResult({ ...r.derived, backend: 'cjio' }); }));

  server.registerTool('cityjson_clean_vertices', {
    title: 'Clean CityJSON vertices',
    description: 'Remove duplicate and orphan vertices with cjio vertices_clean. Returns a new filename.',
    inputSchema: z.object({ dataset_id: datasetId })
  }, safe(async ({ dataset_id }, ctx) => { const r = await cjio.clean(dataset_id, commandOptions(ctx)); return jsonResult({ ...r.derived, backend: 'cjio' }); }));

  server.registerTool('cityjson_triangulate', {
    title: 'Triangulate CityJSON',
    description: 'Triangulate surfaces with cjio. Use sloppy=true only when the robust triangulator fails.',
    inputSchema: z.object({ dataset_id: datasetId, sloppy: z.boolean().default(false) })
  }, safe(async ({ dataset_id, sloppy }, ctx) => { const r = await cjio.triangulate(dataset_id, sloppy, commandOptions(ctx)); return jsonResult({ ...r.derived, backend: 'cjio' }); }));

  server.registerTool('cityjson_merge', {
    title: 'Merge CityJSON datasets',
    description: 'Merge two or more opened CityJSON files with cjio. Returns a new filename.',
    inputSchema: z.object({ dataset_ids: z.array(datasetId).min(2) })
  }, safe(async ({ dataset_ids }, ctx) => { const r = await cjio.merge(dataset_ids, commandOptions(ctx)); return jsonResult({ ...r.derived, backend: 'cjio' }); }));

  server.registerTool('cityjson_attribute_rename', {
    title: 'Rename CityJSON attribute',
    description: 'Rename an attribute across CityObjects with cjio.',
    inputSchema: z.object({ dataset_id: datasetId, old_name: z.string().min(1), new_name: z.string().min(1) })
  }, safe(async ({ dataset_id, old_name, new_name }, ctx) => { const r = await cjio.renameAttribute(dataset_id, old_name, new_name, commandOptions(ctx)); return jsonResult({ ...r.derived, backend: 'cjio' }); }));

  server.registerTool('cityjson_attribute_remove', {
    title: 'Remove CityJSON attribute',
    description: 'Remove an attribute across CityObjects with cjio.',
    inputSchema: z.object({ dataset_id: datasetId, name: z.string().min(1) })
  }, safe(async ({ dataset_id, name }, ctx) => { const r = await cjio.removeAttribute(dataset_id, name, commandOptions(ctx)); return jsonResult({ ...r.derived, backend: 'cjio' }); }));

  server.registerTool('cityjson_remove_textures', {
    title: 'Remove CityJSON textures',
    description: 'Remove all textures with cjio. Returns a new filename.',
    inputSchema: z.object({ dataset_id: datasetId })
  }, safe(async ({ dataset_id }, ctx) => { const r = await cjio.removeTextures(dataset_id, commandOptions(ctx)); return jsonResult({ ...r.derived, backend: 'cjio' }); }));

  server.registerTool('cityjson_remove_materials', {
    title: 'Remove CityJSON materials',
    description: 'Remove all materials with cjio. Returns a new filename.',
    inputSchema: z.object({ dataset_id: datasetId })
  }, safe(async ({ dataset_id }, ctx) => { const r = await cjio.removeMaterials(dataset_id, commandOptions(ctx)); return jsonResult({ ...r.derived, backend: 'cjio' }); }));

  server.registerTool('cityjson_upgrade', {
    title: 'Upgrade CityJSON',
    description: 'Upgrade an older supported CityJSON file to the version supported by the installed cjio.',
    inputSchema: z.object({ dataset_id: datasetId })
  }, safe(async ({ dataset_id }, ctx) => { const r = await cjio.upgrade(dataset_id, commandOptions(ctx)); return jsonResult({ ...r.derived, backend: 'cjio' }); }));

  server.registerTool('cityjson_export', {
    title: 'Export CityJSON',
    description: 'Export an opened CityJSON dataset with cjio to jsonl, obj, stl, glb or b3dm. Outputs are attached directly. Omit destination unless a server-side copy is requested.',
    inputSchema: z.object({ dataset_id: datasetId, format: z.enum(['jsonl','obj','stl','glb','b3dm']), destination: z.string().min(1).optional(), sloppy: z.boolean().default(false) })
  }, safe(async (args, ctx) => downloads.exported(await cjio.export(args.dataset_id, args.format, args.destination, args.sloppy, commandOptions(ctx)))));

  server.registerTool('citygml_to_cityjson', {
    title: 'Convert CityGML to CityJSON',
    description: 'Convert a CityGML 1.0/2.0/3.0 GML/XML file to CityJSON using citygml-tools. A regular CityJSON output is automatically registered and returned by filename.',
    inputSchema: z.object({ source: z.string().min(1), json_lines: z.boolean().default(false) })
  }, safe(async ({ source, json_lines }, ctx) => downloads.exported(await citygml.toCityJSON(source, { jsonLines: json_lines, ...commandOptions(ctx) }))));

  server.registerTool('cityjson_to_citygml', {
    title: 'Convert CityJSON to CityGML',
    description: 'Convert an opened CityJSON dataset to CityGML using citygml-tools. The installed citygml-tools version controls the default target encoding.',
    inputSchema: z.object({ dataset_id: datasetId, crs_name: z.string().optional(), output_directory: z.string().optional() })
  }, safe(async ({ dataset_id, crs_name, output_directory }, ctx) => downloads.exported(await citygml.fromCityJSON(dataset_id, { crsName: crs_name, outputDirectory: output_directory, ...commandOptions(ctx) }))));

  server.registerTool('cityjson_db_import', {
    title: 'Import CityJSON into cjdb',
    description: 'Convert the dataset to CityJSONSeq with cjio and import it into PostgreSQL/PostGIS using cjdb. PostgreSQL password should be supplied through PGPASSWORD, not tool arguments.',
    inputSchema: z.object({ dataset_id: datasetId, connection: dbConnection, attribute_indexes: z.array(z.string()).default([]), partial_attribute_indexes: z.array(z.string()).default([]) })
  }, safe(async ({ dataset_id, connection, attribute_indexes, partial_attribute_indexes }, ctx) => jsonResult(await cjdb.importDataset(dataset_id, connection, { attributeIndexes: attribute_indexes, partialAttributeIndexes: partial_attribute_indexes, ...commandOptions(ctx) }))));

  server.registerTool('cityjson_db_export', {
    title: 'Export CityJSON from cjdb',
    description: 'Export all objects or a read-only SELECT-defined subset from cjdb to CityJSONSeq and optionally collect it into a named CityJSON file.',
    inputSchema: z.strictObject({ connection: dbConnection, query: z.string().optional().describe('Optional SELECT query that returns object_id rows. Mutating SQL and semicolons are rejected.'), collect: z.boolean().default(true) })
  }, safe(async ({ connection, query, collect }, ctx) => {
    const result = await cjdb.exportDataset(connection, { query, collect, ...commandOptions(ctx) });
    return collect ? jsonResult(result) : downloads.exported({ ...result, outputs: [result.cityjsonSeq] });
  }));

  server.registerTool('cityjson_spec_outline', {
    title: 'CityJSON specification outline',
    description: 'Return the bundled outline and canonical URLs for the current CityJSON specification and schemas.',
    inputSchema: z.object({})
  }, safe(async () => jsonResult(await knowledge.index())));

  server.registerTool('cityjson_spec_read', {
    title: 'Read CityJSON specification',
    description: 'Fetch the canonical CityJSON 2.0.2 living specification and return either the beginning or a context window around a search query.',
    inputSchema: z.object({ query: z.string().optional(), max_chars: z.number().int().min(1000).max(150000).default(60000) })
  }, safe(async ({ query, max_chars }, ctx) => jsonResult(await knowledge.specRead({ query, maxChars: max_chars, ...commandOptions(ctx) }))));

  server.registerTool('cityjson_schema_read', {
    title: 'Read CityJSON JSON Schema',
    description: 'Fetch one canonical CityJSON 2.0.2 JSON Schema by name.',
    inputSchema: z.object({ name: z.enum(['cityjson.schema.json','cityjson.min.schema.json','cityjsonfeature.schema.json','cityjsonfeature.min.schema.json','cityobjects.schema.json','geomprimitives.schema.json','geomtemplates.schema.json','metadata.schema.json','appearance.schema.json']).default('cityjson.schema.json') })
  }, safe(async ({ name }, ctx) => jsonResult(await knowledge.schemaRead(name, commandOptions(ctx)))));

  server.registerTool('cityjson_extensions_registry', {
    title: 'Browse CityJSON Extensions registry',
    description: 'Fetch the official CityJSON Extensions registry and optionally return context around a search term.',
    inputSchema: z.object({ query: z.string().optional(), max_chars: z.number().int().min(1000).max(100000).default(50000) })
  }, safe(async ({ query, max_chars }, ctx) => jsonResult(await knowledge.extensionsRegistry({ query, maxChars: max_chars, ...commandOptions(ctx) }))));

  server.registerTool('cityjson_extension_schema', {
    title: 'Read a CityJSON Extension schema',
    description: 'Fetch a registered CityJSON Extension schema from the canonical cityjson.github.io registry URL.',
    inputSchema: z.object({ name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), version: z.string().regex(/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/) })
  }, safe(async ({ name, version }, ctx) => jsonResult(await knowledge.extensionSchema(name, version, commandOptions(ctx)))));
}
