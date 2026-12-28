import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import { ResourceTemplate } from '@modelcontextprotocol/server';
import { jsonResult } from '../util/mcp-result.mjs';

const types = {
  '.json': 'application/json', '.jsonl': 'application/x-ndjson',
  '.glb': 'model/gltf-binary', '.obj': 'model/obj', '.mtl': 'model/mtl',
  '.stl': 'model/stl', '.gml': 'application/gml+xml', '.xml': 'application/xml'
};

export function registerDownloads(server) {
  const links = new Map();
  const limit = Number(process.env.CITYJSON_MCP_MAX_DOWNLOAD_BYTES || 25 * 1024 * 1024);
  const webHost = process.env.CITYJSON_MCP_WEB_HOST === '1';

  async function read(uri) {
    const file = links.get(uri);
    if (!file) throw new Error('Download unavailable in this session');
    if (file.sizeBytes > limit) throw new Error('File exceeds the inline MCP limit');
    const data = await fs.readFile(file.path);
    if (data.length !== file.sizeBytes) throw new Error('The download changed after it was prepared');
    const body = file.mimeType === 'application/json' ? { text: data.toString('utf8') } : { blob: data.toString('base64') };
    return { uri, mimeType: file.mimeType, ...body };
  }

  server.registerResource('cityjson-download', new ResourceTemplate('cityjson://download/{token}/{name}', { list: undefined }),
    { description: 'Prepared output from this MCP session' },
    async uri => ({ contents: [await read(uri.href)] }));

  async function attach(result, files, inline = false) {
    if (webHost) {
      result._meta = { downloads: files };
      return result;
    }
    for (const file of files) {
      if (file.sizeBytes > limit) {
        if (inline) throw new Error('Downloaded CityJSON exceeds the ' + limit + '-byte inline MCP limit');
        continue; // Large exports remain available at the requested server destination.
      }
      const uri = 'cityjson://download/' + crypto.randomUUID() + '/' + encodeURIComponent(file.filename);
      links.set(uri, file);
      result.content.push({ type: 'resource_link', uri, name: file.filename, mimeType: file.mimeType, size: file.sizeBytes });
      if (inline) result.content.push({ type: 'resource', resource: await read(uri) });
    }
    return result;
  }

  return {
    dataset(reference) {
      return attach(jsonResult(reference), [reference], true);
    },
    async exported({ outputs, ...value }) {
      const files = await Promise.all(outputs.map(async output => ({
        path: output, filename: path.basename(output), sizeBytes: (await fs.stat(output)).size,
        mimeType: types[path.extname(output).toLowerCase()] || 'application/octet-stream'
      })));
      const downloads = files.map(({ filename, mimeType, sizeBytes }) => ({
        filename, mimeType, sizeBytes, available: webHost || sizeBytes <= limit
      }));
      return attach(jsonResult({ ...value, downloads }), files);
    }
  };
}
