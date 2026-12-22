// Hover readout for the server-drawn chart (views/usage/index.eta.html), in the viewer's time zone.
(() => {
  const UNITS = ['B', 'kB', 'MB', 'GB', 'TB', 'PB'];
  // Same as formatBytes in src/routes/usage/chart.js.
  const formatBytes = (bytes) => {
    let value = bytes;
    let unit = 0;
    while (Math.abs(value) >= 1000 && unit < UNITS.length - 1) {
      value /= 1000;
      unit += 1;
    }
    const digits = unit === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;
    return `${Number(value.toFixed(digits))} ${UNITS[unit]}`;
  };

  const timeOnly = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
  const dayOnly = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
  const dayAndTime = new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });

  const localize = (root) => {
    const zone = root.querySelector('.usage-zone');
    if (zone) zone.textContent = 'your time zone';
    const range = root.querySelector('.usage-chart')?.dataset.range;
    for (const tick of root.querySelectorAll('text.usage-local[data-time]')) {
      const date = new Date(Number(tick.dataset.time));
      tick.textContent = range === '7d' ? dayOnly.format(date) : timeOnly.format(date);
    }
    for (const time of root.querySelectorAll('time.usage-local')) {
      time.textContent = dayAndTime.format(new Date(time.getAttribute('datetime')));
    }
  };

  // Rows of the readout, built with textContent since nothing here is markup.
  const row = (key, value, name) => {
    const line = document.createElement('div');
    if (key) {
      const swatch = document.createElement('span');
      swatch.className = `usage-key ${key}`;
      line.append(swatch);
    }
    const strong = document.createElement('strong');
    strong.textContent = value;
    line.append(strong, ` ${name}`);
    return line;
  };

  const setUp = (figure) => {
    if (figure.dataset.ready) return;
    figure.dataset.ready = 'true';
    const svg = figure.querySelector('svg');
    const hit = figure.querySelector('.usage-hit');
    const crosshair = figure.querySelector('.usage-crosshair');
    const tooltip = figure.querySelector('.usage-tooltip');
    /** @type {[number, number, number][]} */
    const points = JSON.parse(figure.querySelector('.usage-points').textContent);
    if (!svg || !hit || !crosshair || !tooltip || points.length === 0) return;
    const left = Number(hit.getAttribute('x'));
    const width = Number(hit.getAttribute('width'));
    const step = width / points.length;
    let index = -1;

    const show = (i) => {
      index = Math.max(0, Math.min(points.length - 1, i));
      const [time, rx, tx] = points[index];
      const x = left + step * (index + 0.5);
      crosshair.setAttribute('x1', String(x));
      crosshair.setAttribute('x2', String(x));
      crosshair.hidden = false;
      tooltip.replaceChildren(
        row(null, dayAndTime.format(new Date(time)), ''),
        row('usage-key-rx', formatBytes(rx), 'received'),
        row('usage-key-tx', formatBytes(tx), 'sent')
      );
      tooltip.hidden = false;
      // From SVG units to the figure's pixels, kept inside the figure.
      const scale = svg.getBoundingClientRect().width / svg.viewBox.baseVal.width;
      const px = x * scale;
      const room = figure.clientWidth - tooltip.offsetWidth - 4;
      tooltip.style.left = `${Math.max(0, Math.min(room, px + 12 > room ? px - tooltip.offsetWidth - 12 : px + 12))}px`;
    };
    const hide = () => {
      crosshair.hidden = true;
      tooltip.hidden = true;
    };

    svg.addEventListener('pointermove', (event) => {
      const box = svg.getBoundingClientRect();
      const x = ((event.clientX - box.left) / box.width) * svg.viewBox.baseVal.width;
      if (x < left || x > left + width) return hide();
      show(Math.floor((x - left) / step));
    });
    svg.addEventListener('pointerleave', hide);
    svg.addEventListener('blur', hide);
    svg.addEventListener('keydown', (event) => {
      const moves = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity };
      if (!(event.key in moves)) return;
      event.preventDefault();
      const from = index < 0 ? points.length - 1 : index;
      const to = Number.isFinite(moves[event.key]) ? from + moves[event.key] : moves[event.key] < 0 ? 0 : points.length;
      show(to);
    });
  };

  const init = (root) => {
    localize(root);
    for (const figure of root.querySelectorAll('.usage-chart')) setUp(figure);
  };

  document.addEventListener('DOMContentLoaded', () => init(document));
  // The page refreshes itself each minute with htmx.
  document.addEventListener('htmx:afterSettle', () => init(document));
})();
