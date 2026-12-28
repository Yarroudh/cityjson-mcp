import fs from 'node:fs/promises';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { vertexBounds } from '../core/cityjson-native.mjs';
import { exportDirectory, publishFiles } from './outputs.mjs';
import { runCommand, executableStatus } from '../core/command-runner.mjs';

const wrapper = fileURLToPath(new URL('./cjio-cli.py', import.meta.url));

export function verifyProjection(model, epsg, inputBounds) {
  const { scale, translate } = model.transform || {};
  if (!model.metadata?.referenceSystem?.endsWith('/EPSG/0/' + epsg)) {
    throw new Error('Reprojection failed to set the requested target CRS');
  }
  if (![scale, translate].every(v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)) ||
      scale.some(n => n <= 0)) {
    throw new Error('Reprojection produced an invalid transform. Use the bundled cjio or configure CJIO_PYTHON to preserve precision.');
  }
  const bounds = vertexBounds(model);
  const isPoint = box => box[0] === box[3] && box[1] === box[4] && box[2] === box[5];
  if (inputBounds && (!bounds || (!isPoint(inputBounds) && isPoint(bounds)))) {
    throw new Error('Reprojection collapsed the geometry. Increase coordinate precision.');
  }
  const extent = model.metadata.geographicalExtent;
  if (bounds && extent && (extent.length !== 6 || bounds.some((v, i) =>
    !Number.isFinite(extent[i]) || Math.abs(v - extent[i]) > scale[i % 3] + Math.abs(v) * 1e-12))) {
    throw new Error('Reprojected coordinates disagree with the reported geographical extent');
  }
}

export class CjioAdapter {
  constructor(datasetManager) {
    this.dm = datasetManager;
    this.bin = process.env.CJIO_BIN || 'cjio';
    const bundled = '/opt/cjio/bin/python';
    this.python = process.env.CJIO_PYTHON || (this.bin === 'cjio' && existsSync(bundled) ? bundled : null);
  }

  status() {
    return this.python ? executableStatus(this.python, [wrapper, '--version']) : executableStatus(this.bin, ['--version']);
  }

  run(args, options) {
    if (!this.python) return runCommand(this.bin, args, options);
    // Large ID selections exceed OS command-line limits. The wrapper receives
    // them on stdin except for collect, where stdin carries CityJSONSeq.
    if (options?.stdin === undefined && args.includes('subset')) {
      return runCommand(this.python, [wrapper, '--args-stdin'], { ...options, stdin: JSON.stringify(args) });
    }
    return runCommand(this.python, [wrapper, ...args], options);
  }

  async transform(datasetId, operation, opArgs = [], suffix = 'city.json', options = {}) {
    const ds = this.dm.get(datasetId);
    const output = this.dm.makeDerivedPath(datasetId, suffix);
    const args = ['--suppress_msg', ds.path, operation, ...opArgs, 'save', output];
    try {
      const result = await this.run(args, { signal: options.signal });
      const derived = await this.dm.registerDerived(output, `cjio:${operation}`, [datasetId], options.validate);
      return { result, derived };
    } catch (error) {
      await fs.rm(output, { force: true });
      throw error;
    }
  }

  async subset(datasetId, options, commandOptions = {}) {
    const selectors = [options.ids?.length, options.types?.length, options.bbox, options.radius, options.random];
    if (selectors.filter(Boolean).length !== 1) {
      throw new Error('cityjson_subset requires exactly one selector. Combine filters with cityjson_query first, then pass the matching IDs.');
    }
    const args = [];
    for (const id of options.ids || []) args.push('--id', id);
    if (options.bbox) args.push('--bbox', ...options.bbox.map(String));
    if (options.radius) args.push('--radius', ...options.radius.map(String));
    if (options.random !== undefined) args.push('--random', String(options.random));
    for (const type of options.types || []) args.push('--cotype', type);
    if (options.exclude) args.push('--exclude');
    return this.transform(datasetId, 'subset', args, 'city.json', commandOptions);
  }

