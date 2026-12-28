import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function childEnvironment() {
  const modelSecrets = new Set(['MODEL_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY']);
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key, value]) => typeof value === 'string' && !modelSecrets.has(key))),
    CITYJSON_MCP_WEB_HOST: '1'
  };
}

export function modelSafeResult(result, maxChars) {
  let value;
  if (result.structuredContent !== undefined) {
    const structured = result.structuredContent && typeof result.structuredContent === 'object'
      ? Object.fromEntries(Object.entries(result.structuredContent).filter(([key]) => !key.startsWith('_')))
      : result.structuredContent;
    value = JSON.stringify(compactStructuredContent(structured));
    if (value.length > maxChars && (structured.geometry?.reportSummary || structured.reportSummary)) {
      const geometry = structured.geometry || structured;
      const { invalidFeatureCount, allErrorCodes } = geometry.reportSummary;
      value = JSON.stringify({
        valid: structured.valid, complete: structured.complete, schemaValid: structured.schema?.valid,
        geometryValid: geometry.valid, invalidFeatureCount,
        selection: 'Use cityjson_subset with invalid_geometry=true for all invalid objects.',
        truncated: true, allErrorCodes
      });
    }
  } else {
    value = (result.content || []).map(item => {
      if (item.type === 'text') return item.text;
      if (item.type === 'resource_link') return JSON.stringify({ type: item.type, name: item.name, uri: item.uri });
      if (item.type === 'resource') return JSON.stringify({
        type: item.type,
        uri: item.resource?.uri,
        mimeType: item.resource?.mimeType,
        omitted: 'Embedded resource content is not sent to the model.'
      });
      return JSON.stringify({ type: item.type, omitted: true });
    }).join('\n');
  }
  if (value.length > maxChars) return `${value.slice(0, maxChars)}\n[tool result truncated by chat host]`;
  return value;
}

function compactStructuredContent(value) {
  if (Array.isArray(value)) return value.map(compactStructuredContent);
  if (!value || typeof value !== 'object') return value;
  if (value.validator === 'val3dity' && value.report && value.reportSummary) {
    const { report, ...rest } = value;
    return {
      ...Object.fromEntries(Object.entries(rest).map(([key, item]) => [key, compactStructuredContent(item)])),
      report: {
        omittedFromModelContext: true,
        reason: 'The repetitive face-level report is stored at reportPath; reportSummary contains every invalid object ID and error-code count.'
      }
    };
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, compactStructuredContent(item)]));
}

function downloadableResources(result) {
  if (Array.isArray(result._meta?.downloads)) return result._meta.downloads;
  return (result.content || []).flatMap(item => {
    if (item.type !== 'resource' || typeof item.resource?.text !== 'string') return [];
    return [{
      filename: item.resource.uri ? decodeURIComponent(item.resource.uri.split('/').at(-1)) : 'cityjson-download.json',
      mimeType: item.resource.mimeType || 'application/octet-stream',
      content: item.resource.text
    }];
  });
}

export class McpGateway {
  constructor({ maxToolResultChars = 100000 } = {}) {
    this.maxToolResultChars = maxToolResultChars;
    this.client = null;
    this.transport = null;
    this.tools = [];
  }

  async connect() {
    if (this.client) return;
    this.transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(projectRoot, 'src/index.mjs')],
      cwd: projectRoot,
      env: childEnvironment(),
      stderr: 'inherit',
      maxBufferSize: 25 * 1024 * 1024
    });
    this.client = new Client({ name: 'cityjson-chat', version: '0.1.0' });
    await this.client.connect(this.transport);
    // Datum has its own upload UI. MCP App tools belong to external clients.
    this.tools = (await this.client.listTools()).tools.filter(tool => !tool._meta?.ui);
  }

  async call(name, args = {}, { signal, onProgress } = {}) {
    if (!this.client) throw new Error('MCP gateway is not connected');
    const timeout = Number(process.env.CITYJSON_MCP_COMMAND_TIMEOUT_MS || 120000) + 30_000;
    const raw = await this.client.callTool({ name, arguments: args }, {
      signal,
      onprogress: progress => onProgress?.({
        progress: progress.progress,
        total: progress.total,
        message: progress.message
      }),
      resetTimeoutOnProgress: true,
      timeout,
      maxTotalTimeout: timeout
    });
    const data = raw.structuredContent;
    // A suggested download name and an inspected filename are never state changes.
    const produced = data?.derived ?? data;
    const creates = ['cityjson_import', 'cityjson_import_text', 'cityjson_open'].includes(name)
      || typeof produced?.operation === 'string';
    return {
      isError: raw.isError === true,
      modelContent: modelSafeResult(raw, this.maxToolResultChars),
      structuredContent: creates && produced?.filename ? { ...data, datasetId: produced.filename } : data,
      downloads: downloadableResources(raw)
    };
  }

  modelTools(provider) {
    if (provider === 'anthropic') {
      return this.tools.map(tool => ({
        name: tool.name,
        description: tool.description || tool.title || tool.name,
        input_schema: tool.inputSchema || { type: 'object', properties: {} }
      }));
    }
    return this.tools.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description || tool.title || tool.name,
        parameters: tool.inputSchema || { type: 'object', properties: {} }
      }
    }));
  }

  async close() {
    if (this.client) await this.client.close();
    this.client = null;
    this.transport = null;
    this.tools = [];
  }
}
