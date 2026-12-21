(() => {
  'use strict';
  const { state, esc, fmtDate, status } = window.SDDP;
  const { t } = window.I18N;

  const list = document.getElementById('projectList');
  const count = document.getElementById('projectCount');

  function openProject(projectId) {
    window.SDDP.setProject(projectId, { notify: false });
    location.href = window.SDDP.projectUrl(projectId);
  }

  function render() {
    count.textContent = String(state.projects.length);
    if (!state.projects.length) {
      list.innerHTML = `<div class="empty-state">${t('index.empty')}</div>`;
      return;
    }
    list.innerHTML = state.projects.map(project => {
      const active = project.id === state.projectId;
      return `
        <article class="project-card${active ? ' active' : ''}">
          <div>
            <h3>${esc(project.name)}</h3>
            <div class="project-meta">
              <span>${active ? `<span class="badge ok">${t('index.activeProject')}</span>` : `<span class="badge">${t('index.project')}</span>`}</span>
              <span>${t('common.id')}: <code>${esc(project.id)}</code></span>
              <span>${t('index.created')}: ${esc(fmtDate(project.createdAt))}</span>
            </div>
          </div>
          <div class="project-actions">
            <button type="button" data-open="${esc(project.id)}">${t('index.openProject')}</button>
            <button type="button" data-snapshot="${esc(project.id)}" data-name="${esc(project.name)}">${esc(t('index.snapshot'))}</button>
            <button type="button" class="danger" data-delete="${esc(project.id)}" data-name="${esc(project.name)}">${esc(t('index.deleteProject'))}</button>
          </div>
        </article>`;
    }).join('');
  }

  list.addEventListener('click', async event => {
    const open = event.target.closest('[data-open]');
    if (open) {
      openProject(open.dataset.open);
      return;
    }
    const remove = event.target.closest('[data-delete]');
    if (remove) {
      const name = remove.dataset.name;
      if (!window.confirm(t('index.confirmDelete', { name }))) return;
      try {
        await window.SDDP.api(`/api/v1/projects/${encodeURIComponent(remove.dataset.delete)}`, { method: 'DELETE' });
        await window.SDDP.refreshProjects();
        render();
        status(t('index.projectDeleted', { name }));
      } catch (error) {
        status(error.message, 'error');
      }
      return;
    }
    const snapshot = event.target.closest('[data-snapshot]');
    if (!snapshot) return;
    try {
      const filename = `${snapshot.dataset.name.replace(/[^A-Za-z0-9._-]+/g, '-')}-snapshot.json`;
      await window.SDDP.download(`/api/v1/projects/${encodeURIComponent(snapshot.dataset.snapshot)}/snapshot`, filename, { method: 'POST' });
      status(t('index.snapshotDownloaded'));
    } catch (error) {
      status(error.message, 'error');
    }
  });

  document.getElementById('createProject').addEventListener('submit', async event => {
    event.preventDefault();
    const input = document.getElementById('projectName');
    const name = input.value.trim();
    if (!name) return;
    try {
      const project = await window.SDDP.api('/api/v1/projects', { method: 'POST', body: { name } });
      await window.SDDP.refreshProjects();
      window.SDDP.setProject(project.id);
      input.value = '';
      render();
      status(t('index.projectCreated', { name: project.name }));
    } catch (error) {
      status(error.message, 'error');
    }
  });

  document.getElementById('importFile').addEventListener('change', async event => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      status(t('index.importing'));
      const snapshot = window.SDDP.parseJson(await file.text(), 'snapshot');
      const project = await window.SDDP.api('/api/v1/projects/import', { method: 'POST', body: snapshot });
      await window.SDDP.refreshProjects();
      window.SDDP.setProject(project.id);
      render();
      status(t('index.projectImported', { name: project.name }));
    } catch (error) {
      status(error.message, 'error');
    } finally {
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
    const section=document.getElementById('new-project-design');
    const prompt=document.getElementById('project-design-prompt');
    const preview=document.getElementById('project-design-preview');
    const message=document.getElementById('project-design-status');
    const generate=prompt.querySelector('button');
    const route='/api/v1/project-designs';
    const post=(path,body)=>window.SDDP.api(route+path,{method:'POST',body});
    window.SDDP.api(route).then(provider=>{
      section.hidden=provider.mode==='DISABLED';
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
