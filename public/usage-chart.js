// Hover readout for the server-drawn chart (views/usage/report.eta.html), in the viewer's time zone.
(() => {
  const UNITS = ['kB', 'MB', 'GB', 'TB', 'PB'];
  // Same as formatBytes in src/routes/usage/chart.js.
  const formatBytes = (bytes) => {
    let value = Math.ceil(bytes / 1000);
    let unit = 0;
    while (Math.abs(value) >= 1000 && unit < UNITS.length - 1) {
      value /= 1000;
      unit += 1;
    }
    const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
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
    const band = figure.querySelector('.usage-band');
    const tooltip = figure.querySelector('.usage-tooltip');
    /** @type {[number, number, number][]} */
    const points = JSON.parse(figure.querySelector('.usage-points').textContent);
    if (!svg || !hit || !band || !tooltip || points.length === 0) return;
    const left = Number(hit.getAttribute('x'));
    const width = Number(hit.getAttribute('width'));
    const step = width / points.length;
    // Each bar covers a time span, so the tooltip shows its start and end.
    const bucketMs = points.length > 1 ? points[1][0] - points[0][0] : 0;
    let index = -1;

    const show = (i) => {
      index = Math.max(0, Math.min(points.length - 1, i));
      const [time, rx, tx] = points[index];
      const x = left + step * (index + 0.5);
      band.setAttribute('x', String(left + step * index));
      band.setAttribute('width', String(step));
      tooltip.replaceChildren(
        row(null, dayAndTime.formatRange(new Date(time), new Date(time + bucketMs)), ''),
        // Same order as in the bar.
        row('usage-key-tx', formatBytes(tx), 'sent'),
        row('usage-key-rx', formatBytes(rx), 'received')
      );
      tooltip.hidden = false;
      // From SVG units to the figure's pixels, kept inside the figure.
      const scale = svg.getBoundingClientRect().width / svg.viewBox.baseVal.width;
      const px = x * scale;
      const room = figure.clientWidth - tooltip.offsetWidth - 4;
      tooltip.style.left = `${Math.max(0, Math.min(room, px + 12 > room ? px - tooltip.offsetWidth - 12 : px + 12))}px`;
    };
    const hide = () => {
      band.setAttribute('width', '0');
      tooltip.hidden = true;
    };

    svg.addEventListener('pointermove', (event) => {
      const box = svg.getBoundingClientRect();
      const x = ((event.clientX - box.left) / box.width) * svg.viewBox.baseVal.width;
      if (x < left || x > left + width) return hide();
      const i = Math.min(points.length - 1, Math.floor((x - left) / step));
      const [, rx, tx] = points[i];
      // Hide only on hover. Arrow keys would seem stuck if they skipped empty bars.
      if (rx + tx === 0) return hide();
      show(i);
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
