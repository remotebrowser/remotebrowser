document.addEventListener('DOMContentLoaded', () => {
  const format = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  for (const time of document.querySelectorAll('time[data-clock]')) {
    time.textContent = format.format(new Date(time.dateTime));
  }
});
