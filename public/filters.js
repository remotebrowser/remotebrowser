{
  const FAILED = 'The filter did not load. Try again.';
  const entry = () => document.getElementById('filter-entry');
  const say = (text) => (document.getElementById('filter-status').textContent = text);
  const inToolbar = (element) => element?.closest('#browser-toolbar');
  const busy = () => document.querySelector('#browser-toolbar .htmx-request');
  let sent = '';
  let edited = false;
  let draft = null;

  const list = () => document.getElementById('filter-suggestions');
  const taken = () => [...document.querySelectorAll('.filter-pill-text')].map((pill) => pill.textContent);
  const pop = { owner: null, text: '', start: 0, end: 0, items: [], active: -1, timer: 0, ctrl: null, turn: 0 };

  const token = () => {
    const { value, selectionStart } = entry();
    const caret = selectionStart ?? value.length;
    const start = value.slice(0, caret).search(/[^\s,]*$/);
    const end = caret + value.slice(caret).search(/[\s,]|$/);
    return { start, end, text: value.slice(start, end).toLowerCase() };
  };

  const reset = () => {
    clearTimeout(pop.timer);
    pop.ctrl?.abort();
    Object.assign(pop, { owner: null, items: [], active: -1, timer: 0, ctrl: null, turn: pop.turn + 1 });
    const box = entry();
    const popup = list();
    popup?.replaceChildren();
    if (popup) popup.hidden = true;
    box?.setAttribute('aria-expanded', 'false');
    box?.removeAttribute('aria-activedescendant');
  };

  const isOpen = () => !!pop.owner && pop.owner === entry() && pop.items.length > 0 && !list()?.hidden;

  const quiet = () => busy() || say('');

  const show = (values, message) => {
    const items = values.slice(0, 10);
    let keep = 0;
    while (keep < pop.items.length && pop.items[keep] === items[keep]) keep++;
    [...list().children].slice(keep).forEach((option) => option.remove());
    list().append(
      ...items.slice(keep).map((value, offset) => {
        const option = document.createElement('li');
        option.id = `filter-option-${keep + offset}`;
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', 'false');
        option.textContent = value;
        return option;
      })
    );
    pop.items = items;
    if (pop.active >= keep) highlight(-1);
    list().hidden = !items.length;
    entry().setAttribute('aria-expanded', String(items.length > 0));
    if (message !== null && !busy()) {
      say(message ?? (items.length ? `${items.length} suggestion${items.length === 1 ? '' : 's'}` : 'No suggestions'));
    }
  };

  const highlight = (index) => {
    pop.active = index;
    [...list().children].forEach((option, at) => option.setAttribute('aria-selected', String(at === index)));
    if (index < 0) return entry().removeAttribute('aria-activedescendant');
    entry().setAttribute('aria-activedescendant', `filter-option-${index}`);
    list().children[index].scrollIntoView({ block: 'nearest' });
  };

  const move = (step) => {
    if (!isOpen()) return;
    const last = pop.items.length - 1;
    highlight(pop.active < 0 ? (step > 0 ? 0 : last) : (pop.active + step + pop.items.length) % pop.items.length);
  };

  const suggest = async () => {
    pop.timer = 0;
    const box = entry();
    const { start, end, text } = token();
    if (!text) return;
    const mine = ++pop.turn;
    Object.assign(pop, { owner: box, text: box.value, start, end });
    const statuses = box.dataset.statuses
      .split(' ')
      .map((status) => `status:${status}`)
      .filter((status) => status.startsWith(text) && !taken().includes(status));
    const remote = !text.startsWith('status:');
    if (statuses.length && remote) show(statuses, null);
    let tags = [];
    let failed = false;
    if (remote) {
      const ctrl = (pop.ctrl = new AbortController());
      const query = new URLSearchParams({ q: text, w: box.dataset.workspace });
      try {
        const response = await fetch(`/browsers/filter-suggestions?${query}`, { signal: ctrl.signal });
        if (!response.ok) throw new Error(response.status);
        tags = await response.json();
      } catch {
        failed = !ctrl.signal.aborted;
      }
    }
    const now = token();
    if (mine !== pop.turn || entry() !== box || box.value !== pop.text || now.start !== start || now.end !== end)
      return;
    pop.ctrl = null;
    show(
      [...statuses, ...tags.filter((tag) => !taken().includes(tag))],
      failed ? 'Suggestions did not load' : undefined
    );
  };

  const commit = () => {
    const box = entry();
    const text = box.value.trim();
    box.setCustomValidity('');
    if (!text || busy() || !box.reportValidity()) return false;
    sent = box.value;
    edited = false;
    htmx.trigger(box.form, 'submit');
    reset();
    return true;
  };

  const pick = (index, submit = true) => {
    const box = entry();
    const value = pop.items[index];
    const now = token();
    if (!isOpen() || value === undefined || box.value !== pop.text || (submit && busy())) return false;
    if (now.start !== pop.start || now.end !== pop.end) return reset();
    const before = pop.text;
    box.value = before.slice(0, pop.start) + value + before.slice(pop.end);
    if (sent) edited = true;
    if (!submit) {
      reset();
      return true;
    }
    if (commit()) return true;
    box.value = before;
    return false;
  };

  const fail = (event) => {
    if (!inToolbar(event.target)) return;
    const refused = event.detail.xhr?.status === 400;
    const message = refused ? event.detail.xhr.responseText : FAILED;
    say(refused ? message : 'The filter did not load');
    const box = entry();
    box.removeAttribute('aria-busy');
    if (event.target.id !== 'browser-filters') return;
    if (!box.value) box.value = sent;
    sent = '';
    edited = false;
    box.setCustomValidity(message);
    box.reportValidity();
  };

  document.body.addEventListener('htmx:beforeRequest', (event) => {
    if (!inToolbar(event.target)) return;
    say('Loading filters');
    entry().setAttribute('aria-busy', 'true');
  });

  document.body.addEventListener('htmx:afterRequest', (event) => {
    if (!inToolbar(event.target)) return;
    sent = '';
    edited = false;
    entry().removeAttribute('aria-busy');
    if (document.getElementById('filter-status').textContent === 'Loading filters') say('');
  });

  document.body.addEventListener('htmx:beforeSwap', (event) => {
    const { elt } = event.detail.requestConfig;
    if (!event.detail.shouldSwap || !inToolbar(elt)) return;
    reset();
    const box = entry();
    const active = document.activeElement;
    const skip = sent && !edited && box.value.startsWith(sent) ? sent.length : 0;
    draft = {
      elt,
      text: box.value.slice(skip),
      start: Math.max(0, box.selectionStart - skip),
      end: Math.max(0, box.selectionEnd - skip),
      focus: box.form.contains(active) || (active === elt && elt.matches('.filter-pill-remove'))
    };
    sent = '';
    edited = false;
  });

  document.body.addEventListener('htmx:afterSettle', (event) => {
    const taken = draft;
    draft = null;
    if (!taken || taken.elt !== event.detail.requestConfig?.elt) return;
    const box = entry();
    if (taken.focus) box.focus();
    if (taken.text && !box.value) {
      box.value = taken.text;
      box.setSelectionRange(taken.start, taken.end);
    }
    say('Filters updated');
  });

  for (const name of ['htmx:responseError', 'htmx:sendError', 'htmx:timeout', 'htmx:sendAbort']) {
    document.body.addEventListener(name, fail);
  }

  document.body.addEventListener('keydown', (event) => {
    if (event.target !== entry() || event.isComposing) return;
    const { key } = event;
    if (isOpen() && (key === 'ArrowDown' || key === 'ArrowUp')) {
      event.preventDefault();
      move(key === 'ArrowDown' ? 1 : -1);
    } else if (key === 'Escape' && (isOpen() || pop.timer || pop.ctrl)) {
      event.preventDefault();
      reset();
      quiet();
    } else if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) {
      reset();
    } else if (key === 'Tab') {
      if (!event.shiftKey && isOpen() && pop.active >= 0) pick(pop.active, false);
      else reset();
    } else if (key === 'Enter' && isOpen() && pop.active >= 0) {
      event.preventDefault();
      pick(pop.active);
    } else if (key === ',' || key === 'Enter') {
      event.preventDefault();
      commit();
    } else if (key === 'Backspace' && !event.target.value) {
      document.querySelector('.filter-pill:last-child .filter-pill-remove')?.click();
    }
  });

  const typing = (event) => {
    if (
      event.target === entry() &&
      sent &&
      (!entry().value.startsWith(sent) || !event.inputType || event.inputType === 'insertReplacementText')
    ) {
      edited = true;
    }
    if (event.target !== entry() || event.isComposing) return;
    entry().setCustomValidity('');
    reset();
    if (token().text) pop.timer = setTimeout(suggest, 150);
  };

  document.body.addEventListener('beforeinput', (event) => {
    const box = event.target;
    if (box !== entry() || !sent) return;
    const { selectionStart: start, selectionEnd: end } = box;
    const backward = event.inputType.endsWith('Backward') && start === end;
    if (start < sent.length || (backward && start === sent.length) || event.inputType.startsWith('history')) {
      edited = true;
    }
  });
  document.body.addEventListener('input', typing);
  document.body.addEventListener('compositionend', typing);
  document.body.addEventListener('compositionstart', (event) => {
    if (event.target !== entry()) return;
    reset();
    quiet();
  });
  document.body.addEventListener('focusout', (event) => event.target === entry() && reset());
  document.body.addEventListener('click', (event) => {
    if (event.target === entry()) {
      reset();
      quiet();
      return;
    }
    const option = event.target.closest('#filter-suggestions li');
    if (option && event.button === 0) pick([...list().children].indexOf(option));
  });
  document.body.addEventListener(
    'mousedown',
    (event) => event.target.closest('#filter-suggestions') && event.preventDefault()
  );
  window.addEventListener('popstate', reset);
  window.addEventListener('pagehide', reset);
  document.body.addEventListener('htmx:historyRestore', reset);
  document.body.addEventListener('htmx:afterSwap', (event) => inToolbar(event.detail.requestConfig?.elt) && reset());
}
