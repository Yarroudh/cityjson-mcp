const get = id => document.getElementById(id);
const count = number => number.toLocaleString();
const format = value => typeof value === 'number' ? value.toLocaleString(undefined, { maximumSignificantDigits: 10 }) : value ?? '—';

function node(tag, value, className) {
  const item = document.createElement(tag);
  if (value !== undefined) item.textContent = value;
  if (className) item.className = className;
  return item;
}

function button(label, handler) {
  const item = node('button', label, 'stub-button');
  item.type = 'button';
  item.onclick = handler;
  return item;
}

function table(headings, rows, cards = false) {
  const wrap = node('div', undefined, 'result-table');
  if (cards) wrap.classList.add('result-cards');
  const table = node('table');
  for (const [index, values] of [headings, ...rows].entries()) {
    const row = table.insertRow();
    for (const [i, value] of values.entries()) {
      const cell = node(index ? 'td' : 'th');
      if (cards && index) cell.dataset.label = headings[i];
      cell.append(value instanceof Node ? value : String(value ?? '—'));
      row.append(cell);
    }
  }
  wrap.append(table);
  return wrap;
}

function options(id, label, values) {
  get(id).replaceChildren(new Option(label, ''), ...values.map(value => new Option(value, value)));
}

function readFilters() {
  const filter = {};
  const fragment = get('filter-id').value.trim();
  if (fragment) filter.id_contains = fragment;
  if (get('filter-type').value) filter.types = [get('filter-type').value];
  if (get('filter-lod').value) filter.lods = [get('filter-lod').value];
  const field = get('filter-attribute').value;
  const raw = get('filter-value').value.trim();
  if (field || raw) {
    if (!field || !raw) throw new Error('Choose an attribute and enter a value.');
    const op = get('filter-op').value;
    let value = raw;
    if (op !== 'contains') {
      try { value = JSON.parse(raw); } catch { /* Plain text stays a string. */ }
      if (value !== null && typeof value === 'object') throw new Error('Use a single value or quote the text.');
    }
    if (!['eq', 'neq', 'contains'].includes(op) && !Number.isFinite(value)) throw new Error('Enter a number for this comparison.');
    filter.attributes = { [field]: { [op]: value } };
  }
  const box = get('filter-box').value.trim();
  if (box) {
    const parts = box.split(',').map(part => part.trim());
    const coords = parts.map(Number);
    if (parts.length !== 4 || parts.includes('') || !coords.every(Number.isFinite) || coords[0] > coords[2] || coords[1] > coords[3]) {
      throw new Error('Enter four numbers in order — min X, min Y, max X, max Y.');
    }
    filter.bbox = coords;
  }
  if (get('filter-children').checked) {
    if (!box && !Object.keys(filter).length) throw new Error('Choose a filter before including child geometry.');
    filter.include_children = true;
  }
  return Object.keys(filter).length ? filter : undefined;
}

