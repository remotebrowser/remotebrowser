document.body.addEventListener('htmx:afterRequest', (event) => {
  const input = event.target;
  if (event.detail.successful && input.matches('#browser-filters input')) {
    input.setAttribute('value', event.detail.requestConfig.parameters[input.name] ?? '');
  }
});

document.body.addEventListener('htmx:validation:failed', (event) => event.target.reportValidity());

window.addEventListener(
  'popstate',
  () => document.querySelectorAll('#browser-toolbar, #browser-toolbar [hx-get]').forEach((element) => htmx.trigger(element, 'htmx:abort')),
  true
);
