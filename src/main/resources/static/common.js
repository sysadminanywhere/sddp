(() => {
  'use strict';

  const { t } = window.I18N;

  const helpTopics = {
    projects: 'projects', project: 'catalog', service: 'catalog', 'service-form': 'catalog', api: 'catalog',
    connection: 'graph', graph: 'graph', environment: 'graph', specifications: 'rfc',
  };

  const params = new URLSearchParams(location.search);
  const state = {
    projectId: params.get('projectId') || read('sddp.projectId') || '',
    environment: normalizeEnvironment(params.get('environment') || read('sddp.environment')),
    projects: [],
    environments: [],
  };

  const listeners = new Set();
  let ready;

  function read(key) {
    try { return localStorage.getItem(key) || ''; } catch { return ''; }
  }

  function write(key, value) {
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    } catch { /* storage may be unavailable in hardened browsers */ }
  }

  function normalizeEnvironment(value) {
    return value && String(value).trim() ? String(value).trim() : 'DEV';
  }

  function environment(code = state.environment) {
    return state.environments.find(item => item.code === code) || null;
  }

  function isProtectedEnvironment(code = state.environment) {
    return Boolean(environment(code)?.isProtected);
  }

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character]);
  }

  function fmtDate(value) {
    if (!value) return '—';
    try {
      return new Intl.DateTimeFormat(window.I18N.locale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
    } catch {
      return String(value);
    }
  }

  function status(message, kind = 'info') {
    const output = document.getElementById('status');
    if (!output) return;
    output.textContent = message || '';
    output.dataset.kind = kind;
  }

  function problemMessage(text) {
    if (!text) return t('common.requestFailed');
    try {
      const problem = JSON.parse(text);
      return problem.detail || problem.message || text;
    } catch {
      return text;
    }
  }

  async function errorMessage(response) {
    const message = problemMessage(await response.text());
    const hint = {401: 'help.signIn', 403: 'help.access', 409: 'help.conflict', 412: 'help.conflict'}[response.status];
    return hint ? message + ' ' + t(hint) : message;
  }

  let browserSession;
  async function sessionFetch(path, options = {}) {
    const url = new URL(path,location.href);
    if (browserSession && url.origin === location.origin && !/^(GET|HEAD|OPTIONS)$/i.test(options.method || 'GET')) {
      const headers = new Headers(options.headers);
      headers.set(browserSession.header,browserSession.csrf);
      options = {...options,headers};
    }
    return fetch(path,options);
  }

  async function loadBrowserSession() {
    const response = await fetch('/session',{headers:{Accept:'application/json'},redirect:'manual'});
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) return;
    browserSession = await response.json();
    const header = document.querySelector('#app-shell .topbar');
    if (!header) return;
    const ru = document.documentElement.lang === 'ru';
    const control = document.createElement(browserSession.subject ? 'button' : 'a');
    control.textContent = browserSession.subject ? (ru ? 'Выйти' : 'Sign out') : (ru ? 'Войти' : 'Sign in');
    if (browserSession.subject) {
      control.onclick = async () => {
        const result = await sessionFetch('/logout',{method:'POST',redirect:'manual'});
        if (result.ok || result.type==='opaqueredirect') location.assign('/');
        else status(ru ? 'Не удалось завершить сеанс' : 'Could not end session','error');
      };
    } else control.href = '/oauth2/authorization/sddp';
    header.append(control);
  }

  async function request(path, { method = 'GET', body, headers = {} } = {}) {
    const init = { method, headers: { ...headers } };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await sessionFetch(path, init);
    if (!response.ok) throw new Error(await errorMessage(response));
    return response;
  }

  async function api(path, options) {
    const response = await request(path, options);
    if (response.status === 204) return null;
    const contentType = response.headers.get('content-type') || '';
    return contentType.includes('json') ? response.json() : response.text();
  }

  function projectBase() {
    return `/api/v1/projects/${encodeURIComponent(state.projectId)}`;
  }

  function projectUrl(projectId = state.projectId) {
    return `/project.html?projectId=${encodeURIComponent(projectId)}`;
  }

  function serviceUrl(serviceId, projectId = state.projectId) {
    return `/service.html?projectId=${encodeURIComponent(projectId)}&serviceId=${encodeURIComponent(serviceId)}`;
  }

  function apiUrl(serviceId, apiId, mode, projectId = state.projectId) {
    const params = new URLSearchParams({ projectId, serviceId });
    if (apiId) params.set('apiId', apiId);
    if (mode) params.set('mode', mode);
    return `/api.html?${params.toString()}`;
  }

  function serviceFormUrl(serviceId, mode, projectId = state.projectId) {
    const params = new URLSearchParams({ projectId });
    if (serviceId) params.set('serviceId', serviceId);
    if (mode) params.set('mode', mode);
    return `/service-form.html?${params.toString()}`;
  }

  function connectionUrl(connectionId, mode, projectId = state.projectId) {
    const params = new URLSearchParams({ projectId });
    if (connectionId) params.set('connectionId', connectionId);
    if (mode) params.set('mode', mode);
    return `/connection.html?${params.toString()}`;
  }

  function environmentFormUrl(environmentId, mode, projectId = state.projectId) {
    const params = new URLSearchParams({ projectId });
    if (environmentId) params.set('environmentId', environmentId);
    if (mode) params.set('mode', mode);
    return `/environment.html?${params.toString()}`;
  }

  function flash(message, kind = 'info') {
    try {
      sessionStorage.setItem('sddp.flash', JSON.stringify({ message, kind }));
    } catch { /* storage may be unavailable in hardened browsers */ }
  }

  function showFlash() {
    let value = null;
    try {
      const raw = sessionStorage.getItem('sddp.flash');
      if (raw) {
        sessionStorage.removeItem('sddp.flash');
        value = JSON.parse(raw);
      }
    } catch { /* storage may be unavailable in hardened browsers */ }
    if (!value?.message) return false;
    status(value.message, value.kind || 'info');
    return true;
  }

  function requireProject() {
    if (state.projectId) return true;
    status(t('common.selectProjectFirst'), 'warning');
    return false;
  }

  function parseJson(text, label) {
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new Error(t('common.invalidJson', { label, message: error.message }));
    }
  }

  function nextVersion(version) {
    const parts = String(version || '1').split('.');
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      if (/^\d+$/.test(parts[index])) {
        parts[index] = String(Number(parts[index]) + 1);
        return parts.join('.');
      }
    }
    return `${version}-next`;
  }

  function compareVersions(left, right) {
    return String(left ?? '').localeCompare(String(right ?? ''), undefined, { numeric: true, sensitivity: 'base' });
  }

  function latestApis(items) {
    const latest = new Map();
    for (const item of items || []) {
      const key = `${item.serviceId || ''}:${item.name || ''}`;
      const current = latest.get(key);
      if (!current || compareVersions(item.version, current.version) > 0) latest.set(key, item);
    }
    return [...latest.values()];
  }

  function saveBlob(blob, filename) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 0);
  }

  async function download(path, filename, options) {
    const response = await request(path, options);
    saveBlob(await response.blob(), filename);
  }

  function downloadText(text, filename, type = 'application/json') {
    saveBlob(new Blob([text], { type }), filename);
  }

  function environmentOptions() {
    const values = state.environments.length
      ? state.environments
      : [{ code: state.environment || 'DEV', name: '', isProtected: false }];
    return values.map(item => {
      const label = `${item.code}${item.name ? ` — ${item.name}` : ''}${item.isProtected ? ` (${t('common.protected')})` : ''}`;
      return `<option value="${esc(item.code)}"${item.code === state.environment ? ' selected' : ''}>${esc(label)}</option>`;
    }).join('');
  }

  function renderEnvironmentOptions() {
    const select = document.getElementById('environmentSelect');
    if (!select) return;
    select.innerHTML = environmentOptions();
    select.value = state.environment;
  }

  async function refreshEnvironments() {
    if (!state.projectId) {
      state.environments = [];
      renderEnvironmentOptions();
      return state.environments;
    }
    try {
      state.environments = await api(`${projectBase()}/environments`);
    } catch {
      state.environments = [];
    }
    if (!state.environments.some(item => item.code === state.environment)) {
      state.environment = state.environments[0]?.code || 'DEV';
      write('sddp.environment', state.environment);
    }
    renderEnvironmentOptions();
    syncUrl();
    return state.environments;
  }

  function languageOptions() {
    const names = { en: 'English', ru: 'Русский' };
    return window.I18N.supported.map(code => (
      `<option value="${code}"${code === window.I18N.language ? ' selected' : ''}>${names[code] || code}</option>`
    )).join('');
  }

  function renderShell() {
    const shell = document.getElementById('app-shell');
    if (!shell) return;
    const page = document.body.dataset.page;
    const projectContext = !['projects', 'help', 'settings'].includes(page);
    shell.innerHTML = `
      <header class="topbar${page === 'project' ? ' project-topbar' : ''}">
        <a class="workspace-brand" href="/index.html" aria-label="SDDP · ${t('nav.projects')}">SDDP</a>
        ${projectContext ? `
          <select id="projectSelect" aria-label="${t('project.heading')}" disabled></select>
          <select id="environmentSelect" aria-label="${t('shell.environment')}">${environmentOptions()}</select>
        ` : ''}
        <nav class="main-nav" aria-label="${t('shell.mainNav')}">
          ${!projectContext ? `<a href="/index.html"${page === 'projects' ? ' aria-current="page"' : ''}>${t('nav.projects')}</a>` : ''}
          ${page !== 'project' ? `<a id="help-link" href="/help.html${helpTopics[page] ? '#' + helpTopics[page] : ''}"${page === 'help' ? ' aria-current="page"' : ''}>${t('help.title')}</a>` : ''}
          <a href="/settings.html"${page === 'settings' ? ' aria-current="page"' : ''}>${t('settings.heading')}</a>
        </nav>
        <select id="languageSelect" aria-label="${t('shell.language')}">${languageOptions()}</select>
      </header>
      ${page !== 'project' ? '<output id="status" class="status shell-status" role="status" aria-live="polite"></output>' : ''}`;
    document.getElementById('languageSelect')?.addEventListener('change', event => window.I18N.setLanguage(event.target.value));
  }

  function bindControls() {
    document.getElementById('environmentSelect')?.addEventListener('change', event => setEnvironment(event.target.value));
    document.getElementById('projectSelect')?.addEventListener('change', event => location.assign(projectUrl(event.target.value)));
  }

  function notify() {
    const detail = { projectId: state.projectId, environment: state.environment };
    document.dispatchEvent(new CustomEvent('sddp:context-change', { detail }));
    listeners.forEach(listener => listener(detail));
  }

  function syncUrl() {
    const url = new URL(location.href);
    if (state.projectId) url.searchParams.set('projectId', state.projectId);
    else url.searchParams.delete('projectId');
    if (state.environment !== 'DEV') url.searchParams.set('environment', state.environment);
    else url.searchParams.delete('environment');
    history.replaceState(null, '', url);
  }

  function setProject(projectId, options = {}) {
    state.projectId = projectId || '';
    const select = document.getElementById('projectSelect');
    if (select) select.value = state.projectId;
    write('sddp.projectId', state.projectId);
    syncUrl();
    if (options.notify !== false) notify();
  }

  function setEnvironment(value) {
    const requested = String(value || '').trim();
    state.environment = state.environments.some(item => item.code === requested)
      ? requested
      : (state.environments[0]?.code || normalizeEnvironment(requested));
    write('sddp.environment', state.environment);
    const select = document.getElementById('environmentSelect');
    if (select) select.value = state.environment;
    syncUrl();
    notify();
  }

  async function refreshProjects() {
    state.projects = await api('/api/v1/projects');
    if (!state.projects.some(project => project.id === state.projectId)) {
      setProject(state.projects[0]?.id || '', { notify: false });
    }
    const select = document.getElementById('projectSelect');
    if (select) {
      select.replaceChildren(...state.projects.map(item => new Option(item.name, item.id)));
      select.disabled = !state.projects.length;
      select.value = state.projectId;
    }
    return state.projects;
  }

  function onReady(callback) {
    Promise.resolve(ready).then(callback).catch(error => status(error.message, 'error'));
  }

  function onContextChange(callback) {
    listeners.add(callback);
  }

  async function init() {
    renderShell();
    bindControls();
    await loadBrowserSession().catch(()=>{});
    let projectsLoaded = false;
    try {
      await refreshProjects();
      projectsLoaded = true;
      await refreshEnvironments();
    } catch (error) {
      status(error.message, 'error');
    }
    syncUrl();
    import('/help.js').then(({ mountHelp }) => mountHelp({
      page: document.body.dataset.page,
      topic: helpTopics[document.body.dataset.page],
      subject: browserSession?.subject,
      projectsLoaded,
      read,
      write,
    })).catch(() => {});
  }

  window.SDDP = {
    sessionFetch,
    errorMessage,
    state,
    api,
    projectBase,
    projectUrl,
    serviceUrl,
    apiUrl,
    serviceFormUrl,
    connectionUrl,
    environmentFormUrl,
    flash,
    showFlash,
    requireProject,
    parseJson,
    nextVersion,
    compareVersions,
    latestApis,
    status,
    esc,
    fmtDate,
    download,
    downloadText,
    environment,
    isProtectedEnvironment,
    environmentOptions,
    refreshEnvironments,
    refreshProjects,
    setProject,
    setEnvironment,
    onReady,
    onContextChange,
  };

  ready = init();
})();
