import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseCityJSON, readCityJSON, summarizeCityJSON } from './cityjson-native.mjs';

export class DatasetManager {
  constructor(pathPolicy) {
    this.pathPolicy = pathPolicy;
    this.datasets = new Map();
    this.registryPath = pathPolicy.workspace ? path.join(pathPolicy.workspace, '.datasets.json') : null;
    this.records = pathPolicy.workspace ? path.join(pathPolicy.workspace, '.datasets') : null;
    this.loadRegistry();
  }

  loadRegistry() {
    // Older workspaces have a single JSON registry. Keep it as a read-only
    // baseline. New records are immutable and can be published independently.
    if (!this.registryPath) return;
    if (fsSync.existsSync(this.registryPath)) {
      const legacy = this.readRecord(this.registryPath);
      if (Array.isArray(legacy?.datasets)) for (const dataset of legacy.datasets) this.restore(dataset);
    }
    if (!fsSync.existsSync(this.records)) return;
    for (const name of fsSync.readdirSync(this.records)) {
      if (!name.endsWith('.json')) continue;
      this.restore(this.readRecord(path.join(this.records, name)));
    }
  }

  readRecord(filename) {
    try { return JSON.parse(fsSync.readFileSync(filename, 'utf8')); }
    catch (error) {
      console.error('[cityjson-mcp] Could not restore registry entry ' + path.basename(filename) + ': ' + error.message);
      return null;
    }
  }

  restore(dataset) {
    if (!dataset || !/^cj_[a-f0-9]{12}$/.test(dataset.id) || typeof dataset.path !== 'string') return;
    try {
      const filePath = this.pathPolicy.assertReadable?.(dataset.path) ?? dataset.path;
      if (fsSync.statSync(filePath).isFile()) this.datasets.set(dataset.id, { ...dataset, path: filePath });
    } catch { /* Missing or no longer permitted files are unavailable. */ }
  }

