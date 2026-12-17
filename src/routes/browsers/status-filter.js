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

export const filterClearLinks = (path, statusFilter, filters) =>
  Object.fromEntries(
    Object.keys(filters).map((key) => {
      const { [key]: _removed, ...rest } = filters;
      return [key, `${path}${statusFilterQuery(statusFilter, rest)}`];
    })
  );

export const setHistoryHeader = (c, url) => {
  const trigger = c.req.header('HX-Trigger');
  if (trigger === 'status-filter') c.header('HX-Push-Url', url);
  else if (trigger?.startsWith('filter-')) c.header('HX-Replace-Url', url);
};
