const { t } = window.I18N;
const { api, state, projectBase, projectUrl } = window.SDDP;
const topics = ['projects', 'catalog', 'graph', 'rfc', 'build', 'delivery'];

function button(key, action, secondary = false) {
  const control = document.createElement('button');
  control.type = 'button';
  control.textContent = t(key);
  if (secondary) control.className = 'secondary';
  control.addEventListener('click', action);
  return control;
}

function link(text, href) {
  const element = document.createElement('a');
  element.textContent = text;
  element.href = href;
  return element;
}

export async function mountHelp({ page, topic, subject, projectsLoaded, read, write }) {
  const main = document.querySelector('main.page');
  if (!main) return;
  const heading = main.querySelector('.page-head');
  if (topic) {
    const hint = document.createElement('details');
    hint.className = 'contextual-help';
    const summary = document.createElement('summary');
    summary.textContent = t('help.context');
    const description = document.createElement('p');
    description.textContent = t('help.' + topic + '.hint');
    hint.append(summary, description, link(t('help.read'), '/help.html#' + topic));
    if (page === 'project' && document.querySelector('.project-menu')) {
      document.querySelector('.project-menu').append(hint);
    } else heading?.after(hint);
  }

  const completionKey = 'sddp.tour.v1.' + (subject ? 'oidc.' + subject : 'local');
  const replay = document.getElementById('replay-tour');
  if (!replay && (!projectsLoaded || read(completionKey) === 'done')) return;
  const projectId = state.projectId;
  const features = projectId ? await api(projectBase() + '/features').catch(() => null) : null;
  const projectPage = (pageName, query = {}) => '/' + pageName + '.html?' + new URLSearchParams({
    projectId, environment: state.environment, ...query,
  });
  const urls = {
    projects: '/index.html',
    catalog: features && projectUrl(projectId),
    graph: features && projectPage('graph'),
    rfc: features?.specifications && projectPage('specifications'),
    build: features?.build && projectPage('project', { tab: 'build' }),
    delivery: features?.reviews && features.publish && projectPage('specifications'),
  };
  const steps = topics.filter(name => {
    if (name === 'rfc' && features && !features.specifications) return false;
    if (name === 'delivery' && features && !(features.reviews && features.publish)) return false;
    return name !== 'build' || !features || features.build;
  });
  const tour = document.createElement('section');
  tour.className = 'card app-tour';
  tour.setAttribute('aria-labelledby', 'tour-title');
  tour.hidden = true;
  heading?.after(tour);
  let step = Math.max(0, steps.indexOf(read(completionKey)));

  function finish() {
    write(completionKey, 'done');
    tour.hidden = true;
    (replay || document.getElementById('help-link'))?.focus();
  }

  function show(focus) {
    const name = steps[step];
    write(completionKey, name);
    const header = document.createElement('div');
    header.className = 'card-head';
    const title = document.createElement('h2');
    title.id = 'tour-title';
    title.tabIndex = -1;
    title.textContent = t('help.tour') + ' · ' + t('help.' + name);
    const progress = document.createElement('span');
    progress.className = 'hint';
    progress.textContent = t('help.progress', { step: step + 1, total: steps.length });
    header.append(title, progress);

    const description = document.createElement('p');
    description.className = 'hint';
    const readOnly = features && ((name === 'catalog' || name === 'graph') && !features.design
      || name === 'rfc' && !features.edit);
    description.textContent = t('help.' + name + (readOnly ? '.view' : '.hint'));
    const actions = document.createElement('div');
    actions.className = 'button-row';
    const previous = button('help.previous', () => { step--; show(true); }, true);
    previous.disabled = step === 0;
    const next = step === steps.length - 1
      ? button('help.finish', finish)
      : button('help.next', () => { step++; show(true); });
    actions.append(previous, next, button('help.skip', finish, true));
    if (urls[name]) actions.append(link(t('help.open'), urls[name]));
    actions.append(link(t('help.read'), '/help.html#' + name));
    tour.replaceChildren(header, description, actions);
    tour.hidden = false;
    if (focus) title.focus();
  }

  tour.addEventListener('keydown', event => {
    if (event.key === 'Escape') finish();
  });
  replay?.addEventListener('click', () => {
    step = 0;
    show(true);
  });
  if (replay) replay.disabled = false;
  if (!replay) show(false);
}