export function setupExplorer({ requestJson, active, files, onSubset, onView, config }) {
  const dialog = get('explore');
  const results = get('explore-results');
  const status = get('explore-status');
  const filters = get('filters');
  const subset = get('save-subset');
  const tabs = dialog.querySelectorAll('[data-action]');
  let conversation, datasetId, mode, controller, currentFilter, baseline;
  const missing = backend => config()?.backends?.[backend]?.available === false;
  function showError(error) {
    status.classList.add('error');
    status.textContent = error.message;
  }

  function cancel() {
    controller?.abort();
    controller = null;
    results.removeAttribute('aria-busy');
  }

  function clear() {
    cancel();
    subset.hidden = true;
    results.replaceChildren();
    get('explore-pager').hidden = true;
    status.classList.remove('error');
    status.textContent = '';
  }

  async function run(action, args, handler) {
    cancel();
    const next = new AbortController();
    controller = next;
    status.classList.remove('error');
    status.textContent = ({ validate: 'Checking schema and geometry…', export: 'Preparing files…',
      subset: 'Creating a separate subset…', invalid: 'Selecting invalid objects…' })[action] || 'Loading…';
    results.setAttribute('aria-busy', 'true');
    try {
      const data = await requestJson('/api/datasets/action', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        signal: next.signal, body: JSON.stringify({ action, datasetId, ...args })
      });
      if (controller !== next || !dialog.open) return;
      status.textContent = '';
      handler(data);
    } catch (error) {
      if (controller === next) showError(error);
    } finally {
      if (controller === next) cancel();
    }
  }

  function pager(data, total) {
    const { offset, limit } = data;
    get('explore-pager').hidden = total <= limit;
    get('page-range').textContent = count(offset + 1) + '–' + count(Math.min(offset + limit, total)) + ' of ' + count(total);
    get('prev-page').disabled = offset === 0;
    get('next-page').disabled = offset + limit >= total;
    get('prev-page').onclick = () => load(offset - limit);
    get('next-page').onclick = () => load(offset + limit);
  }

  function view(id) {
    dialog.close();
    onView(conversation, id);
  }

  function objects(data) {
    pager(data, data.totalMatched);
    if (!data.objects.length) return;
    results.append(table(['Object ID', 'Type', 'LoD', ''], data.objects.map(obj => {
      const details = node('details');
      details.append(node('summary', obj.id), node('pre', JSON.stringify(obj.attributes, null, 2)));
      return [details, obj.type, obj.lods.join(', ') || '—', button('View', () => view(obj.id))];
    })));
  }

  function statistics(data) {
    const counts = obj => Object.entries(obj).map(([name, n]) => name + ' × ' + count(n)).join(' · ') || '—';
    results.append(table(['Measure', 'All matching objects'], [
      ['Object types', counts(data.types)], ['Levels of detail', counts(data.lods)],
      ['Geometries', counts(data.geometryTypes)], ['Without bounds', count(data.withoutGeometry)],
      ['Minimum XYZ', data.bounds?.slice(0, 3).map(format).join(' · ')],
      ['Maximum XYZ', data.bounds?.slice(3).map(format).join(' · ')]
    ]));
    if (data.attributeCount) results.append(table(['Attribute', 'Missing', 'Null', 'Numeric', 'Min', 'Mean', 'Max'],
      data.attributes.map(a => [a.name, a.missing, a.nulls, a.numeric, a.min, a.mean, a.max].map(format)), true));
    pager(data, data.attributeCount);
  }

  function openSubset(action) {
    if (controller) return;
    run(action, action === 'subset' ? { filter: currentFilter } : {}, summary => {
      dialog.close();
      onSubset(conversation, summary);
    });
  }

  function validation(data) {
    const verdict = value => value === true ? 'Valid' : value === false ? 'Invalid' : 'Inconclusive';
    const report = data.geometry.reportSummary;
    status.textContent = data.complete ? 'Validation complete' : 'Validation incomplete';
    results.append(table(['Check', 'Result', 'Details'], [
      ['Schema', verdict(data.schema.valid), data.schema.error || 'cjval'],
      ['Geometry', verdict(data.geometry.valid), data.geometry.error || count(report?.invalidFeatureCount || 0) + ' invalid features']
    ]));
    if (data.schema.report && !data.schema.valid) {
      const details = node('details');
      details.append(node('summary', 'Schema report'), node('pre', JSON.stringify(data.schema.report, null, 2)));
      results.append(details);
    }
    if (report?.datasetErrors?.length) results.append(node('pre', JSON.stringify(report.datasetErrors, null, 2)));
    if (!report?.invalidFeatures?.length) return;
    if (report.truncated) results.append(node('p', 'Showing the first 100 invalid features. The subset includes every reported ID and related family members.'));
    if (!missing('cjio') && data.geometry.valid === false) {
      results.append(button('Open invalid objects as a subset', () => openSubset('invalid')));
    }
    results.append(table(['Object', 'Errors', ''], report.invalidFeatures.map(feature => [
      feature.id, feature.errorsByCode.map(e => e.code + ' · ' + e.description + ' × ' + e.count).join(', ') || feature.errorCount,
      feature.id ? button('View', () => view(feature.id)) : ''
    ])));
  }

  function history(data) {
    status.textContent = count(data.totalVersions) + (data.totalVersions === 1 ? ' version' : ' versions');
    if (data.missingParents) status.textContent += ' · Some earlier files are unavailable';
    const choices = new Set([...data.versions.map(v => v.filename), ...files()]);
    choices.delete(conversation.summary.filename);
    choices.delete(datasetId);
    if (choices.size) {
      const label = node('label', 'Compare current file against', 'field');
      const select = node('select');
      for (const name of choices) select.add(new Option(name, name));
      label.append(select);
      const compare = button('Compare', () => { baseline = select.value; load(); });
      results.append(label, compare);
    }
    results.append(table(['Version', 'Operation', 'Created', ''], data.versions.map(version => [
      version.filename, version.operation, new Date(version.createdAt).toLocaleString(),
      button('Download', async () => {
        try {
          const value = await requestJson('/api/datasets/download', { method: 'POST',
            headers: { 'content-type': 'application/json' }, body: JSON.stringify({ datasetId: version.filename, datasetIsDerived: true }) });
          const link = node('a');
          link.href = value.downloads[0].url;
          link.download = value.downloads[0].filename;
          link.click();
        } catch (error) { if (dialog.open) showError(error); }
      })
    ])));
    pager(data, data.totalVersions);
  }

  function comparison(data) {
    status.textContent = 'Changes since ' + baseline;
    results.append(button('Back to versions', () => { baseline = null; load(); }));
    const keys = ['added', 'removed', 'changed', 'unchanged'];
    results.append(table(['Added', 'Removed', 'Changed', 'Unchanged'], [keys.map(key => count(data.counts[key]))]));
    if (data.beforeCRS !== data.afterCRS) results.append(node('p', 'Coordinate systems differ. Coordinates were compared in each file’s own units.'));
    if (data.datasetChanges.length) results.append(node('p', 'Dataset changes · ' + data.datasetChanges.join(', ')));
    if (data.changes.length) results.append(table(['Object', 'Change', 'Fields', ''], data.changes.map(change => [
      change.id, change.status, change.fields?.join(', '), change.status === 'removed' ? '' : button('View', () => view(change.id))
    ])));
    pager(data, data.totalChanges);
  }

  function exportsPanel() {
    const label = node('label', 'Output format', 'field');
    const select = node('select');
    for (const [value, name] of Object.entries({ jsonl: 'CityJSONSeq (.jsonl)', obj: 'OBJ', glb: 'GLB', stl: 'STL', b3dm: 'B3DM', gml: 'CityGML' })) {
      const option = new Option(name, value);
      option.disabled = missing(value === 'gml' ? 'citygmlTools' : 'cjio');
      select.add(option);
    }
    select.selectedIndex = [...select.options].findIndex(o => !o.disabled);
    label.append(select);
    const links = node('div', undefined, 'explore-actions');
    const prepare = button('Prepare download', () => {
      if (controller) return;
      links.replaceChildren();
      run('export', { format: select.value }, data => {
        status.textContent = 'Files ready · Links expire in 30 minutes';
        for (const file of data.downloads) {
          const link = node('a', '↓ ' + file.filename, 'download-button');
          link.href = file.url;
          link.download = file.filename;
          links.append(link);
        }
      });
    });
    select.onchange = () => { cancel(); links.replaceChildren(); status.textContent = ''; };
    prepare.disabled = select.selectedIndex < 0;
    prepare.classList.add('primary');
    results.append(label, prepare, links);
    if (prepare.disabled) status.textContent = 'Install cjio or CityGML Tools to enable exports.';
  }

  function load(offset = 0) {
    clear();
    dialog.querySelector('.modal-card').scrollTop = 0;
    filters.hidden = !['query', 'statistics'].includes(mode);
    for (const tab of tabs) tab.setAttribute('aria-pressed', String(mode === tab.dataset.action));
    if (mode === 'export') return exportsPanel();
    if (mode === 'validate') return run(mode, {}, validation);
    if (mode === 'history') return baseline ? run('compare', { baseline, offset }, comparison) : run(mode, { offset }, history);
    try { currentFilter = readFilters(); } catch (error) { showError(error); return; }
    run(mode, { filter: currentFilter, offset }, data => {
      status.textContent = count(data.totalMatched) + (data.totalMatched === 1 ? ' matching object' : ' matching objects');
      subset.hidden = !currentFilter || !data.totalMatched || missing('cjio');
      if (!subset.hidden) status.textContent += ' · Subsets keep related family members';
      if (currentFilter && missing('cjio')) status.textContent += ' · Install cjio to create subsets';
      if (mode === 'query') objects(data); else statistics(data);
    });
  }

  filters.onsubmit = event => { event.preventDefault(); load(); };
  filters.oninput = () => { clear(); status.textContent = 'Apply filters to update results.'; };
  filters.onreset = () => { if (dialog.open) queueMicrotask(() => load()); };
  subset.onclick = () => openSubset('subset');
  for (const tab of tabs) tab.onclick = () => { mode = tab.dataset.action; baseline = null; load(); };
  dialog.onclose = cancel;
  get('explore-close').onclick = () => dialog.close();
  get('explore-open').onclick = () => {
    conversation = active();
    datasetId = conversation.summary.datasetId;
    baseline = null;
    mode = 'query';
    get('explore-name').textContent = conversation.summary.filename || conversation.name;
    options('filter-type', 'All types', Object.keys(conversation.summary.typeCounts || {}).sort());
    options('filter-lod', 'All levels', conversation.summary.lods || []);
    options('filter-attribute', 'Any attribute', conversation.summary.attributeNames || []);
    filters.reset();
    get('more-filters').open = false;
    dialog.showModal();
    load();
  };
}