  filterLod(datasetId, lod, options = {}) { return this.transform(datasetId, 'lod_filter', [String(lod)], 'city.json', options); }
  async reproject(datasetId, epsg, digit, options = {}) {
    const input = await this.dm.load(datasetId);
    if (!/\/EPSG\/[^/]+\/\d+$/.test(input.metadata?.referenceSystem || '')) {
      throw new Error('A source EPSG CRS is required. Assign the known source CRS before reprojecting.');
    }
    const inputBounds = vertexBounds(input);
    const args = digit === undefined ? [] : ['--digit', String(digit)];
    args.push(String(epsg));
    return this.transform(datasetId, 'crs_reproject', args, 'city.json', {
      ...options, validate: model => verifyProjection(model, epsg, inputBounds)
    });
  }
  assignCrs(datasetId, epsg, options = {}) { return this.transform(datasetId, 'crs_assign', [String(epsg)], 'city.json', options); }
  translate(datasetId, minxyz, options = {}) {
    const args = minxyz ? ['--minxyz', ...minxyz.map(String)] : [];
    return this.transform(datasetId, 'crs_translate', args, 'city.json', options);
  }
  clean(datasetId, options = {}) { return this.transform(datasetId, 'vertices_clean', [], 'city.json', options); }
  triangulate(datasetId, sloppy = false, options = {}) { return this.transform(datasetId, 'triangulate', sloppy ? ['--sloppy'] : [], 'city.json', options); }
  removeTextures(datasetId, options = {}) { return this.transform(datasetId, 'textures_remove', [], 'city.json', options); }
  removeMaterials(datasetId, options = {}) { return this.transform(datasetId, 'materials_remove', [], 'city.json', options); }
  renameAttribute(datasetId, oldName, newName, options = {}) { return this.transform(datasetId, 'attribute_rename', [oldName, newName], 'city.json', options); }
  removeAttribute(datasetId, name, options = {}) { return this.transform(datasetId, 'attribute_remove', [name], 'city.json', options); }
  upgrade(datasetId, options = {}) { return this.transform(datasetId, 'upgrade', [], 'city.json', options); }

  async merge(datasetIds, options = {}) {
    if (!Array.isArray(datasetIds) || datasetIds.length < 2) throw new Error('cityjson_merge needs at least two dataset IDs');
    const [first, ...rest] = datasetIds.map(id => this.dm.get(id));
    const output = this.dm.makeDerivedPath(datasetIds[0], 'city.json');
    const args = ['--suppress_msg', first.path];
    for (const other of rest) args.push('merge', other.path);
    args.push('save', output);
    const result = await this.run(args, { signal: options.signal });
    return { result, derived: await this.dm.registerDerived(output, 'cjio:merge', datasetIds) };
  }

  async export(datasetId, format, destination, sloppy = false, options = {}) {
    const ds = this.dm.get(datasetId);
    const target = destination ? this.dm.pathPolicy.assertWritable(destination) : null;
    const filename = target ? path.basename(target) : ds.filename.replace(/(?:\.city)?\.json$/i, '') + '.' + format;
    if (!filename.toLowerCase().endsWith('.' + format)) throw new Error('Export filename must end in .' + format);
    const directory = await exportDirectory(this.dm);
    const output = path.join(directory, filename);
    const args = ['--suppress_msg', ds.path, 'export'];
    if (sloppy) args.push('--sloppy');
    args.push(format, output);
    const result = await this.run(args, { signal: options.signal });
    const outputs = [output];
    const material = output.replace(/\.obj$/i, '.mtl');
    if (format === 'obj' && existsSync(material)) outputs.push(material);
    const files = await publishFiles(this.dm, outputs, target && path.dirname(target));
    return { datasetId, format, requestedDestination: target, files, outputs, stdout: result.stdout, stderr: result.stderr };
  }

  async cityjsonToSeqFile(datasetId, signal) {
    const ds = this.dm.get(datasetId);
    const output = this.dm.makeDerivedPath(datasetId, 'city.jsonl');
    await this.run(['--suppress_msg', ds.path, 'export', 'jsonl', output], { signal });
    return output;
  }

  async seqFileToCityJSON(seqPath, operation = 'cjio:collect', signal) {
    const output = path.join(this.dm.pathPolicy.workspace, `collect-${Date.now()}-${Math.random().toString(16).slice(2)}.city.json`);
    const stdin = await fs.readFile(seqPath);
    await this.run(['--suppress_msg', 'stdin', 'save', output], { stdin, signal });
    return this.dm.registerDerived(output, operation, []);
  }
}
