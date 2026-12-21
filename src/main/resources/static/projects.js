(() => {
  'use strict';
  const { state, esc, fmtDate, status } = window.SDDP;
  const { t } = window.I18N;

  const byId = id => document.getElementById(id);
  const list = byId('projectList');
  const search = byId('projectSearch');
  const sort = byId('projectSort');
  const pageSize = byId('projectPageSize');
  const params = new URLSearchParams(location.search);
  const collator = new Intl.Collator(window.I18N.locale(), { numeric: true, sensitivity: 'base' });
  let page = Math.max(1, Number.parseInt(params.get('page'), 10) || 1);
  search.value = (params.get('q') || '').slice(0, search.maxLength);
  sort.value = ['recent', 'name', 'oldest'].includes(params.get('sort')) ? params.get('sort') : 'recent';
  pageSize.value = ['20', '50', '100'].includes(params.get('size')) ? params.get('size') : '20';

  function filteredProjects() {
    const normalize = value => String(value).normalize('NFKC').toLocaleLowerCase(window.I18N.locale());
    const query = normalize(search.value).trim();
    const terms = query ? query.split(/\s+/) : [];
    const direction = sort.value === 'oldest' ? 1 : -1;
    return state.projects.filter(project => {
      if (!query || normalize(project.id).includes(query)) return true;
      const name = normalize(project.name);
      return terms.every(term => name.includes(term));
    }).sort((a, b) => {
      const byName = collator.compare(a.name, b.name) || a.id.localeCompare(b.id);
      if (sort.value === 'name') return byName;
      return direction * ((Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0)) || byName;
    });
  }

  function syncDirectoryUrl() {
    const url = new URL(location.href);
    for (const [key, value] of Object.entries({
      q: search.value.trim(), sort: sort.value === 'recent' ? '' : sort.value,
      size: pageSize.value === '20' ? '' : pageSize.value, page: page === 1 ? '' : page,
    })) {
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    history.replaceState(null, '', url);
  }

  function render() {
    const projects = filteredProjects();
    const size = Number(pageSize.value);
    const pageCount = Math.max(1, Math.ceil(projects.length / size));
    page = Math.min(page, pageCount);
    const start = (page - 1) * size;
    const end = Math.min(start + size, projects.length);
    const empty = byId('projectEmpty');
    byId('projectTable').hidden = !projects.length;
    empty.hidden = !!projects.length;
    empty.textContent = t(state.projects.length ? 'index.noResults' : 'index.empty');
    byId('projectCount').textContent = projects.length
      ? t('index.range', { start: start + 1, end, count: projects.length, total: state.projects.length })
      : t('index.total', { total: state.projects.length });
    byId('projectPages').hidden = pageCount === 1;
    byId('projectPageNumber').textContent = t('index.pageNumber', { page, count: pageCount });
    byId('projectPrevious').disabled = page === 1;
    byId('projectNext').disabled = page === pageCount;
    list.innerHTML = projects.slice(start, end).map(project => {
      const active = project.id === state.projectId;
      const date = `<time datetime="${esc(project.createdAt)}">${esc(fmtDate(project.createdAt))}</time>`;
      return `
        <tr>
          <td>
            <div class="directory-project-name">
              <a dir="auto" data-open="${esc(project.id)}" href="${esc(window.SDDP.projectUrl(project.id))}">${esc(project.name)}</a>
              ${active ? `<span class="badge accent">${t('index.activeProject')}</span>` : ''}
            </div>
            <span class="directory-date-mobile">${date}</span>
          </td>
          <td class="directory-date">${date}</td>
          <td class="directory-action">
            <details class="directory-menu">
              <summary aria-label="${esc(t('index.projectActions', { name: project.name }))}" title="${esc(t('index.actions'))}">⋯</summary>
              <div class="directory-menu-panel">
                <small>${t('common.id')} <code>${esc(project.id)}</code></small>
                <button type="button" class="secondary" data-snapshot="${esc(project.id)}" data-name="${esc(project.name)}">${t('index.snapshot')}</button>
                <button type="button" class="danger" data-delete="${esc(project.id)}" data-name="${esc(project.name)}">${t('index.deleteProject')}</button>
              </div>
            </details>
          </td>
        </tr>`;
    }).join('');
    syncDirectoryUrl();
  }

  function revealProject(projectId) {
    if (!filteredProjects().some(project => project.id === projectId)) search.value = '';
    const index = filteredProjects().findIndex(project => project.id === projectId);
    page = index < 0 ? 1 : Math.floor(index / Number(pageSize.value)) + 1;
    render();
  }

  for (const [control, event] of [[search, 'input'], [sort, 'change'], [pageSize, 'change']]) {
    control.addEventListener(event, () => { page = 1; render(); });
  }
  function turnPage(direction, trigger, fallback) {
    page += direction;
    render();
    if (trigger.disabled) fallback.focus({ preventScroll: true });
    document.querySelector('.directory-toolbar').scrollIntoView({ block: 'nearest' });
  }
  const previous = byId('projectPrevious');
  const next = byId('projectNext');
  previous.addEventListener('click', () => turnPage(-1, previous, next));
  next.addEventListener('click', () => turnPage(1, next, previous));

  for (const [opener, dialog, message] of [
    ['openCreateProject', 'newProjectDialog', 'createProjectError'],
    ['openImportProject', 'importProjectDialog', 'importProjectMessage'],
    ['openDesignProject', 'new-project-design'],
  ]) {
    const panel = byId(dialog);
    byId(opener).addEventListener('click', () => {
      if (message) byId(message).textContent = '';
      panel.showModal();
    });
    panel.querySelector('[data-close-dialog]').addEventListener('click', () => panel.close());
  }

  document.addEventListener('click', event => {
    for (const menu of list.querySelectorAll('details[open]')) {
      if (!menu.contains(event.target)) menu.open = false;
    }
  });
  list.addEventListener('keydown', event => {
    const menu = event.target.closest('details[open]');
    if (event.key === 'Escape' && menu) {
      menu.open = false;
      menu.querySelector('summary').focus();
    }
  });
  list.addEventListener('click', async event => {
    const open = event.target.closest('[data-open]');
    if (open && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
      window.SDDP.setProject(open.dataset.open, { notify: false });
      return;
    }
    const remove = event.target.closest('[data-delete]');
    if (remove) {
      const name = remove.dataset.name;
      if (!window.confirm(t('index.confirmDelete', { name }))) return;
      remove.disabled = true;
      try {
        await window.SDDP.api(`/api/v1/projects/${encodeURIComponent(remove.dataset.delete)}`, { method: 'DELETE' });
        await window.SDDP.refreshProjects();
        render();
        search.focus();
        status(t('index.projectDeleted', { name }));
      } catch (error) {
        status(error.message, 'error');
      } finally {
        remove.disabled = false;
      }
      return;
    }
    const snapshot = event.target.closest('[data-snapshot]');
    if (!snapshot) return;
    snapshot.disabled = true;
    try {
      const filename = `${snapshot.dataset.name.replace(/[^A-Za-z0-9._-]+/g, '-')}-snapshot.json`;
      await window.SDDP.download(`/api/v1/projects/${encodeURIComponent(snapshot.dataset.snapshot)}/snapshot`, filename, { method: 'POST' });
      status(t('index.snapshotDownloaded'));
      const menu = snapshot.closest('details');
      menu.open = false;
      menu.querySelector('summary').focus();
    } catch (error) {
      status(error.message, 'error');
    } finally {
      snapshot.disabled = false;
    }
  });

  document.getElementById('createProject').addEventListener('submit', async event => {
    event.preventDefault();
    const input = document.getElementById('projectName');
    const name = input.value.trim();
    if (!name) return;
    const button = event.currentTarget.querySelector('[type="submit"]');
    const errorMessage = byId('createProjectError');
    button.disabled = true;
    errorMessage.textContent = '';
    try {
      const project = await window.SDDP.api('/api/v1/projects', { method: 'POST', body: { name } });
      await window.SDDP.refreshProjects();
      window.SDDP.setProject(project.id);
      input.value = '';
      byId('newProjectDialog').close();
      revealProject(project.id);
      status(t('index.projectCreated', { name: project.name }));
    } catch (error) {
      errorMessage.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });

  document.getElementById('importFile').addEventListener('change', async event => {
    const file = event.target.files?.[0];
    if (!file) return;
    const message = byId('importProjectMessage');
    event.target.disabled = true;
    try {
      message.textContent = t('index.importing');
      const snapshot = window.SDDP.parseJson(await file.text(), 'snapshot');
      const project = await window.SDDP.api('/api/v1/projects/import', { method: 'POST', body: snapshot });
      await window.SDDP.refreshProjects();
      window.SDDP.setProject(project.id);
      byId('importProjectDialog').close();
      revealProject(project.id);
      status(t('index.projectImported', { name: project.name }));
    } catch (error) {
      message.textContent = error.message;
    } finally {
      event.target.disabled = false;
      event.target.value = '';
    }
  });

  document.getElementById('refreshProjects').addEventListener('click', async () => {
    try {
      await window.SDDP.refreshProjects();
      render();
      status(t('index.refreshed'));
    } catch (error) {
      status(error.message, 'error');
    }
  });

  function bindProjectDesign() {
    const prompt=document.getElementById('project-design-prompt');
    const preview=document.getElementById('project-design-preview');
    const message=document.getElementById('project-design-status');
    const generate=prompt.querySelector('button');
    const route='/api/v1/project-designs';
    const post=(path,body)=>window.SDDP.api(route+path,{method:'POST',body});
    window.SDDP.api(route).then(provider=>{
      byId('openDesignProject').hidden=provider.mode==='DISABLED';
      document.getElementById('project-design-remote').hidden=provider.mode!=='REMOTE';
      prompt.elements.allowRemote.required=provider.mode==='REMOTE';
    }).catch(()=>{});

    prompt.addEventListener('submit',event=>{
      event.preventDefault();
      generatePreview('');
    });
    async function generatePreview(clarification) {
      if (generate.disabled || !prompt.reportValidity()) return;
      generate.disabled=true;
      preview.replaceChildren();
      message.textContent='';
      try {
        const proposal=await post('/preview',{prompt:prompt.elements.prompt.value,
          allowRemote:prompt.elements.allowRemote.checked,clarification});
        if (proposal.questions) {
          generate.disabled=false;
          window.SDDP.designFields.ask(preview,proposal.questions,clarification,generatePreview);
          return;
        }
        const form=document.createElement('form');
        form.className='form section-gap';
        const fields=document.createElement('fieldset');
        fields.className='form';
        function projectField(name,key,tag,limit) {
          const label=document.createElement('label');
          const field=document.createElement(tag);
          field.name=name;
          field.value=proposal[name];
          field.maxLength=limit;
          field.required=true;
          label.append(t(key),field);
          fields.append(label);
        }
        projectField('name','index.systemName','input',240);
        projectField('purpose','index.aiPurpose','textarea',2000);
        window.SDDP.designFields.showEvidence(fields,proposal.evidence,'project');
        const environmentLabel=document.createElement('label');
        const environment=document.createElement('select');
        for (const code of ['DEV','STAGE','PROD']) environment.add(new Option(code,code));
        environment.value=proposal.integration.environment ?? 'DEV';
        environment.required=true;
        environmentLabel.append(t('index.aiEnvironment'),environment);
        fields.append(environmentLabel);
        window.SDDP.designFields.append(fields,proposal.integration,false,proposal.evidence);
        const confirmation=document.createElement('input');
        confirmation.type='checkbox';
        confirmation.required=true;
        const label=document.createElement('label');
        label.className='inline';
        label.append(confirmation,t('index.aiConfirm'));
        const create=document.createElement('button');
        create.textContent=t('index.aiCreate');
        const discard=document.createElement('button');
        discard.type='button';
        discard.className='secondary';
        discard.textContent=t('index.aiDiscard');
        const actions=document.createElement('div');
        actions.className='button-row';
        actions.append(create,discard);
        fields.append(label,actions);
        form.append(fields);
        form.addEventListener('input',event=>{
          if (event.target!==confirmation) confirmation.checked=false;
        });
        discard.onclick=()=>{
          preview.replaceChildren();
          message.textContent='';
          generate.disabled=false;
          generate.focus();
        };
        form.onsubmit=async event=>{
          event.preventDefault();
          if (!confirmation.checked || fields.disabled) return;
          message.textContent='';
          try {
            const integration=window.SDDP.designFields.read(form);
            if (environment.value!=='DEV') integration.environment=environment.value;
            const name=form.elements.name.value, purpose=form.elements.purpose.value;
            fields.disabled=true;
            const created=await post('/confirm',{
              confirmed:true,russian:window.I18N.language==='ru',proposal:{name,purpose,integration},
            });
            window.SDDP.setProject(created.projectId,{notify:false});
            location.assign('/specifications.html?'+new URLSearchParams({
              projectId:created.projectId,specification:created.specificationId,
            }));
          } catch(error) {
            message.textContent=error.message;
            fields.disabled=false;
          }
        };
        preview.append(form);
        message.textContent=t('index.aiReview');
        form.elements.name.focus();
      } catch(error) {
        message.textContent=error.message;
        generate.disabled=false;
      }
    }
  }

  window.SDDP.onContextChange(render);
  window.SDDP.onReady(() => {
    render();
    bindProjectDesign();
  });
})();
