import { parseTag } from './tags.js';

const FILTERS = Object.freeze({
  tag: Object.freeze({
    parse: parseTag,
    sql: (n) => `tags @> $${n}::text[]`
  })
});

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
      params.push([value].flat());
      return ` AND ${FILTERS[key].sql(params.length)}`;
    })
    .join('');

export { readFilters, filterSql };