  async remember(dataset) {
    if (this.records) {
      await fs.mkdir(this.records, { recursive: true });
      const temporary = path.join(this.records, crypto.randomUUID() + '.tmp');
      const requested = dataset.filename;
      // The hard link atomically claims the display name across simultaneous
      // tools and processes, without making a partially written file visible.
      try {
        for (;;) {
          await fs.writeFile(temporary, JSON.stringify(dataset), { flag: 'wx' });
          try {
            await fs.link(temporary, path.join(this.records, dataset.filename + '.json'));
            break;
          } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            await fs.unlink(temporary);
            dataset.filename = this.uniqueFilename(requested, true);
          }
        }
      } finally {
        await fs.rm(temporary, { force: true }).catch(error => console.error(error.message));
      }
    }
    this.datasets.set(dataset.id, dataset);
    return dataset.filename;
  }

  id() { return `cj_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`; }

  uniqueFilename(requested, forceSuffix = false) {
    if (requested.length > 230) requested = requested.slice(0, 210) + requested.slice(-20);
    if (!forceSuffix && ![...this.datasets.values()].some(dataset => dataset.filename === requested)) return requested;
    const extension = requested.toLowerCase().endsWith('.city.json') ? '.city.json' : path.extname(requested);
    const stem = extension ? requested.slice(0, -extension.length) : requested;
    return `${stem}-${crypto.randomUUID().slice(0, 8)}${extension}`;
  }

  async resolveOpenSource(source) {
    if (typeof source !== 'string' || !source.trim()) throw new Error('A CityJSON filename is required');
    if (path.isAbsolute(source)) return this.pathPolicy.assertReadable(source);
    const relative = path.normalize(source.trim());
    if (relative === '..' || relative.startsWith(`..${path.sep}`)) throw new Error('File must be inside a configured data folder');
    const roots = this.pathPolicy.roots || [];
    const candidates = [];
    const add = candidate => {
      if (!fsSync.existsSync(candidate)) return;
      const checked = this.pathPolicy.assertReadable(candidate);
      if (fsSync.statSync(checked).isFile() && !candidates.includes(checked)) candidates.push(checked);
    };
    for (const root of roots) add(path.join(root, relative));
    if (path.basename(relative) === relative) {
      const pending = roots.filter(root => fsSync.existsSync(root));
      let scanned = 0;
      while (pending.length) {
        const directory = pending.shift();
        for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
          if (++scanned > 50000) throw new Error('Too many project files to search; use a relative path inside the mounted folder');
          if (entry.isDirectory() && !['.git', 'node_modules', '.cityjson-mcp-workspace'].includes(entry.name)) {
            pending.push(path.join(directory, entry.name));
          } else if (entry.isFile() && entry.name === relative) {
            add(path.join(directory, entry.name));
          }
        }
      }
    }
    if (!candidates.length) throw new Error(`CityJSON file not found in configured data folders: ${source}`);
    if (candidates.length > 1) throw new Error(`More than one file is named ${source}; use its relative path inside the mounted folder`);
    return candidates[0];
  }

  async open(source) {
    const sourcePath = await this.resolveOpenSource(source);
    const filename = this.uniqueFilename(path.basename(sourcePath).replace(/[^A-Za-z0-9._-]/g, '_'));
    const filePath = this.pathPolicy.workspacePath(`open-${crypto.randomUUID().slice(0, 8)}-${filename.slice(-230)}`);
    await fs.copyFile(sourcePath, filePath, fs.constants.COPYFILE_EXCL);
    try {
      const json = await readCityJSON(filePath);
      const stat = await fs.stat(filePath);
      const id = this.id();
      const summary = summarizeCityJSON(json);
      const registered = await this.remember({ id, path: filePath, filename, createdAt: new Date().toISOString(), original: true, operation: 'open', sourcePath });
      return { datasetId: id, filename: registered, sizeBytes: stat.size, ...summary };
    } catch (error) {
      await fs.rm(filePath, { force: true });
      throw error;
    }
  }

  async listImports() {
    const entries = await fs.readdir(this.pathPolicy.input, { withFileTypes: true });
    const files = await Promise.all(entries
      .filter(entry => entry.isFile() && /\.json$/i.test(entry.name))
      .map(async entry => {
        const stat = await fs.stat(path.join(this.pathPolicy.input, entry.name));
        return { filename: entry.name, sizeBytes: stat.size, modifiedAt: stat.mtime.toISOString() };
      }));
    files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || a.filename.localeCompare(b.filename));
    return { input: this.pathPolicy.input, count: files.length, files };
  }

  async importFile(requestedFilename, displayFilename) {
    let filename = requestedFilename;
    if (!filename) {
      const available = await this.listImports();
      if (available.files.length === 0) throw new Error('No JSON files are available in the configured input inbox');
      if (available.files.length > 1) {
        throw new Error(`More than one input file is available; choose filename explicitly: ${available.files.map(file => file.filename).join(', ')}`);
      }
      filename = available.files[0].filename;
    }

    const source = this.pathPolicy.inputPath(filename);
    const safeName = this.uniqueFilename(path.basename(displayFilename || filename).replace(/[^A-Za-z0-9._-]/g, '_'));
    const filePath = this.pathPolicy.workspacePath(`import-${crypto.randomUUID().slice(0, 8)}-${safeName.slice(-230)}`);
    await fs.copyFile(source, filePath, fs.constants.COPYFILE_EXCL);
    try {
      const json = await readCityJSON(filePath);
      const stat = await fs.stat(filePath);
      const id = this.id();
      const summary = summarizeCityJSON(json);
      const registered = await this.remember({
        id,
        path: filePath,
        filename: safeName,
        createdAt: new Date().toISOString(),
        original: true,
        operation: 'import',
        sourceFilename: filename
      });
      return { datasetId: id, filename: registered, sourceFilename: filename, sizeBytes: stat.size, operation: 'import', ...summary };
    } catch (error) {
      await fs.rm(filePath, { force: true });
      throw error;
    }
  }

  async importContent(content, filename = 'upload.city.json') {
    const maxBytes = Number(process.env.CITYJSON_MCP_MAX_UPLOAD_BYTES || 25 * 1024 * 1024);
    const sizeBytes = Buffer.byteLength(content, 'utf8');
    if (sizeBytes > maxBytes) throw new Error(`Uploaded CityJSON exceeds the ${maxBytes}-byte limit`);
    const json = parseCityJSON(content);
    const suffix = this.uniqueFilename(path.basename(filename).replace(/[^A-Za-z0-9._-]/g, '_') || 'upload.city.json');
    const filePath = this.pathPolicy.workspacePath(`upload-${crypto.randomUUID().slice(0, 8)}-${suffix.slice(-230)}`);
    await fs.writeFile(filePath, content, { encoding: 'utf8', flag: 'wx' });
    const id = this.id();
    try {
      const summary = summarizeCityJSON(json);
      const registered = await this.remember({ id, path: filePath, filename: suffix, createdAt: new Date().toISOString(), original: true, operation: 'upload' });
      return { datasetId: id, filename: registered, path: filePath, sizeBytes, operation: 'upload', ...summary };
    } catch (error) {
      await fs.rm(filePath, { force: true });
      throw error;
    }
  }

  async downloadContent(id, requestedFilename) {
    const reference = await this.downloadReference(id, requestedFilename);
    const maxBytes = Number(process.env.CITYJSON_MCP_MAX_DOWNLOAD_BYTES || 25 * 1024 * 1024);
    if (reference.sizeBytes > maxBytes) throw new Error(`Downloaded CityJSON exceeds the ${maxBytes}-byte inline MCP limit`);
    const content = await fs.readFile(reference.path, 'utf8');
    parseCityJSON(content);
    return { ...reference, content };
  }

  async downloadReference(id, requestedFilename) {
    const ds = this.get(id);
    const stat = await fs.stat(ds.path);
    const fallback = ds.filename || `${id}.city.json`;
    const filename = path.basename(requestedFilename || fallback).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.{1,2}$/, '') || `${id}.city.json`;
    return { datasetId: id, filename, mimeType: 'application/json', sizeBytes: stat.size, path: ds.path };
  }

  get(id) {
    const lookup = () => this.datasets.get(id) || [...this.datasets.values()].find(dataset => dataset.filename === id);
    let ds = lookup();
    if (!ds) {
      this.loadRegistry();
      ds = lookup();
    }
    if (!ds) throw new Error('The selected CityJSON file is unavailable. Open or upload it first.');
    return ds;
  }

  history(id, { offset = 0, limit = 100 } = {}) {
    const queue = [this.get(id)];
    const seen = new Set();
    const versions = [];
    let missingParents = 0;
    for (const dataset of queue) {
      if (seen.has(dataset.id)) continue;
      seen.add(dataset.id);
      const parents = [];
      for (const parent of dataset.parents || []) {
        try {
          const record = this.get(parent);
          parents.push(record.filename);
          if (!seen.has(record.id)) queue.push(record);
        } catch { missingParents++; }
      }
      if (seen.size > offset && versions.length < limit) {
        const { filename, operation, createdAt, original } = dataset;
        versions.push({ filename, operation, createdAt, original, parents });
      }
    }
    return { totalVersions: seen.size, missingParents, versions, offset, limit };
  }

  async inspect(id) {
    const ds = this.get(id);
    const json = await readCityJSON(ds.path);
    const stat = await fs.stat(ds.path);
    return { datasetId: id, filename: ds.filename || path.basename(ds.path), path: ds.path, sizeBytes: stat.size, ...summarizeCityJSON(json) };
  }

  async load(id) { return readCityJSON(this.get(id).path); }

  async registerDerived(filePath, operation, parents = [], validate) {
    const resolved = this.pathPolicy.assertReadable(filePath);
    const json = await readCityJSON(resolved);
    validate?.(json);
    const summary = summarizeCityJSON(json);
    const stat = await fs.stat(resolved);
    const id = this.id();
    const parentDatasets = parents.map(parent => this.get(parent));
    const parentName = parentDatasets[0]?.filename || 'cityjson';
    const stem = (parentName || 'cityjson').replace(/(?:\.city)?\.json$/i, '').replace(/[^A-Za-z0-9._-]/g, '_');
    const action = operation.replace(/^[^:]*:/, '').replace(/[^A-Za-z0-9_-]/g, '_');
    const filename = this.uniqueFilename(`${stem}-${action}-${crypto.randomUUID().slice(0, 8)}.city.json`);
    const parentIds = parentDatasets.map(parent => parent.id);
    const registered = await this.remember({ id, path: resolved, filename, createdAt: new Date().toISOString(), original: false, operation, parents: parentIds });
    return { datasetId: id, filename: registered, path: resolved, operation, parentDatasetIds: parentIds, sizeBytes: stat.size, ...summary };
  }

  async save(id, destination, overwrite = false) {
    const ds = this.get(id);
    const output = this.pathPolicy.assertWritable(destination);
    try {
      await fs.copyFile(ds.path, output, overwrite ? 0 : fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error(`Destination already exists: ${output}`);
      throw error;
    }
    return { datasetId: ds.id, filename: ds.filename, savedTo: output };
  }

  makeDerivedPath(_id, suffix = 'city.json') {
    const token = crypto.randomUUID();
    return path.join(this.pathPolicy.workspace, `derived-${token}.${suffix}`);
  }
}
