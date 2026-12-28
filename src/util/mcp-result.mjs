// Strip internal fields only on the server-owned result envelopes.
// Attributes, schemas and reports may legitimately use the same names.
function publicFields(value) {
  const { datasetId, parentDatasetIds, path, sourcePath, sourceFilename, ...fields } = value;
  return fields;
}

export function jsonResult(value, extra = {}) {
  const publicValue = publicFields(value);
  for (const key of ['derived', 'geometry', 'schema']) {
    const nested = publicValue[key];
    if (nested && (key === 'derived' || nested.validator)) publicValue[key] = publicFields(nested);
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(publicValue, null, 2) }],
    structuredContent: publicValue,
    ...extra
  };
}

export function errorResult(error) {
  const detail = error?.result ? {
    exitCode: error.result.code,
    stdout: error.result.stdout,
    stderr: error.result.stderr,
    durationMs: error.result.durationMs
  } : undefined;
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ error: error.message, detail }, null, 2) }]
  };
}
