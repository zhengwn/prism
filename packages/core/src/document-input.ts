import { isDeepStrictEqual } from 'node:util';
import { restoreReasonLimit, sourceLimits, type CitationRemoval } from '@prism/contracts';
import { removalIds, uploadIds } from './attachments.js';
import { baseRevision, fields, identifier, PageError, positive, singleLine, titleInput } from './page-input.js';
import { paragraphInput, validMarkdown } from './paragraphs.js';
import { citationInput } from './sources.js';
import { metadataInput } from './templates.js';

function citationRemoval(value: unknown, agent: boolean): CitationRemoval {
  const { index, expected, view } = fields(value, agent ? ['index', 'expected', 'view'] : ['index', 'expected']);
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= sourceLimits.citations) {
    throw new PageError('invalid');
  }
  // The selector is an echo of the stored citation, not a new locator to normalize.
  const original = citationInput(expected);
  if (!isDeepStrictEqual(original, expected, { skipPrototype: true })) throw new PageError('stale_preview');
  return { index, expected: original, ...(agent && { view: identifier(view) }) };
}

export function pageInput(body: unknown, creating: boolean, agent = false) {
  const allowed = ['requestId', 'baseVersion', 'title', 'markdown', 'tags', 'properties', 'uploadIds', 'citation'];
  if (!agent || creating) allowed.push('template');
  if (creating) allowed.push('parentId');
  else allowed.push('removeCitation', 'removeAttachmentIds');
  if (agent && !creating) allowed.push('append', 'replace');
  const data = fields(body, allowed);
  const { requestId, title, parentId, citation } = data;
  const baseVersion = baseRevision(data.baseVersion, creating);
  const metadata = metadataInput(data);
  const files = uploadIds(data.uploadIds);
  const removed = removalIds(data.removeAttachmentIds);
  const removal = data.removeCitation === undefined ? undefined : citationRemoval(data.removeCitation, agent);
  const replace = data.replace === undefined ? undefined : paragraphInput(data.replace);
  const markdown = data.markdown === undefined ? undefined : validMarkdown(data.markdown);
  const append = data.append === undefined ? undefined : validMarkdown(data.append);
  if (replace && (markdown !== undefined || append !== undefined)) throw new PageError('invalid');
  if (title === undefined && ((creating && !(agent && metadata.template))
      || (markdown === undefined && append === undefined && !replace && !files.length && !removed.length
        && citation === undefined && !removal && !Object.keys(metadata).length))) {
    throw new PageError('invalid');
  }
  const cleanTitle = title === undefined ? undefined : titleInput(title);
  if (append !== undefined && (markdown !== undefined || !append)) throw new PageError('invalid');

  // Keep the normalized field order stable for receipts issued by earlier versions.
  return { requestId: identifier(requestId), baseVersion, title: cleanTitle, markdown, append,
    ...(replace && { replace }), ...(files.length && { uploadIds: files }), ...(citation !== undefined && { citation: citationInput(citation) }),
    ...(removed.length && { removeAttachmentIds: removed }), ...(removal && { removeCitation: removal }),
    parentId: parentId == null ? null : identifier(parentId), ...metadata };
}

export function restoreInput(body: unknown) {
  const data = fields(body, ['requestId', 'baseVersion', 'sourceVersion', 'reason']);
  const request = identifier(data.requestId);
  const baseVersion = positive(data.baseVersion);
  const sourceVersion = positive(data.sourceVersion);
  if (sourceVersion >= baseVersion) throw new PageError('invalid');
  return { request, baseVersion, sourceVersion, reason: singleLine(data.reason, restoreReasonLimit, false) };
}
