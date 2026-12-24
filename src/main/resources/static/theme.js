(() => {
  'use strict';

  const key = 'sddp.theme';
  const modes = ['light', 'dark', 'system'];
  const system = matchMedia('(prefers-color-scheme: dark)');
  const normalize = value => modes.includes(value) ? value : 'light';
  let preference = 'light';

  try { preference = normalize(localStorage.getItem(key)); } catch { /* browser storage may be unavailable */ }

  function apply() {
    const theme = preference === 'system' ? (system.matches ? 'dark' : 'light') : preference;
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.themePreference = preference;
    document.dispatchEvent(new Event('sddp:theme-change'));
  }

  function setPreference(value) {
    preference = normalize(value);
    try { localStorage.setItem(key, preference); } catch { /* apply for the current page */ }
    apply();
  }

  system.addEventListener('change', () => { if (preference === 'system') apply(); });
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) {
      preference = normalize(event.newValue);
      apply();
    }
  });
  window.SDDPTheme = { getPreference: () => preference, setPreference };
  apply();
})();
