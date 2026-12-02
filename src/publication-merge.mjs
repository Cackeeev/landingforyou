import { publishedContent, canonical } from './publication.mjs';
import { normalizeContent } from './content.mjs';

const same = (a, b) => canonical(a) === canonical(b);
const object = value => value && typeof value === 'object' && !Array.isArray(value);

// Merge only the public snapshot. A missing baseline is deliberately conservative:
// differing values require a choice, and remotely added records are kept.
export function mergePublication(baseline, local, remote, choices = {}) {
  const base = baseline ? publishedContent(baseline) : { settings: {}, projects: [], services: [], sections: [], navigation: [] };
  local = publishedContent(local); remote = publishedContent(remote);
  const conflicts = [];
  function conflict(path, before, ours, theirs, kind = 'field') {
    if (choices[path] === 'local') return structuredClone(ours);
    if (choices[path] === 'remote') return structuredClone(theirs);
    conflicts.push({ path, base: before, local: ours, remote: theirs, kind });
    return structuredClone(ours);
  }
  function merge(before, ours, theirs, path) {
    if (same(ours, theirs) || same(before, theirs)) return structuredClone(ours);
    if (same(before, ours)) return structuredClone(theirs);
    if (object(ours) && object(theirs) && (before === undefined || object(before))) {
      const result = {};
      for (const key of new Set([...Object.keys(before || {}), ...Object.keys(ours), ...Object.keys(theirs)])) {
        const value = merge(before?.[key], ours[key], theirs[key], path + '/' + key);
        if (value !== undefined) Object.defineProperty(result, key, { value, enumerable: true, writable: true, configurable: true });
      }
      return result;
    }
    return conflict(path, before, ours, theirs, ours === undefined || theirs === undefined ? 'record' : 'field');
  }
  function rows(name) {
    const old = new Map(base[name].map(row => [row.id, row]));
    const ours = new Map(local[name].map(row => [row.id, row]));
    const theirs = new Map(remote[name].map(row => [row.id, row]));
    const result = new Map();
    for (const id of new Set([...old.keys(), ...ours.keys(), ...theirs.keys()])) {
      const value = merge(old.get(id), ours.get(id), theirs.get(id), '/' + name + '/' + id);
      if (value !== undefined) result.set(id, value);
    }
    const ids = map => [...map.keys()].filter(id => result.has(id));
    const common = ids(old).filter(id => ours.has(id) && theirs.has(id));
    const order = map => ids(map).filter(id => common.includes(id));
    const oursMoved = !same(common, order(ours));
    const theirsMoved = !same(common, order(theirs));
    const unknownOrder = !baseline && !same(ids(ours).filter(id => theirs.has(id)), ids(theirs).filter(id => ours.has(id)));
    let primary = oursMoved && !theirsMoved ? ids(ours) : ids(theirs);
    if ((oursMoved && theirsMoved && !same(order(ours), order(theirs))) || unknownOrder) {
      primary = conflict('/' + name + '/$order', ids(old), ids(ours), ids(theirs), 'order');
    }
    primary = [...primary];
    for (const source of [ids(theirs), ids(ours)]) {
      source.forEach((id, index) => {
        if (primary.includes(id)) return;
        const next = source.slice(index + 1).find(item => primary.includes(item));
        const previous = source.slice(0, index).reverse().find(item => primary.includes(item));
        primary.splice(next ? primary.indexOf(next) : previous ? primary.indexOf(previous) + 1 : primary.length, 0, id);
      });
    }
    return primary.filter(id => result.has(id)).map(id => result.get(id));
  }
  return {
    content: { settings: merge(base.settings, local.settings, remote.settings, '/settings'), ...Object.fromEntries(['projects', 'services', 'sections', 'navigation'].map(name => [name, rows(name)])) },
    conflicts
  };
}

// Reflect the accepted public snapshot in the editor, retaining private records
// and local media references while Pages is still building.
export function applyPublication(full, sent, accepted, media = []) {
  const local = normalizeContent(structuredClone(full));
  const publicContent = structuredClone(accepted);
  const paths = new Map(media.map(item => ['/assets/image-' + item.id + '.' + ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[item.mime]), '/media/' + item.id]));
  const image = path => paths.get(path) || path;
  publicContent.settings.logo = image(publicContent.settings.logo);
  publicContent.projects.forEach(row => { row.image = image(row.image); row.backgroundImage = image(row.backgroundImage); row.gallery.forEach(item => { item.image = image(item.image); }); });
  publicContent.sections.forEach(row => { row.image = image(row.image); row.images.forEach(item => { item.image = image(item.image); }); });
  local.settings = publicContent.settings;
  for (const name of ['projects', 'services', 'sections', 'navigation']) {
    const acceptedIds = new Set(publicContent[name].map(row => row.id));
    const sentIds = new Set(sent[name].map(row => row.id));
    const privateRows = [];
    for (const row of local[name]) {
      if (!acceptedIds.has(row.id)) privateRows.push(sentIds.has(row.id) ? { ...row, status: 'hidden' } : row);
      else if (!sentIds.has(row.id) && !same({ ...row, status: 'published' }, publicContent[name].find(item => item.id === row.id))) {
        // A remotely restored record can share an ID with a private local draft.
        // Keep the private version as a separate draft instead of overwriting it.
        const copy = { ...row, id: row.id + '-local-' + crypto.randomUUID(), status: 'draft' };
        if (name === 'sections' && ['projects', 'services', 'about', 'contact'].includes(copy.type)) copy.type = 'text';
        if (copy.title) copy.title += ' (локальный черновик)';
        else if (copy.label) copy.label += ' (локальный черновик)';
        privateRows.push(copy);
      }
    }
    local[name] = [...publicContent[name], ...privateRows];
  }
  return local;
}
