(() => {
  'use strict';

  const options = document.getElementById('themeOptions');
  const theme = window.SDDPTheme;

  function renderSelection() {
    const saved = theme.getPreference();
    for (const option of options.querySelectorAll('input')) option.checked = option.value === saved;
  }

  options.addEventListener('change', event => {
    if (event.target.name === 'theme') theme.setPreference(event.target.value);
  });
  document.addEventListener('sddp:theme-change', renderSelection);
  renderSelection();
})();
