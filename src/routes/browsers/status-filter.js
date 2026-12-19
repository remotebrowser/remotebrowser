import { TAG_SOURCE, parseTag } from '../../tags.js';
import { renderErrorPage } from '../../error-page.js';

// 'active' leaves out terminated browsers, which never change again.
export const STATUS_FILTERS = ['active', 'all', 'starting', 'running', 'suspended', 'error', 'terminated'];

const MAX_TAGS = 10;

const caseless = (text) => text.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);

const ENTRY = `(?:${caseless(`status:(?:${STATUS_FILTERS.join('|')})`)}|(?!${caseless('status:')})${TAG_SOURCE})`;

const FILTER_PATTERN = `[\\s,]*(?:${ENTRY}(?:[\\s,]+${ENTRY})*[\\s,]*)?`;

const FILTER_HINT = `Use a tag of 1 to 32 ASCII letters, digits, or - _ . : (start with a letter or digit), or status: with ${STATUS_FILTERS.join(', ')}. Separate entries with a space or a comma.`;

const refused = (message) => ({ error: { status: 400, message } });

export const readBrowserFilters = (queries) => {
  let status = STATUS_FILTERS.includes(queries.status?.[0]) ? queries.status[0] : 'active';
  const typed = (queries.filter ?? []).flatMap((text) => text.split(/[\s,]+/).filter(Boolean));
  if (typed.some((entry) => /[^\x21-\x7e]/.test(entry))) return refused(FILTER_HINT);
  const tags = (queries.tag ?? []).filter(Boolean).map(parseTag);
  const typedTags = [];
  for (const entry of typed) {
    if (!entry.toLowerCase().startsWith('status:')) typedTags.push(parseTag(entry));
    else if (STATUS_FILTERS.includes(entry.slice(7).toLowerCase())) status = entry.slice(7).toLowerCase();
    else return refused(FILTER_HINT);
  }
  if ([...tags, ...typedTags].includes(null)) return refused(FILTER_HINT);
  const all = new Set([...tags, ...typedTags]);
  if (all.size > MAX_TAGS) return refused(`Use up to ${MAX_TAGS} tags.`);
  return { status, filters: all.size ? { tag: [...all] } : {}, changed: queries.filter !== undefined };
};

export const refuseFilter = (c, error) =>
  c.req.header('HX-Request')
    ? c.text(error.message, 400)
    : renderErrorPage(c, 400, { title: 'Invalid filter', message: error.message });

export const matchesStatusFilter = (filter, status) => {
  if (filter === 'all') return true;
  if (filter === 'active') return status !== 'terminated';
  return status === filter;
};

export const statusFilterQuery = (filter, filters = {}) => {
  const query = new URLSearchParams([
    ...(filter === 'active' ? [] : [['status', filter]]),
    ...Object.entries(filters).flatMap(([key, values]) => [values].flat().map((value) => [key, value]))
  ]).toString();
  return query ? `?${query}` : '';
};

export const filterField = (path, statusFilter, filters) => {
  const tags = filters.tag ?? [];
  const pills = [
    ...(statusFilter === 'active'
      ? []
      : [
          {
            text: `status:${statusFilter}`,
            removeUrl: `${path}${statusFilterQuery('active', filters)}`
          }
        ]),
    ...tags.map((tag) => ({
      text: tag,
      removeUrl: `${path}${statusFilterQuery(statusFilter, { tag: tags.filter((other) => other !== tag) })}`
    }))
  ];
  return {
    pills,
    tags,
    status: statusFilter,
    statuses: STATUS_FILTERS.filter((status) => status !== 'active'),
    pattern: FILTER_PATTERN,
    hint: FILTER_HINT
  };
};

export const setHistoryHeader = (c, url) => {
  if (c.req.header('HX-Trigger') === 'browser-filters') c.header('HX-Push-Url', url);
};
