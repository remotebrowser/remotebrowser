import { describeFilters } from '../../filters.js';

// 'active' leaves out terminated browsers, which never change again.
export const STATUS_FILTERS = ['active', 'all', 'starting', 'running', 'suspended', 'error', 'terminated'];

export const readStatusFilter = (c) => {
  const status = c.req.query('status');
  return STATUS_FILTERS.includes(status) ? status : 'active';
};

export const matchesStatusFilter = (filter, status) => {
  if (filter === 'all') return true;
  if (filter === 'active') return status !== 'terminated';
  return status === filter;
};

export const statusFilterQuery = (filter, filters = {}) => {
  const query = new URLSearchParams({ ...(filter === 'active' ? {} : { status: filter }), ...filters }).toString();
  return query ? `?${query}` : '';
};

export const filterChipLinks = (path, statusFilter, filters) =>
  describeFilters(filters).map((chip) => {
    const { [chip.key]: _removed, ...rest } = filters;
    return { ...chip, href: `${path}${statusFilterQuery(statusFilter, rest)}` };
  });
