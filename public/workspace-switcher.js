const toggle = document.getElementById('workspace-switcher-toggle');
const switcher = toggle?.closest('.workspace-switcher');

const setOpen = (open) => {
  toggle.checked = open;
  toggle.setAttribute('aria-expanded', String(open));
};

const closeOutside = (event) => {
  if (toggle.checked && !switcher.contains(event.target)) setOpen(false);
};

const moveFocus = (step) => {
  const items = [...switcher.querySelectorAll('.workspace-switcher-item')];
  if (items.length === 0) return;
  setOpen(true);
  const current = items.indexOf(document.activeElement);
  const next = current === -1 ? (step > 0 ? 0 : items.length - 1) : (current + step + items.length) % items.length;
  items[next].focus();
};

if (switcher) {
  toggle.addEventListener('change', () => setOpen(toggle.checked));
  document.addEventListener('click', closeOutside);
  document.addEventListener('focusin', closeOutside);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && toggle.checked) {
      if (switcher.contains(document.activeElement)) toggle.focus();
      setOpen(false);
    }
  });
  switcher.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target === toggle) {
      event.preventDefault();
      setOpen(!toggle.checked);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveFocus(event.key === 'ArrowDown' ? 1 : -1);
    }
  });
}
