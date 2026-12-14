import { parseTag } from './tags.js';

const FILTERS = Object.freeze({
  tag: Object.freeze({
    label: 'Tag',
    parse: parseTag,
    sql: (n) => `$${n} = ANY(tags)`
  })
});

const FILTER_KEYS = Object.keys(FILTERS);

const readFilters = (queries) => {
  const filters = {};
  for (const [key, values] of Object.entries(queries)) {
    if (!Object.hasOwn(FILTERS, key)) continue;
    if (values.length > 1) return { error: { status: 400, message: `Use the ${key} filter only once.` } };
    if (values[0] === '') continue;
    const value = FILTERS[key].parse(values[0]);
    if (value === null) return { error: { status: 400, message: `The value of the ${key} filter is not valid.` } };
    filters[key] = value;
  }
  return { data: filters };
};

const filterSql = (filters, params) =>
  Object.entries(filters)
    .map(([key, value]) => {
      if (!Object.hasOwn(FILTERS, key)) throw new Error(`Unknown filter: ${key}`);
      params.push(value);
      return ` AND ${FILTERS[key].sql(params.length)}`;
    })
    .join('');

const describeFilters = (filters) =>
  Object.entries(filters).map(([key, value]) => ({
    key,
    label: FILTERS[key].label,
    text: FILTERS[key].options?.find((option) => option.value === value)?.label ?? value
  }));

const filterControls = (filters) =>
  FILTER_KEYS.map((key) => ({
    key,
    label: FILTERS[key].label,
    options: FILTERS[key].options ?? null,
    value: filters[key] ?? ''
  }));

export { readFilters, filterSql, describeFilters, filterControls };
