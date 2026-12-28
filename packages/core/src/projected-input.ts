import { filterDocumentTargets, type Property } from '@prism/contracts';
import { PageError } from './page-input.js';
import type { Visibility } from './visibility.js';

// Use the same route grammar as reads. Literal "#unavailable" text is not a route.
function routeCount(text: string) {
  let count = 0;
  const visit = () => { count++; return true; };
  filterDocumentTargets(text, visit, visit);
  return count;
}

// Only an exact echo of this field's live projection can stand for its original.
export function originalText(visible: Visibility, value: string, prior: string) {
  const routes = routeCount(prior);
  if (!routes) return value;
  if (visible.text(value) !== value) throw new PageError('missing');
  if (value.includes('#unavailable')) {
    const view = visible.text(prior);
    if (view === value) return prior;
    // A grant can change without a new revision. Reject a lost link alongside
    // a possible mask, but allow editing literals beside fully visible links.
    if (view !== prior || routeCount(value) < routes) throw new PageError('missing');
  }
  return value;
}

// A tag is its own key. Prefer exact live echoes and reject collisions, including
// an unmatched key which could have produced the same mask under an earlier grant.
export function originalNames(visible: Visibility, names: string[], prior: string[]) {
  if (!prior.some(key => routeCount(key))) return names;
  const originals = new Map<string, string | null>();
  const omitted: { masked: string; routes: number }[] = [];
  for (const key of prior) {
    const view = visible.text(key);
    originals.set(view, originals.has(view) ? null : key);
    if (!names.includes(view)) omitted.push({ masked: filterDocumentTargets(key), routes: routeCount(key) });
  }
  return names.map(name => {
    if (visible.text(name) !== name) throw new PageError('missing');
    if (!name.includes('#unavailable')) return name;
    const original = originals.get(name);
    const routes = routeCount(name);
    const masked = filterDocumentTargets(name);
    if (original === null || omitted.some(key => key.routes > routes && (!original || key.masked === masked))) {
      throw new PageError('missing');
    }
    return original ?? name;
  });
}

export function originalProperties(visible: Visibility, values: Property[], prior: Property[]) {
  const names = originalNames(visible, values.map(item => item.name), prior.map(item => item.name));
  const previous = new Map(prior.map(item => [item.name, item]));
  // A renamed property cannot inherit a hidden value by position.
  let displacedRoutes = 0;
  for (const item of prior) {
    if (item.state === 'value' && !names.includes(item.name)) {
      displacedRoutes = Math.max(displacedRoutes, routeCount(item.value));
    }
  }
  return values.map((item, index) => {
    const name = names[index]!;
    if (item.state !== 'value') return { ...item, name };
    const original = previous.get(name);
    if (!original && item.value.includes('#unavailable') && routeCount(item.value) < displacedRoutes) {
      throw new PageError('missing');
    }
    const before = original?.state === 'value' ? original.value : '';
    return { ...item, name, value: originalText(visible, item.value, before) };
  });
}
