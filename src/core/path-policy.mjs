import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

function splitRoots(value) {
  if (!value) return [process.cwd()];
  const delimiter = process.platform === 'win32' ? ';' : ':';
  return value.split(delimiter).map(s => s.trim()).filter(Boolean);
}

export class PathPolicy {
  constructor() {
    this.roots = splitRoots(process.env.CITYJSON_MCP_ALLOWED_ROOTS).map(p => path.resolve(p));
    this.input = path.resolve(process.env.CITYJSON_MCP_INPUT || path.join(process.cwd(), 'input'));
    const defaultWorkspace = path.join(process.cwd(), '.cityjson-mcp-workspace');
    this.workspace = path.resolve(process.env.CITYJSON_MCP_WORKSPACE || defaultWorkspace);
    fs.mkdirSync(this.input, { recursive: true });
    fs.mkdirSync(this.workspace, { recursive: true });
  }

  describe() {
    return { allowedRoots: this.roots, input: this.input, workspace: this.workspace, platform: os.platform() };
  }

  assertReadable(inputPath) {
    const resolved = path.resolve(inputPath);
    if (!fs.existsSync(resolved)) throw new Error(`Path does not exist: ${resolved}`);
    const realPath = fs.realpathSync(resolved);
    const inside = root => {
      const realRoot = fs.realpathSync(root);
      return realPath === realRoot || realPath.startsWith(realRoot + path.sep);
    };
    const inAllowedRoot = this.roots.some(root => fs.existsSync(root) && inside(root));
    const inInput = inside(this.input);
    const inWorkspace = inside(this.workspace);
    if (!inAllowedRoot && !inInput && !inWorkspace) {
      throw new Error(`Path is outside allowed roots: ${resolved}`);
    }
    return realPath;
  }

  assertWritable(outputPath) {
    const resolved = path.resolve(outputPath);
    const roots = [this.workspace, ...this.roots].filter(root => fs.existsSync(root));
    const root = roots.find(root => resolved.startsWith(root + path.sep));
    if (!root) throw new Error(`Output path is outside allowed roots: ${resolved}`);
    const parts = path.relative(root, resolved).split(path.sep);
    let directory = fs.realpathSync(root);
    for (const part of parts.slice(0, -1)) {
      directory = path.join(directory, part);
      try { fs.mkdirSync(directory); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      if (!fs.lstatSync(directory).isDirectory()) throw new Error('Output directory must not be a symlink or file');
    }
    const output = path.join(directory, parts.at(-1));
    const relative = path.relative(fs.realpathSync(this.workspace), output);
    const [first] = relative.split(path.sep);
    if (/^\.datasets(?:\.json)?$/i.test(first) ||
        /^(?:open|upload|import)-[a-f0-9]{8}-/i.test(first) ||
        /^derived-[a-f0-9-]{36}\./i.test(first) ||
        /^(?:collect|cjdb-export)-\d+-[a-f0-9]+\./i.test(first) ||
        /^(?:citygml-to-cityjson|cityjson-to-citygml)-[a-f0-9]{8}$/i.test(first) ||
        /^export-[a-z0-9]{6}$/i.test(first)) {
      throw new Error('Cannot write to managed workspace files');
    }
    if (fs.lstatSync(output, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Output file must not be a symlink');
    return output;
  }

  workspacePath(name) {
    const safe = name.replace(/[^A-Za-z0-9._-]/g, '_');
    return path.join(this.workspace, safe);
  }

  inputPath(filename) {
    if (typeof filename !== 'string' || !filename.trim()) throw new Error('An input filename is required');
    const safe = path.basename(filename.trim());
    if (safe !== filename.trim() || safe === '.' || safe === '..') {
      throw new Error('Input must be a filename from the configured inbox, not a path');
    }
    const candidate = this.assertReadable(path.join(this.input, safe));
    const realInput = fs.realpathSync(this.input);
    const realCandidate = fs.realpathSync(candidate);
    if (realCandidate !== realInput && !realCandidate.startsWith(realInput + path.sep)) {
      throw new Error('Input file resolves outside the configured inbox');
    }
    return realCandidate;
  }
}
