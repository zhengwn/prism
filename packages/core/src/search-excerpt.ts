import { searchHighlights, type SearchHit } from '@prism/contracts';
import { normalize, type SearchInput } from './search-input.js';
import type { Passage } from './semantic.js';

export function contextStart(value: string, folded: string, term: string) {
  let offset = folded.indexOf(term);
  // Compatibility characters may expand or combine. Map the hit back to the original text.
  if (offset && (folded.length !== value.length || !normalize(value.slice(offset, offset + term.length)).includes(term))) {
    let left = 0;
    let right = value.length;
    while (left < right) {
      const mid = Math.floor((left + right) / 2);
      if (normalize(value.slice(0, mid)).length <= offset) left = mid + 1;
      else right = mid;
    }
    offset = Math.max(0, left - 1);
  }
  let start = Math.max(0, offset - 50);
  if (/[\uDC00-\uDFFF]/.test(value.charAt(start))) start--;
  return start;
}

type Focus = { center: number; width: number; passage?: string };
const length = (value: string) => Array.from(value).length;

// Within the small displayed snippet prefer a whole phrase, then the
// shortest cluster covering the most distinct terms. Overlaps share space.
function cluster(fragment: string, words: string[], budget: number): Focus {
  const starts = new Set<number>();
  for (const word of words) {
    if (!word) continue;
    for (let i = fragment.indexOf(word); i >= 0; i = fragment.indexOf(word, i + 1)) starts.add(i);
  }
  const positions = new Map<number, number>();
  let offset = 0;
  for (const point of fragment) {
    positions.set(offset, positions.size);
    offset += point.length;
  }
  positions.set(offset, positions.size);
  let best = { center: 0, width: 0 };
  let count = 0;
  for (const start of starts) {
    let hits = 0, width = 0;
    for (const word of words) {
      const at = fragment.indexOf(word, start);
      if (at < 0) continue;
      const size = positions.get(at + word.length)! - positions.get(start)!;
      if (size > budget && at !== start) continue;
      width = Math.max(width, size);
      hits++;
    }
    if (hits > count || (hits === count && (width < best.width || (width === best.width && start < best.center)))) {
      count = hits;
      best = { center: start, width };
    }
  }
  return best;
}

export function locate(text: string, hit: SearchHit, input: SearchInput, anchor: number,
    passage: Passage | undefined, budget: number): Focus {
  if (!budget || !input.query || !text) return { center: 0, width: 0 };
  if (hit.field === 'semantic') {
    return passage?.bodyOffset === undefined ? { center: 0, width: 0 }
      : { center: passage.bodyOffset, width: length(passage.text), passage: passage.text };
  }
  const phrase = normalize(input.query);
  const terms = hit.matchedTerms?.map(normalize) ?? input.terms;
  let fragment = hit.snippet;
  let start = -1;
  if (hit.field === 'body') {
    start = text.indexOf(fragment, anchor);
    if (start < 0 && fragment.startsWith('…')) {
      fragment = fragment.slice(1);
      start = text.indexOf(fragment, anchor);
    }
  }
  // A title, tag or origin can win even when the useful sentence is near
  // the end of the body. Search only masked text and bound the mapping work.
  if (start < 0) {
    const folded = normalize(text);
    const word = [phrase, ...terms].find(term => term && folded.includes(term));
    if (!word) return { center: anchor, width: 0 };
    start = contextStart(text, folded, word);
    fragment = Array.from(text.slice(start, start + 500)).slice(0, 250).join('');
  }
  const exact = phrase && searchHighlights(fragment, [phrase])[0];
  if (exact) return { center: start + fragment.indexOf(exact), width: length(exact) };
  const focus = cluster(fragment, searchHighlights(fragment, terms), budget);
  return { center: start + focus.center, width: focus.width };
}

export function excerptWindow(text: string, { center, width, passage }: Focus, budget: number) {
  if (text.length <= budget || (text.length <= budget * 2 && length(text) <= budget)) return { text, truncated: false };
  if (!budget) return { text: '', truncated: true };
  // An identical lead-in on a neighboring line can precede the opposite
  // conclusion. If the full body cannot fit, use only the scored passage.
  if (passage !== undefined) {
    const matched = text.slice(center, center + passage.length);
    return { text: Array.from(matched).slice(0, budget).join(''), truncated: true };
  }
  // Two UTF-16 units per code point suffice on both sides of the hit.
  const left = Array.from(text.slice(Math.max(0, center - 2 * budget), center)).slice(-budget);
  const right = Array.from(text.slice(center, center + 2 * budget)).slice(0, budget);
  const before = Math.min(left.length, Math.max(0, budget - width), Math.max(Math.floor(budget / 4), budget - right.length));
  let prefix = left.slice(left.length - before).join('');
  if (prefix.length < center) {
    const boundary = /\r?\n[ \t]*\r?\n/u.exec(prefix);
    if (boundary) prefix = prefix.slice(boundary.index + boundary[0].length);
  }
  const part = prefix + right.slice(0, budget - length(prefix)).join('');
  return { text: part, truncated: part.length < text.length };
}
