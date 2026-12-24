(() => {
  const { projectBase, projectUrl, requireProject, onReady, onContextChange } = window.SDDP;
  let rich = false, editors = [], compared = null;
  const $ = id => document.getElementById(id);
  const tr = (en, ru) => window.I18N.language === 'ru' ? ru : en;
  const feedback = message => $('feedback').textContent = message;
  const failed = tr('Request failed. Export local edits before reloading.', 'Ошибка запроса. Перед перезагрузкой выгрузите локальные изменения.');
  const saved = tr('Saved', 'Сохранено');
  let baseDocument;
  let healthReport;
  let aiRequest;
  let prepareAiFix;
  let accessLost = false;
  let liveEditor = null;
  let base, spec, etag, timer, dirty = false, saving = false, loading = false;
  const endpoint = () => base + '/' + spec.id;
  const confirmDiscard = () => !dirty || confirm(tr('Discard unsaved edits?', 'Отменить несохранённые изменения?'));

  const tabs = ['specification-tab','architecture','contracts-tab','changes-tab','reviews-tab'].map($);
  function showTab(tab) {
    for (const candidate of tabs) {
      candidate.setAttribute('aria-selected',String(candidate===tab));
      candidate.tabIndex = candidate===tab ? 0 : -1;
      $(candidate.getAttribute('aria-controls')).hidden = candidate!==tab;
    }
    if (tab.id==='architecture' && !$('graph').hidden)
      window.dispatchEvent(new CustomEvent('sddp:graph-fit-view'));
    if (tab.id==='contracts-tab') renderReferences($('contracts-panel'),true);
    if (tab.id==='changes-tab') renderReferences($('changes-panel'),false);
    if (tab.id==='reviews-tab') loadReviews().catch(e=>feedback(e.message));
  }
  function renderReferences(panel, contracts) {
    panel.replaceChildren();
    const cards = contracts
      ? [...$('fields').querySelectorAll('details')].filter(item=>item.querySelector('summary')?.textContent.startsWith('/openapi'))
      : [...$('differences').querySelectorAll('[data-change-summary]')];
    if (!cards.length) panel.textContent = contracts
      ? tr('Open an OpenAPI block in Rich view to inspect its contract.','Откройте блок OpenAPI в визуальном режиме, чтобы просмотреть контракт.')
      : tr('Compare a baseline in Architecture to see changes.','Сравните базу во вкладке «Архитектура», чтобы увидеть изменения.');
    for (const card of cards) {
      if (contracts) {
        const button = document.createElement('button');
        button.textContent = card.querySelector('summary').textContent;
        button.onclick = () => { showTab(tabs[0]); card.open = true; card.querySelector('summary').focus(); };
        panel.append(button);
      } else panel.append(card.cloneNode(true));
    }
  }
  tabs.forEach(tab=>{
    tab.onclick = () => showTab(tab);
    tab.onkeydown = event => {
      const direction = {ArrowLeft:-1,ArrowRight:1};
      const visible=tabs.filter(item=>!item.hidden);
      const index=visible.indexOf(tab);
      const next = event.key==='Home' ? visible[0] : event.key==='End' ? visible.at(-1)
        : direction[event.key] ? visible[(index+direction[event.key]+visible.length)%visible.length] : null;
      if (next) { event.preventDefault(); showTab(next); next.focus(); }
    };
  });
  showTab(tabs[0]);

  async function loadReviews(selected) {
    if (!spec || $('reviews-tab').hidden) return;
    const active=spec;
    const panel=$('reviews-panel');
    const route=projectBase()+'/rfc-reviews';
    const reviews=await (await request(route+'?specification='+active.id)).json();
    const linkedReview=new URLSearchParams(location.search).get('review');
    if (spec!==active || accessLost) return;
    const revisionReviews=reviews.filter(review=>review.revision===active.version);
    $('document-status').textContent=revisionReviews.find(review=>review.status==='APPROVED')?.status ??
      revisionReviews[0]?.status ?? 'DRAFT';
    panel.replaceChildren();
    const note=document.createElement('p');
    note.textContent=tr('Select a baseline in Architecture before submitting for review.',
      'Перед отправкой на согласование выберите базу во вкладке «Архитектура».');
    panel.append(note);
    const field=document.createElement('select');
    field.setAttribute('aria-label',tr('Review','Согласование'));
    for (const review of reviews)
      field.add(new Option('v'+review.revision+' · '+review.environment+' · '+review.status,review.id));
    if (reviews.some(review=>review.id===(selected ?? linkedReview))) field.value=selected ?? linkedReview;
    const details=document.createElement('div');
    const send=(url,body,headers={})=>request(url,{method:'POST',
      headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
    const submit=document.createElement('button');
    submit.textContent=tr('Submit for review','Отправить на согласование');
    submit.disabled=!!compared;
    submit.onclick=async ()=>{
      if (spec!==active || accessLost || dirty || saving || liveEditor || !$('baselines').value) {
        feedback(tr('Save the RFC and select a baseline first.','Сохраните RFC и выберите базу.'));
        return;
      }
      submit.disabled=true;
      try {
        const result=await (await send(route,{specification:spec.id,revision:spec.version,
          changeSet:$('baselines').value,environment:window.SDDP.state.environment})).json();
        await loadReviews(result.id);
      } catch(e) { feedback(e.message); submit.disabled=false; }
    };
    const render=async ()=>{
      const id=field.value;
      details.replaceChildren();
      if (!id) return;
      const result=await (await request(route+'/'+id)).json();
      if (spec!==active || id!==field.value || !panel.contains(details)) return;
      const status=document.createElement('p');
      status.textContent=result.applied_at ? 'APPLIED' : result.status;
      details.append(status);
      const candidate=document.createElement('code');
      candidate.textContent=result.candidate_hash;
      details.append(candidate);
      const list=document.createElement('ul');
      for (const vote of result.decisions) {
        const item=document.createElement('li');
        item.textContent=vote.reviewer_role+' · '+vote.actor+' · '+vote.reason;
        list.append(item);
      }
      details.append(list);
      for (const exception of result.exceptions ?? []) {
        const note=document.createElement('p');
        note.textContent=tr('Recorded exception','Зафиксированное исключение')+' · '+exception.code+
          ' · '+exception.actor+' · '+exception.reason;
        details.append(note);
      }
      if (result.status==='IN_REVIEW') {
        const remaining=['ANALYST','TECH_LEAD'].filter(role=>!result.decisions.some(vote=>vote.reviewer_role===role && vote.accepted));
        const pending=document.createElement('p');
        pending.textContent=tr('Pending approvals','Ожидаются согласования')+' · '+remaining.map(role=>
          role==='ANALYST' ? tr('Analyst','Аналитик') : tr('Tech lead','Техлид')).join(', ');
        details.append(pending);
        request(projectBase()+'/change-sets/'+result.change_set_id+'/health/runs').then(response=>response.json()).then(runs=>{
          if (spec!==active || id!==field.value || !panel.contains(details)) return;
          const current=runs.find(report=>report.candidate===result.candidate_hash && report.policyVersion===result.policy_version);
          const findings=(current?.findings ?? []).map(item=>item.finding)
            .filter(finding=>finding.severity!=='ERROR' && finding.status!=='PASSED');
          if (!findings.length) return;
          const selector=document.createElement('select');
          selector.setAttribute('aria-label',tr('Finding to record','Замечание для исключения'));
          findings.forEach((finding,index)=>selector.add(new Option(finding.code+' · '+finding.source,index)));
          const reason=document.createElement('input');
          reason.setAttribute('aria-label',tr('Exception reason','Причина исключения'));
          reason.maxLength=2000;
          const record=document.createElement('button');
          record.textContent=tr('Record exception','Зафиксировать исключение');
          record.onclick=async ()=>{
            if (!reason.value.trim()) return;
            record.disabled=true;
            const finding=findings[selector.value];
            try { await send(route+'/'+id+'/exceptions',{code:finding.code,source:finding.source,reason:reason.value}); await loadReviews(id); }
            catch(e) { feedback(e.message); record.disabled=false; }
          };
          details.append(selector,reason,record);
        }).catch(()=>{});
        request(projectBase()+'/change-sets/'+result.change_set_id+'/impact').then(response=>response.json()).then(impact=>{
          if (spec!==active || id!==field.value || !panel.contains(details)) return;
          const owners=new Map([...(result.recommended_owners ?? []),
            ...impact.filter(item=>item.environment===result.environment).flatMap(item=>item.owners ?? [])]
            .map(owner=>[owner.service_id,owner]));
          if (!owners.size) return;
          const recommended=document.createElement('p');
          recommended.textContent=tr('Suggested reviewers','Рекомендуемые согласующие')+' · ';
          for (const [index,owner] of [...owners.values()].entries()) {
            if (index) recommended.append(', ');
            if (!owner.url) { recommended.append(owner.name); continue; }
            const link=document.createElement('a');
            link.href=owner.url;
            link.textContent=owner.name;
            recommended.append(link);
          }
          pending.after(recommended);
        }).catch(()=>{});
        const role=document.createElement('select');
        role.setAttribute('aria-label',tr('Reviewer role','Роль согласующего'));
        role.add(new Option(tr('Analyst','Аналитик'),'ANALYST'));
        role.add(new Option(tr('Tech lead','Техлид'),'TECH_LEAD'));
        const reason=document.createElement('textarea');
        reason.setAttribute('aria-label',tr('Decision reason','Причина решения'));
        reason.maxLength=2000;
        details.append(role,reason);
        for (const accepted of [true,false]) {
          const button=document.createElement('button');
          button.textContent=accepted ? tr('Approve candidate','Утвердить кандидата') : tr('Request changes','Запросить изменения');
          button.onclick=async ()=>{
            if (!reason.value.trim() || spec!==active || accessLost) return;
            button.disabled=true;
            try {
              await send(route+'/'+id+'/decisions',{role:role.value,accepted,reason:reason.value});
              await loadReviews(id);
            } catch(e) { feedback(e.message); button.disabled=false; }
          };
          details.append(button);
        }
      } else if (result.status==='APPROVED' && !result.applied_at) {
        const apply=document.createElement('button');
        apply.textContent=tr('Apply approved changes','Применить утверждённые изменения');
        apply.onclick=async ()=>{
          if (spec!==active || accessLost) return;
          const protectedTarget=window.SDDP.isProtectedEnvironment(result.environment);
          if (protectedTarget && !confirm(tr('Apply to protected environment? ','Применить в защищённом окружении? ')+result.environment))
            return;
          apply.disabled=true;
          try {
            await send(route+'/'+id+'/apply',{},protectedTarget ? {'X-SDDP-Confirm-Protected':'true'} : {});
            await loadReviews(id);
          } catch(e) { feedback(e.message); apply.disabled=false; }
        };
        details.append(apply);
      } else if (result.applied_at) {
        const preview=document.createElement('button');
        preview.textContent=tr('Preview delivery files','Посмотреть файлы поставки');
        preview.onclick=async ()=>{
          try {
            const delivery=await (await request(route+'/'+id+'/delivery-preview')).json();
            if (!details.contains(preview) || id!==field.value) return;
            details.querySelector('[data-delivery-preview]')?.remove();
            const files=document.createElement('div');
            files.dataset.deliveryPreview='';
            for (const file of delivery.files) {
              const entry=document.createElement('details');
              const name=document.createElement('summary');
              name.textContent=file.path;
              const content=document.createElement('pre');
              content.textContent=file.content;
              entry.append(name,content);
              files.append(entry);
            }
            details.append(files);
          } catch(e) { feedback(e.message); }
        };
        details.append(preview);
        const panel=document.createElement('section');
        details.append(panel);
        renderDelivery(route+'/'+id+'/delivery',panel).catch(e=>feedback(e.message));
      }
    };
    field.onchange=()=>render().catch(e=>feedback(e.message));
    panel.append(submit,field,details);
    await render();
  }

  async function renderDelivery(route,panel) {
    const data=await (await request(route)).json();
    if (!panel.isConnected || accessLost) return;
    panel.replaceChildren();
    if (!data.available && !data.plan) return;
    const heading=document.createElement('h3');
    heading.textContent=tr('Delivery plan','План поставки');
    panel.append(heading);
    const post=path=>body=>request(route+path,{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const run=async (button,call)=>{
      button.disabled=true;
      try { await call(); await renderDelivery(route,panel); }
      catch(e) { feedback(e.message); button.disabled=false; }
    };
    if (!data.plan?.confirmed_at && data.available) {
      const tasks=document.createElement('textarea');
      tasks.setAttribute('aria-label',tr('Task titles, one per line','Названия задач, по одному на строку'));
      tasks.placeholder='REQ-001 | '+tr('Implement change','Реализовать изменение');
      const prepare=document.createElement('button');
      const publishGitLab=document.createElement('input');
      publishGitLab.type='checkbox';
      publishGitLab.checked=data.plan?.payload.publishGitLab ?? true;
      const gitLabLabel=document.createElement('label');
      const publishLabel=data.gitProvider==='GITHUB'
        ? tr('Create GitHub pull request','Создать Pull Request в GitHub')
        : tr('Create GitLab merge request','Создать Merge Request в GitLab');
      gitLabLabel.append(publishGitLab,' '+publishLabel);
      prepare.textContent=tr('Prepare delivery plan','Подготовить план поставки');
      prepare.onclick=()=>run(prepare,()=>{
        const items=tasks.value.split('\n').map(line=>line.trim()).filter(Boolean).map(line=>{
          const parts=line.split('|');
          return parts.length>1 ? {requirement:parts.shift().trim(),summary:parts.join('|').trim()} : {summary:line};
        });
        if (!publishGitLab.checked && !items.length) throw Error(tr('Select a delivery action','Выберите действие поставки'));
        return post('/plans')({publishGitLab:publishGitLab.checked,tasks:items});
      });
      panel.append(gitLabLabel,tasks,prepare);
    }
    if (!data.plan) return;
    const plan=data.plan;
    const destination=plan.payload.destination;
    const description=document.createElement('p');
    const destinations=[];
    if (plan.payload.publishGitLab !== false)
      destinations.push(destination.gitlab+' · '+destination.repository+' · '+destination.branch+' @ '+destination.baseSha);
    if (plan.payload.tasks.length) destinations.push(destination.youtrack+' · '+destination.issueProject);
    description.textContent=destinations.join(' · ');
    panel.append(description);
    for (const file of plan.payload.files) {
      const details=document.createElement('details');
      const summary=document.createElement('summary');
      summary.textContent=file.path;
      const diff=document.createElement('pre');
      const lines=file.content.replace(/\n$/,'').split('\n');
      const before=file.before === undefined ? [] : file.before.replace(/\n$/,'').split('\n');
      diff.textContent=['--- '+(before.length ? 'a/'+file.path : '/dev/null'),'+++ b/'+file.path,
        '@@ -'+(before.length ? '1,'+before.length : '0,0')+' +1,'+lines.length+' @@',
        ...before.map(line=>'-'+line),...lines.map(line=>'+'+line)].join('\n');
      details.append(summary,diff);
      panel.append(details);
    }
    const tasks=document.createElement('ul');
    for (const task of plan.payload.tasks) {
      const item=document.createElement('li');
      item.textContent=(task.requirement ? task.requirement+' · ' : '')+task.summary;
      tasks.append(item);
    }
    panel.append(tasks);
    if (!plan.confirmed_at && data.available) {
      const confirm=document.createElement('button');
      confirm.textContent=tr('Confirm this delivery plan','Подтвердить этот план поставки');
      confirm.onclick=()=>{
        if (window.confirm(tr('Confirm the displayed files, tasks and destinations?',
          'Подтвердить указанные файлы, задачи и получателей?')))
          run(confirm,()=>post('/plans/'+plan.id+'/confirm')({digest:plan.digest}));
      };
      panel.append(confirm);
    }
    for (const action of data.actions ?? []) {
      const row=document.createElement('div');
      row.className='button-row';
      row.append(action.kind+' · '+(action.payload.summary || action.payload.title)+' · '+action.status);
      if (action.external_url?.startsWith('https://')) {
        const link=document.createElement('a');
        link.href=action.external_url;
        link.textContent=tr('Open result','Открыть результат');
        row.append(link);
      }
      if (action.diagnostic) row.append(action.diagnostic);
      if (data.available && !['SUCCEEDED','SKIPPED'].includes(action.status)) {
        const button=document.createElement('button');
        button.textContent=['UNKNOWN','RUNNING'].includes(action.status)
          ? tr('Reconcile','Сверить результат') : tr('Run delivery action','Выполнить действие');
        button.onclick=()=>run(button,()=>post('/plans/'+plan.id+'/actions/'+action.action_no+'/run')({}));
        row.append(button);
      }
      if (data.canSkip && action.status==='PENDING' && action.attempts===0) {
        const skip=document.createElement('button');
        skip.textContent=tr('Skip action','Пропустить действие');
        skip.onclick=()=>{
          const reason=prompt(tr('Why should this action be skipped?','Почему это действие нужно пропустить?'));
          if (reason?.trim()) run(skip,()=>post('/plans/'+plan.id+'/actions/'+action.action_no+'/skip')({reason}));
        };
        row.append(skip);
      }
      panel.append(row);
    }
    if (plan.confirmed_at) {
      const pack=document.createElement('a');
      pack.href=route+'/plans/'+plan.id+'/package';
      pack.textContent=tr('Download development package','Скачать пакет разработки');
      panel.append(pack);
      if (data.canBuild && plan.payload.build) {
        const build=document.createElement('a');
        build.href=route+'/plans/'+plan.id+'/build';
        build.textContent=tr('Download pinned Java build','Скачать закреплённую Java-сборку');
        panel.append(build);
      }
      const matrix=await (await request(route+'/matrix')).json();
      const trace=matrix.delivery;
      if (!panel.isConnected || accessLost) return;
      const list=document.createElement('ul');
      const details=document.createElement('details');
      const title=document.createElement('summary');
      title.textContent=tr('Requirement traceability','Трассировка требований');
      details.append(title,list);
      const mr=trace.find(entry=>entry.kind==='GITLAB' && entry.external_url?.startsWith('https://'));
      for (const entry of trace.filter(entry=>entry.requirement)) {
        const row=document.createElement('li');
        row.append(entry.requirement+' → '+entry.summary+' · '+entry.status);
        if (entry.external_url?.startsWith('https://')) {
          const link=document.createElement('a');
          link.href=entry.external_url;
          link.textContent=tr('Open task','Открыть задачу');
          row.append(' ',link);
        }
        if (mr) {
          const link=document.createElement('a');
          link.href=mr.external_url;
          link.textContent=tr('MR for this plan','MR этого плана');
          row.append(' · ',link);
        }
        list.append(row);
      }
      for (const [requirement,references] of Object.entries(matrix.requirements)) {
        const row=document.createElement('li');
        row.textContent=requirement+' · '+(references.length
          ? references.map(item=>item.kind+' '+item.status+' '+item.resolvedObject).join(', ')
          : tr('No reviewed architecture reference','Нет архитектурной ссылки в утверждённой редакции'));
        if (!trace.some(entry=>entry.requirement===requirement))
          row.append(' · '+tr('No delivery task','Нет задачи поставки'));
        for (const ci of data.ci ?? []) for (const check of ci.result.checks ?? []) {
          if (check.requirement!==requirement || !check.url.startsWith('https://')) continue;
          const test=document.createElement('a');
          test.href=check.url;
          test.textContent=check.name+' · '+(check.passed ? 'PASSED' : 'FAILED')+' · CI '+ci.run_id;
          row.append(' · ',test);
        }
        for (const release of data.releases ?? []) {
          if (!release.requirements.includes(requirement)) continue;
          const version=document.createElement('a');
          version.href=release.releaseUrl;
          version.textContent=release.version;
          const deployment=document.createElement('a');
          deployment.href=release.deploymentUrl;
          deployment.textContent=release.environment+' · '+release.status;
          row.append(' · ',version,' → ',deployment);
        }
        list.append(row);
      }
      if (matrix.unexplainedOperations.length) {
        const item=document.createElement('li');
        item.textContent=tr('Operations without a requirement link','Операции без ссылки на требование')+
          ' · '+matrix.unexplainedOperations.map(entry=>entry.operation+' '+entry.object_id).join(', ');
        list.append(item);
      }
      if (list.childElementCount) panel.append(details);
      for (const ci of data.ci ?? []) {
        const item=document.createElement('p');
        item.textContent='CI '+ci.run_id+' · '+ci.result.tests+' · '+ci.result.contract+
          (ci.result.paths?.length ? ' · '+ci.result.paths.join(', ') : '');
        panel.append(item);
      }
    }
  }

  async function request(url, options) {
    const response = await window.SDDP.sessionFetch(url, options);
    if (!response.ok) throw Error(await window.SDDP.errorMessage(response));
    return response;
  }

  async function save() {
    if (!dirty || saving || loading || accessLost) return;
    saving = true;
    const body = JSON.stringify(spec.document);
    try {
      const result = await window.SDDP.sessionFetch(endpoint(), {
        method:'PATCH', body, headers:{'Content-Type':'application/json','If-Match':etag}
      });
      if (result.status===401 || result.status===403) {
        stopEditing();
        return;
      }
      if (result.status === 412) {
        const fresh = await request(endpoint());
        const latest = await fresh.json();
        renderComparison(latest);
        feedback(tr('Conflict. Compare and export before reloading.', 'Конфликт. Сравните и выгрузите текст до перезагрузки.'));
        offerMerge(latest,fresh.headers.get('etag'));
        return;
      }
      if (!result.ok) throw Error();
      const next = await result.json();
      etag = result.headers.get('etag');
      spec.version = next.version;
      $('document-status').textContent = next.status;
      healthReport = undefined;
      placeDiagnostics();
      baseDocument = structuredClone(next.document);
      $('versions').prepend(new Option('v' + next.version, next.version, true, true));
      dirty = body !== JSON.stringify(spec.document);
      if (dirty) schedule();
      else feedback(saved);
    } catch { feedback(failed); }
    finally { saving = false; }
  }

  function stopEditing() {
    accessLost = true;
    clearTimeout(timer);
    $('fields').inert = true;
    $('architecture-panel').inert = true;
    $('submit').disabled = true;
    const form = $('requirement-link');
    if (form) form.inert = true;
    feedback(tr('Access ended. Export unsaved text or sign in again.',
      'Доступ завершён. Выгрузите несохранённый текст или войдите снова.'));
  }

  async function synchronize() {
    if (!spec || loading || saving || accessLost || liveEditor) return;
    const current = spec;
    const startTag = etag;
    try {
      const response = await window.SDDP.sessionFetch(endpoint(),{headers:{'If-None-Match':startTag}});
      if (spec!==current || etag!==startTag || saving || loading || accessLost) return;
      if (response.status===401 || response.status===403) { stopEditing(); return; }
      if (!response.ok || response.headers.get('etag')===startTag || dirty || compared) return;
      const latest = await response.json();
      if (spec!==current || etag!==startTag || saving || loading || accessLost || dirty || compared) return;
      spec = latest;
      healthReport = undefined;
      baseDocument = structuredClone(latest.document);
      etag = response.headers.get('etag');
      $('versions').prepend(new Option('v'+latest.version,latest.version,true,true));
      draw();
      feedback(tr('Updated from another session','Получена редакция другого сеанса'));
    } catch { /* Retry on the next poll and retain local edits. */ }
  }
  async function syncLoop() {
    await synchronize();
    if (!accessLost) setTimeout(syncLoop,1500);
  }
  setTimeout(syncLoop,1500);

  function offerMerge(latest, nextTag) {
    const active = spec;
    const original = baseDocument;
    const sameStructure = (a,b) => a.blocks.length===b.blocks.length &&
      a.blocks.every((block,index)=>block.id===b.blocks[index].id);
    if (!sameStructure(original,latest.document) || !sameStructure(original,spec.document)) return;
    const merge = document.createElement('button');
    merge.textContent = tr('Merge independent block edits','Объединить независимые правки блоков');
    merge.onclick = () => {
      if (spec!==active || saving || loading || !sameStructure(original,spec.document)) return;
      const merged = structuredClone(latest.document);
      const conflicts = [];
      for (const [i,block] of original.blocks.entries()) {
        const local = spec.document.blocks[i].markdown;
        const remote = latest.document.blocks[i].markdown;
        if (local!==block.markdown && remote!==block.markdown && local!==remote) {
          const text = rich ? null : window.SpecEditor?.mergeMarkdown(block.markdown,local,remote);
          if (typeof text==='string') {
            merged.blocks[i].markdown = text;
            continue;
          }
          conflicts.push({index:i,local,remote});
          continue;
        }
        if (local!==block.markdown) merged.blocks[i].markdown = local;
      }
      const apply = () => {
        spec.document = merged;
        baseDocument = structuredClone(latest.document);
        etag = nextTag;
        draw();
        schedule();
      };
      if (!conflicts.length) return apply();
      const unmerged = JSON.stringify(spec.document);
      feedback(tr('Both sessions changed the same block. Compare the edits before saving.',
        'Оба сеанса изменили один блок. Сравните правки перед сохранением.'));
      const panel = document.createElement('div');
      const confirmMerge = document.createElement('button');
      confirmMerge.textContent=tr('Save resolved edits','Сохранить разрешённые правки');
      confirmMerge.disabled=true;
      confirmMerge.onclick=()=>{
        if (spec===active && !saving && !loading && JSON.stringify(spec.document)===unmerged) apply();
      };
      for (const {index,local,remote} of conflicts) {
        const label=document.createElement('label');
        label.textContent=tr('Resolve block ','Разрешить правки блока ')+(index+1);
        const choice=document.createElement('select');
        choice.add(new Option(tr('Choose a version','Выберите версию'),''));
        choice.add(new Option(tr('Keep local text','Оставить локальный текст'),'local'));
        choice.add(new Option(tr('Keep saved text','Оставить сохранённый текст'),'remote'));
        choice.onchange=()=>{
          merged.blocks[index].markdown=choice.value==='local' ? local : remote;
          confirmMerge.disabled=[...panel.querySelectorAll('select')].some(item=>!item.value);
        };
        label.append(choice);
        panel.append(label);
      }
      panel.append(confirmMerge);
      $('feedback').append(panel);
    };
    $('feedback').append(' ',merge);
  }

  function schedule() {
    dirty = true;
    feedback(tr('Unsaved edits', 'Есть изменения'));
    clearTimeout(timer);
    timer = setTimeout(save, 900);
  }

  function renderComparison(other) {
    $('fields').querySelectorAll('.comparison').forEach(node => node.remove());
    spec.document.blocks.forEach((block, index) => {
      const compare = other.document.blocks.find(b => b.id === block.id);
      if (compare && compare.markdown !== block.markdown) {
        const pre = document.createElement('pre');
        pre.className = 'comparison';
        pre.textContent = 'v' + other.version + '\n' + compare.markdown;
        $('fields').children[index].append(pre);
      }
    });
  }

  function draw() {
    editors.forEach(e=>e.destroy());
    editors = [];
    $('mode').textContent = rich ? 'Markdown' : tr('Rich view','Визуальный режим');
    $('notice').textContent = '';
    $('fields').replaceChildren(...spec.document.blocks.map((block, index) => {
      const wrapper = document.createElement('div');
      wrapper.dataset.blockId=block.id;
      const name = tr('Block ','Блок ') + (index + 1);
      const reference = block.markdown.trim().match(
        /^\/(service|openapi|architecture|mapping) ([0-9a-f-]{36}) ([0-9a-f-]{36}) ([A-Za-z0-9][A-Za-z0-9._-]{0,79})$/i);
      if (rich && reference) {
        const [,kind,baseline,object,requirement] = reference;
        const card = document.createElement('details');
        const title = document.createElement('summary');
        title.textContent = '/'+kind+' · '+requirement;
        const data = document.createElement('pre');
        card.append(title,data);
        wrapper.append(card);
        const query = new URLSearchParams({kind,object});
        card.addEventListener('toggle',async ()=>{
          if (!card.open || data.textContent) return;
          try {
            const value = await (await request(endpoint()+'/architecture-blocks/'+baseline+'?'+query)).json();
            data.textContent = JSON.stringify(value,null,2);
          } catch (e) { data.textContent = e.message; }
        });
        return wrapper;
      }
      if (rich) {
        const host = document.createElement('div');
        wrapper.append(host);
        let editor;
        try {
          editor = SpecEditor.mount(host, block.markdown, name, !!compared, value => {
            block.markdown = value;
            schedule();
          });
        } catch { /* Preserve original text in the Markdown fallback. */ }
        if (editor) {
          editors.push(editor);
          if (editor.normalized.trim() !== block.markdown.trim()) {
            $('notice').textContent = tr('Editing may normalize Markdown formatting. Use Markdown to preserve it.',
              'Визуальная правка может изменить форматирование. Для точного сохранения используйте Markdown.');
            const preview = document.createElement('details');
            const summary = document.createElement('summary');
            summary.textContent = tr('Compare Markdown formatting before editing', 'Сравнить форматирование Markdown до правки');
            preview.append(summary);
            for (const [heading, text] of [
              [tr('Saved Markdown', 'Сохранённый Markdown'), block.markdown],
              [tr('Markdown from the visual editor', 'Markdown визуального редактора'), editor.normalized]
            ]) {
              const label = document.createElement('p');
              label.textContent = heading;
              const content = document.createElement('pre');
              content.textContent = text;
              preview.append(label, content);
            }
            wrapper.prepend(preview);
          }
          return wrapper;
        }
        host.remove();
        wrapper.textContent = tr('Unsupported markup. Edit as Markdown.', 'Неподдерживаемая разметка. Используйте Markdown.');
      }
      const label = document.createElement('label');
      label.textContent = 'Markdown · ' + (index + 1);
      const area = document.createElement('textarea');
      area.value = block.markdown;
      area.readOnly = !!compared;
      area.addEventListener('input', () => { block.markdown = area.value; schedule(); });
      label.append(area);
      wrapper.append(label);
      return wrapper;
    }));
    if (compared) renderComparison(compared);
    placeDiagnostics();
  }

  function placeDiagnostics() {
    $('fields').querySelectorAll('[data-health-note]').forEach(note=>note.remove());
    for (const entry of healthReport?.findings ?? []) {
      for (const id of entry.blocks) {
        const block=[...$('fields').children].find(element=>element.dataset.blockId===id);
        if (!block) continue;
        const note=document.createElement('p');
        note.className='hint';
        note.dataset.healthNote='';
        note.textContent=entry.finding.severity+' · '+entry.finding.code+' · '+entry.finding.source;
        block.prepend(note);
      }
    }
  }

  async function loadAiTools() {
    const active=spec;
    prepareAiFix=undefined;
    const result=await (await request(base+'/ai-skills')).json();
    if (spec!==active || compared) return;
    $('ai-tools').hidden=false;
    const {provider,skills}=result;
    $('ai-destination').textContent=provider.mode==='DISABLED'
      ? tr('AI is disabled.','AI выключен.')
      : provider.mode+' · '+provider.destination+' · '+provider.model;
    if (result.contextFilter==='KNOWN_SECRET_PATTERNS_AND_EMAIL') {
      const notice=document.createElement('p');
      notice.textContent=tr('Known credential patterns and email addresses are redacted. Review the saved block before sending.',
        'Типовые шаблоны учётных данных и email скрываются. Проверьте сохранённый блок перед отправкой.');
      $('ai-destination').append(notice);
    }
    const sourceControls=document.createElement('div');
    let verifiedSource;
    const includeSource=document.createElement('input');
    includeSource.type='checkbox';
    includeSource.disabled=true;
    if (result.mcpSource) {
      sourceControls.className='button-row';
      const commit=document.createElement('input');
      commit.setAttribute('aria-label',tr('Commit SHA','SHA коммита'));
      commit.placeholder=tr('Commit SHA','SHA коммита');
      commit.maxLength=40;
      const path=document.createElement('input');
      path.setAttribute('aria-label',tr('Repository file','Файл репозитория'));
      path.placeholder=tr('Repository file','Файл репозитория');
      path.maxLength=240;
      const read=document.createElement('button');
      read.textContent=tr('Read MCP source','Прочитать источник MCP');
      const includeLabel=document.createElement('label');
      includeLabel.append(includeSource,tr(' Include verified source in the AI request',' Добавить проверенный источник в запрос AI'));
      const invalidateSource=()=>{
        verifiedSource=undefined;
        includeSource.checked=false;
        includeSource.disabled=true;
      };
      commit.oninput=path.oninput=invalidateSource;
      read.onclick=async ()=>{
        read.disabled=true;
        invalidateSource();
        const selectedSource={commit:commit.value,path:path.value};
        try {
          const value=await (await request(endpoint()+'/mcp-source',{method:'POST',
            headers:{'Content-Type':'application/json'},body:JSON.stringify(selectedSource)
          })).json();
          if (spec!==active || accessLost || selectedSource.commit!==commit.value || selectedSource.path!==path.value) return;
          verifiedSource={commit:value.commit,path:value.path};
          includeSource.disabled=false;
          const reference=document.createElement('p');
          reference.textContent=value.repository+' · '+value.commit+' · '+value.path;
          const text=document.createElement('pre');
          text.textContent=value.text;
          $('ai-preview').replaceChildren(reference,text);
        } catch(e) { feedback(e.message); }
        finally { read.disabled=false; }
      };
      sourceControls.append(commit,path,read);
      if (provider.mode!=='DISABLED') sourceControls.append(includeLabel);
    }
    if (provider.mode==='DISABLED') {
      $('ai-form').replaceChildren(sourceControls);
      return;
    }
    const blocks=document.createElement('select');
    blocks.setAttribute('aria-label',tr('Block for AI','Блок для AI'));
    for (const [index,block] of spec.document.blocks.entries())
      blocks.add(new Option(tr('Block ','Блок ')+(index+1),block.id));
    const skill=document.createElement('select');
    skill.setAttribute('aria-label',tr('AI skill version','Версия навыка AI'));
    skills.forEach((value,index)=>skill.add(new Option(value.title+' · v'+value.version+
      (value.projectOverride ? ' · '+tr('project override','настройка проекта') : ''),index)));
    const run=document.createElement('button');
    run.textContent=provider.mode==='REMOTE'
      ? tr('Send this block to remote AI','Отправить этот блок внешнему AI')
      : tr('Generate proposal','Получить предложение');
    let diagnostic;
    prepareAiFix=(block, finding)=>{
      if (spec!==active || ![...blocks.options].some(option=>option.value===block)) return;
      diagnostic=finding;
      blocks.value=block;
      $('ai-tools').open=true;
      run.focus();
      feedback(tr('Review the selected block and run the skill to draft a fix.',
        'Проверьте выбранный блок и запустите навык для черновика исправления.'));
    };
    blocks.onchange=()=>{ diagnostic=undefined; };
    run.onclick=async ()=>{
      if (spec!==active || dirty || saving || accessLost) return feedback(tr('Save the RFC before requesting AI.','Сохраните RFC перед запросом к AI.'));
      const selected=skills[Number(skill.value)];
      const block=blocks.value;
      const revision=spec.version;
      const source=baseDocument.blocks.find(item=>item.id===block)?.markdown;
      run.disabled=true;
      const preview=$('ai-preview');
      preview.replaceChildren();
      const abort=new AbortController();
      aiRequest=abort;
      const ghost=document.createElement('pre');
      ghost.className='hint';
      ghost.dataset.aiGhost='';
      const cancel=document.createElement('button');
      cancel.textContent=tr('Cancel preview','Отменить предпросмотр');
      cancel.onclick=()=>abort.abort();
      preview.append(ghost,cancel);
      try {
        const response=await request(endpoint()+'/ai-stream',{method:'POST',signal:abort.signal,
          headers:{'Content-Type':'application/json'},body:JSON.stringify({
            revision,block,skill:selected.key,version:selected.version,allowRemote:provider.mode==='REMOTE',
            source:includeSource.checked ? verifiedSource : undefined,diagnostic
          })});
        let proposal;
        const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
        let pending='';
        try {
          while (true) {
            const chunk=await reader.read();
            if (chunk.done) break;
            pending+=chunk.value;
            let end;
            while ((end=pending.indexOf('\n\n'))>=0) {
              const frame=pending.slice(0,end).split('\n');
              pending=pending.slice(end+2);
              const event=frame.find(line=>line.startsWith('event: '))?.slice(7);
              const data=frame.find(line=>line.startsWith('data: '))?.slice(6);
              if (!data) continue;
              if (event==='delta') ghost.append(JSON.parse(data));
              if (event==='proposal') proposal=JSON.parse(data);
              if (event==='failed') throw Error(JSON.parse(data).message);
            }
          }
        } finally { await reader.cancel().catch(()=>{}); }
        if (spec!==active || accessLost) return;
        if (!proposal) throw Error(tr('AI preview ended before completion.','Предпросмотр AI прервался до завершения.'));
        preview.replaceChildren();
        const replacement=document.createElement('textarea');
        replacement.setAttribute('aria-label',tr('AI proposed Markdown','Markdown от AI'));
        replacement.value=proposal.markdown;
        const changes=document.createElement('details');
        const changesTitle=document.createElement('summary');
        changesTitle.textContent=tr('Compare proposed Markdown','Сравнить предложенный Markdown');
        const diff=document.createElement('pre');
        changes.append(changesTitle,diff);
        const showDiff=()=>{
          const {start,end,insertion}=SpecEditor.markdownChange(source,replacement.value);
          const removed=document.createElement('del');
          const added=document.createElement('ins');
          removed.textContent=source.slice(start,end);
          added.textContent=insertion;
          diff.replaceChildren(removed,added);
        };
        replacement.oninput=showDiff;
        showDiff();
        const info=document.createElement('p');
        info.textContent=selected.title+' · v'+proposal.version+' · '+tr('redactions','замены')+': '+proposal.redactions;
        const accept=document.createElement('button');
        accept.textContent=liveEditor
          ? tr('Share AI proposal','Отправить предложение AI в общий черновик')
          : tr('Accept AI proposal','Принять предложение AI');
        accept.onclick=()=>{
          if (spec!==active || spec.version!==revision || dirty || saving || accessLost)
            return feedback(tr('The RFC changed. Generate a new proposal.','RFC изменился. Получите новое предложение.'));
          if (liveEditor) {
            if (liveEditor.value(block)!==source)
              return feedback(tr('The proposed fragment changed.','Предложенный фрагмент изменился.'));
            const {start,end,insertion}=SpecEditor.markdownChange(source,replacement.value);
            if ((start===end && !insertion) ||
                !liveEditor.addDiscussion(block,start,end,insertion,'pending',null,null,proposal.run))
              return feedback(tr('This change could not be shared.','Не удалось отправить эту правку.'));
            preview.replaceChildren();
            feedback(tr('AI proposal shared for review.','Предложение AI отправлено на рассмотрение.'));
            return;
          }
          const target=spec.document.blocks.find(item=>item.id===block);
          if (!target || replacement.value.length>200000) return;
          target.markdown=replacement.value;
          preview.replaceChildren();
          draw();
          schedule();
        };
        const reject=document.createElement('button');
        reject.textContent=tr('Discard AI proposal','Отменить предложение AI');
        reject.onclick=()=>preview.replaceChildren();
        const ops=document.createElement('details');
        const opsTitle=document.createElement('summary');
        opsTitle.textContent=tr('Stage architecture operations','Добавить операции архитектуры в набор');
        const opsInput=document.createElement('textarea');
        opsInput.setAttribute('aria-label',tr('Reviewed Change Set JSON','Проверенный JSON операций набора'));
        const fenced=/^```(?:json|sddp-operations)\s*\n(\s*\[[\s\S]*?\])\s*\n```/m.exec(proposal.markdown);
        opsInput.value=fenced?.[1] ?? '';
        const check=document.createElement('button');
        check.textContent=tr('Stage and run Architecture Health','Добавить и запустить проверку архитектуры');
        const result=document.createElement('pre');
        check.onclick=async ()=>{
          if (spec!==active || spec.version!==revision || dirty || saving || liveEditor || accessLost) return;
          check.disabled=true;
          try {
            const operations=JSON.parse(opsInput.value);
            if (!Array.isArray(operations) || !operations.length)
              throw Error(tr('Enter a JSON array of operations.','Введите JSON-массив операций.'));
            const set=$('baselines').value;
            if (!set) throw Error(tr('Capture an architecture baseline first.','Сначала сохраните базу архитектуры.'));
            const report=await (await request(projectBase()+'/change-sets/'+set+'/ai-operations',{
              method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
                run:proposal.run,revision,environment:window.SDDP.state.environment,operations
              })
            })).json();
            result.textContent=report.policyVersion+' · '+Object.entries(report.totals).map(([key,count])=>key+': '+count).join(' · ')
              +'\n'+report.findings.map(({finding})=>[finding.status,finding.code,finding.source].join(' · ')).join('\n');
          } catch(e) { result.textContent=e.message; }
          finally { check.disabled=false; }
        };
        ops.append(opsTitle,opsInput,check,result);
        preview.append(info,replacement,changes,accept,reject,ops);
      } catch (e) {
        if (aiRequest===abort) {
          preview.replaceChildren();
          if (!abort.signal.aborted) feedback(e.message);
        }
      } finally {
        if (aiRequest===abort) aiRequest=undefined;
        run.disabled=false;
      }
    };
    const history=document.createElement('button');
    history.textContent=tr('AI run history','История запусков AI');
    history.onclick=async ()=>{
      try {
        const rows=await (await request(endpoint()+'/ai-runs')).json();
        if (spec!==active || accessLost) return;
        const list=document.createElement('ul');
        for (const row of rows) {
          const item=document.createElement('li');
          item.textContent=[new Date(row.created_at).toLocaleString(),row.skill_key+' v'+row.skill_version,
            row.provider_mode,row.provider_model,row.status].join(' · ');
          list.append(item);
        }
        $('ai-preview').replaceChildren(list);
      } catch (e) { feedback(e.message); }
    };
    $('ai-form').replaceChildren(blocks,skill,run,history,sourceControls);
  }
  $('mode').onclick = () => { rich = !rich; draw(); };

  $('collaboration-start').onclick = () => {
    if (liveEditor || dirty || saving || compared || accessLost) {
      feedback(tr('Finish saving before joining the live draft.','Дождитесь сохранения перед входом в общий черновик.'));
      return;
    }
    const url = new URL(endpoint()+'/collaboration/'+spec.version,location.href);
    url.protocol = location.protocol==='https:' ? 'wss:' : 'ws:';
    const areas = new Map();
    const overlays = new Map();
    const peers = new Map();
    let selection;
    let replyingTo;
    const presence=document.createElement('ul');
    presence.setAttribute('aria-label',tr('Participants','Участники'));
    const discussions=document.createElement('div');
    const controls=document.createElement('div');
    const note=document.createElement('textarea');
    note.setAttribute('aria-label',tr('Discussion text','Текст обсуждения'));
    note.maxLength=8000;
    const pointer=document.createElement('input');
    pointer.setAttribute('aria-label','JSON Pointer');
    pointer.placeholder='/properties/amount';
    pointer.maxLength=512;
    const cancelReply=document.createElement('button');
    cancelReply.textContent=tr('Cancel reply','Отменить ответ');
    cancelReply.hidden=true;
    cancelReply.onclick=()=>{ replyingTo=null; cancelReply.hidden=true; };
    const checkpoint = $('collaboration-save');
    editors.forEach(editor=>editor.destroy());
    editors = [];
    $('notice').textContent = '';
    $('fields').replaceChildren(...spec.document.blocks.map((block,index)=>{
      const wrapper = document.createElement('label');
      wrapper.textContent = tr('Live block ','Общий блок ')+(index+1);
      const area = document.createElement('textarea');
      area.value = block.markdown;
      area.readOnly = true;
      area.oninput = () => {
        block.markdown=area.value;
        liveEditor.replace(block.id,area.value);
        checkpoint.disabled = true;
      };
      const publishSelection = () => {
        selection={block:block.id,start:area.selectionStart,end:area.selectionEnd};
        liveEditor?.cursor(block.id,selection.start,selection.end);
      };
      area.onselect=publishSelection;
      area.onkeyup=publishSelection;
      area.onfocus=publishSelection;
      const layer=document.createElement('span');
      layer.className='rfc-cursor-layer';
      layer.setAttribute('aria-hidden','true');
      const editor=document.createElement('span');
      editor.className='rfc-live-input';
      editor.append(area,layer);
      area.onscroll=()=>showPresence();
      overlays.set(block.id,layer);
      areas.set(block.id,area);
      wrapper.append(editor);
      return wrapper;
    }));
    $('fields').prepend(presence);
    $('fields').append(controls,discussions);
    controls.append(note,pointer,cancelReply);
    for (const [state,en,ru] of [['comment','Add comment','Добавить комментарий'],['pending','Suggest edit','Предложить правку']]) {
      const button=document.createElement('button');
      button.textContent=tr(en,ru);
      button.onclick=()=>{
        if ((!selection && !replyingTo) || !note.value.trim()
            || (state==='pending' && (replyingTo || pointer.value || selection.start===selection.end))) {
          feedback(tr('Select text and enter a comment or suggested replacement.',
            'Выделите фрагмент и введите комментарий или предлагаемый текст.'));
          return;
        }
        const anchor=replyingTo ?? selection;
        if (liveEditor.addDiscussion(anchor.block,anchor.start,anchor.end,note.value,state,pointer.value,replyingTo?.id)) {
          note.value='';
          pointer.value='';
          cancelReply.click();
          checkpoint.disabled=true;
        } else feedback(tr('The discussion anchor could not be resolved.','Не удалось найти выбранный фрагмент.'));
      };
      controls.append(button);
    }
    const showPresence = () => {
      overlays.forEach(layer=>layer.replaceChildren());
      presence.replaceChildren(...[...peers.entries()].map(([id,peer])=>{
        const row=document.createElement('li');
        const range=liveEditor.cursorRange(peer.cursor?.range);
        const block=spec.document.blocks.findIndex(b=>b.id===peer.cursor?.block);
        const hue=[...id].reduce((total,character)=>total+character.charCodeAt(0),0)%360;
        if (range && block>=0) placeCursor(areas.get(peer.cursor.block),overlays.get(peer.cursor.block),range[1],peer.name,hue);
        row.style.borderInlineStart='4px solid hsl('+hue+' 70% 55%)';
        row.style.paddingInlineStart='.5rem';
        row.textContent=peer.name+' · '+(range && block>=0
          ? tr('Block ','Блок ')+(block+1)+' · '+range.join('–') : tr('Online','В сети'));
        return row;
      }));
    };
    function placeCursor(area,layer,index,name,hue) {
      if (!area || !layer || !area.clientWidth) return;
      const style=getComputedStyle(area);
      const mirror=document.createElement('span');
      mirror.className='rfc-cursor-mirror';
      for (const property of ['font','letterSpacing','lineHeight','padding','tabSize','wordBreak','textAlign'])
        mirror.style[property]=style[property];
      mirror.style.width=area.clientWidth+'px';
      mirror.append(document.createTextNode(area.value.slice(0,index)));
      const position=document.createElement('span');
      position.textContent=area.value.slice(index) || '\u200b';
      mirror.append(position);
      layer.append(mirror);
      const text=position.getClientRects()[0];
      const origin=layer.getBoundingClientRect();
      if (text) {
        const cursor=document.createElement('span');
        cursor.className='rfc-remote-cursor';
        cursor.style.left=(text.left-origin.left-area.scrollLeft+area.clientLeft)+'px';
        cursor.style.top=(text.top-origin.top-area.scrollTop+area.clientTop)+'px';
        cursor.style.height=text.height+'px';
        cursor.style.color='hsl('+hue+' 75% 65%)';
        cursor.title=name;
        layer.append(cursor);
      }
      mirror.remove();
    }
    const showDiscussions = () => {
      const entries=liveEditor.discussions();
      const cards=new Map(entries.map(item=>{
        const box=document.createElement('section');
        box.className='card';
        const paragraph=document.createElement('p');
        paragraph.textContent=(item.aiRun ? 'AI · ' : '')+item.state+' · '+item.text+(item.pointer ? ' · '+item.pointer : '');
        box.append(paragraph);
        const select=document.createElement('button');
        select.textContent=item.attached ? tr('Select anchor','Перейти к фрагменту') : tr('Anchor changed','Фрагмент изменён');
        select.disabled=!item.attached;
        select.onclick=()=>{
          const area=areas.get(item.block);
          if (area) { area.focus(); area.setSelectionRange(item.start,item.end); }
        };
        box.append(select);
        const reply=document.createElement('button');
        reply.textContent=tr('Reply','Ответить');
        reply.onclick=()=>{ replyingTo=item; cancelReply.hidden=false; note.focus(); };
        box.append(reply);
        if (item.state==='pending') {
          const replacement=document.createElement('input');
          replacement.value=item.text;
          replacement.setAttribute('aria-label',tr('Edit replacement','Изменить замену'));
          box.append(replacement);
          for (const [action,en,ru] of [['accepted','Accept proposal','Принять'],['rejected','Reject proposal','Отклонить']]) {
            const button=document.createElement('button');
            button.textContent=tr(en,ru);
            button.onclick=()=>{
              if (!liveEditor.resolveDiscussion(item.id,action,replacement.value))
                feedback(tr('The proposed fragment changed.','Предложенный фрагмент изменился.'));
              checkpoint.disabled=liveEditor.checkpoint()===null;
            };
            box.append(button);
          }
        }
        return [item.id,box];
      }));
      discussions.replaceChildren();
      for (const item of entries) {
        const card=cards.get(item.id);
        const parent=cards.get(item.parent);
        if (parent && parent!==card && !card.contains(parent)) parent.append(card);
        else discussions.append(card);
      }
    };
    $('collaboration-start').disabled = true;
    $('mode').disabled = true;
    $('versions').disabled = true;
    $('architecture-panel').inert = true;
    checkpoint.hidden = false;
    checkpoint.disabled = true;
    const refresh = () => {
      for (const block of spec.document.blocks) {
        const area=areas.get(block.id);
        const value=liveEditor.value(block.id);
        if (area.value!==value) {
          const previous=area.value;
          let prefix=0;
          while (prefix<previous.length && prefix<value.length && previous[prefix]===value[prefix]) prefix++;
          let suffix=0;
          while (suffix<previous.length-prefix && suffix<value.length-prefix &&
                 previous[previous.length-1-suffix]===value[value.length-1-suffix]) suffix++;
          const oldEnd=previous.length-suffix;
          const newEnd=value.length-suffix;
          const adjust=position=>position<prefix ? position : position>=oldEnd ? position+newEnd-oldEnd : newEnd;
          const start=adjust(area.selectionStart),end=adjust(area.selectionEnd);
          area.value=value;
          area.setSelectionRange(start,end);
        }
        block.markdown=value;
      }
      checkpoint.disabled = liveEditor.checkpoint()===null;
      showPresence();
      showDiscussions();
    };
    liveEditor = SpecEditor.collaborate(spec.document.blocks,spec.document.discussions ?? [],url,{
      ready() {
        refresh();
        areas.forEach(area=>area.readOnly=false);
        feedback(tr('Live draft connected','Общий черновик подключён'));
      },
      changed:refresh,
      conflict() { feedback(tr('The draft changed before the decision. Review the current proposal.',
        'Черновик изменился до сохранения решения. Проверьте текущее предложение.')); },
      presence(message) {
        if (message.present) peers.set(message.peer,message); else peers.delete(message.peer);
        showPresence();
      },
      closed(code) {
        areas.forEach(area=>area.readOnly=true);
        checkpoint.disabled=true;
        if (code===1008) { stopEditing(); return; }
        feedback(tr('Live draft disconnected. Reload to reconnect or export your text.',
          'Связь с общим черновиком прервалась. Перезагрузите страницу или выгрузите текст.'));
      }
    });
    checkpoint.onclick = async () => {
      const sequence=liveEditor.checkpoint();
      if (sequence===null) return;
      checkpoint.disabled=true;
      try {
        const response = await window.SDDP.sessionFetch(endpoint(),{method:'PATCH',
          headers:{'Content-Type':'application/json','If-Match':etag,'X-RFC-Sequence':String(sequence)},
          body:JSON.stringify({...spec.document,discussions:liveEditor.discussions().map(({attached,...item})=>item)})});
        if ([401,403].includes(response.status)) { stopEditing(); return; }
        if (!response.ok) throw Error(failed+' HTTP '+response.status);
        const id=spec.id;
        liveEditor.close();
        liveEditor=null;
        await open(id);
      } catch (e) { feedback(e.message); }
      finally { if (liveEditor && !accessLost) checkpoint.disabled=liveEditor.checkpoint()===null; }
    };
  };

  function architectureBlockForm(container, baseline, graph, apis) {
    const form = document.createElement('form');
    form.className = 'button-row';
    const kind = document.createElement('select');
    kind.setAttribute('aria-label',tr('Block type','Тип блока'));
    for (const name of ['service','openapi','architecture','mapping']) kind.add(new Option('/'+name,name));
    const object = document.createElement('select');
    object.setAttribute('aria-label',tr('Architecture object','Объект архитектуры'));
    const requirement = document.createElement('input');
    requirement.required = true;
    requirement.placeholder = 'REQ-001';
    requirement.setAttribute('aria-label',tr('Block requirement ID','ID требования блока'));
    const submit = document.createElement('button');
    submit.textContent = tr('Insert architecture block','Вставить архитектурный блок');
    const refresh = () => {
      const choices = kind.value==='service' ? graph.nodes : kind.value==='openapi' ? apis : graph.edges;
      object.replaceChildren(...choices.map(o=>new Option(o.name
        ? o.name+(o.version ? ' v'+o.version : '') : o.targetApi+' · '+o.id.slice(0,8),o.id)));
      submit.disabled = !choices.length;
    };
    kind.onchange = refresh;
    form.onsubmit = event => {
      event.preventDefault();
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(requirement.value)) {
        feedback(tr('Enter a requirement ID such as REQ-001.','Введите ID требования, например REQ-001.'));
        return;
      }
      if (spec.document.blocks.length>=500) {
        feedback(tr('The document has reached the block limit.','Достигнут предел числа блоков.'));
        return;
      }
      spec.document.blocks.push({id:crypto.randomUUID(),
        markdown:'/'+kind.value+' '+baseline+' '+object.value+' '+requirement.value});
      draw();
      schedule();
    };
    form.append(kind,object,requirement,submit);
    refresh();
    container.append(form);
  }

  async function baselines(selected) {
    const active = spec;
    const sets = await (await request(endpoint()+'/change-sets')).json();
    if (spec !== active) return;
    $('baselines').replaceChildren(...sets.map(item => new Option(
      'v'+item.spec_version+' · '+new Date(item.created_at).toLocaleString()+' · '+item.status, item.id)));
    if (selected) $('baselines').value = selected;
    $('compare').disabled = !sets.length;
    $('baselines').hidden = !sets.length;
  }
  $('capture').onclick = async () => {
    if (dirty || loading || saving) return feedback(tr('Wait for save.', 'Дождитесь сохранения.'));
    const active = spec;
    try {
      const set = await (await request(endpoint()+'/change-sets?version='+spec.version,{method:'POST'})).json();
      if (spec !== active) return;
      await baselines(set.id);
      if (spec === active) $('differences').textContent = tr('Baseline saved.', 'База сравнения сохранена.');
    } catch (e) { feedback(e.message); }
  };
  $('baselines').onchange = () => {
    $('differences').replaceChildren();
    $('graph').hidden = true;
  };

  function designMatches(matches, editor, environment='DEV') {
    const kinds={ADD:tr('Addition','Добавление'),UPDATE:tr('Change','Изменение'),
      REUSE:tr('Reuse','Использование'),CONFLICT:tr('Conflict','Конфликт'),REJECTED:tr('Rejected','Отклонено')};
    const roles={
      source:[tr('Source service','Сервис-источник'),'sourceServiceId'],
      target:[tr('Target service','Целевой сервис'),'targetServiceId'],
      api:[tr('Target API','Целевой API'),'targetApiId'],
      connection:[tr(environment+' connection','Связь '+environment),'connectionId'],
    };
    const reasons={
      UNKNOWN_ID:tr('This UUID is absent from the current project.','UUID отсутствует в текущем проекте.'),
      CHOOSE_ID:tr('An object already exists. Confirm its UUID to reuse it.','Объект уже существует. Подтвердите его UUID для использования.'),
      SAME_SERVICE:tr('Source and target must differ.','Источник и получатель должны различаться.'),
      SERVICE_CHANGE:tr('The name differs from the catalog.','Имя отличается от указанного в каталоге.'),
      API_CHANGE:tr('Keep the API name and enter a new version to change its schemas.',
        'Сохраните имя API и укажите новую версию, чтобы изменить схемы.'),
      API_INCOMPATIBLE:tr('The proposed API version fails backward compatibility checks.',
        'Предложенная версия API не проходит проверку обратной совместимости.'),
      API_OWNER_OR_PATTERN:tr('The API must be a request/response contract of the target service.','API должен быть контрактом запрос–ответ целевого сервиса.'),
      CONNECTION_SCOPE:tr('Choose a REST connection from the selected environment.','Выберите REST-связь из выбранного окружения.'),
      MAPPING_INCOMPATIBLE:tr('Check the mapping rules against the target request schema.','Проверьте правила маппинга по схеме целевого запроса.'),
      CONNECTION_BINDINGS:tr('Keep both service endpoints and select an existing target API by UUID.',
        'Сохраните оба сервиса и укажите UUID существующего целевого API.'),
      CONNECTION_API_FAMILY:tr('Select another version of the same target API.','Выберите другую версию того же целевого API.'),
      REQUIRES_COMPATIBLE_API:tr('Resolve the target API conflict before rebinding the connection.',
        'Устраните конфликт целевого API перед перепривязкой связи.'),
      REBIND_INCOMPATIBLE:tr('The API, mapping or endpoint is incompatible with the existing connection.',
        'API, маппинг или путь несовместимы с существующей связью.'),
      AMBIGUOUS_CONNECTION:tr('Several connections match these settings. Specify a connection UUID.','Этим настройкам соответствуют несколько связей. Укажите UUID связи.'),
      DRAFT_OPERATION:tr('This Change Set already has a conflicting operation.','В наборе уже есть конфликтующее изменение.'),
      REQUIRES_TARGET:tr('Accept the target service to include its API.','Примите целевой сервис, чтобы включить его API.'),
      REQUIRES_CONNECTION_INPUTS:tr('Accept both services and the target API to include this connection.',
        'Примите оба сервиса и целевой API, чтобы включить связь.'),
    };
    const list=document.createElement('ul');
    for (const match of matches) {
      const row=document.createElement('li');
      const [role,idField]=roles[match.object];
      row.textContent=[kinds[match.kind],role,match.label,match.id,reasons[match.reason]].filter(Boolean).join(' · ');
      if (match.kind==='UPDATE' && match.object==='api') {
        const detail=document.createElement('details');
        const title=document.createElement('summary');
        title.textContent=tr('API version and schema changes','Изменения версии и схем API');
        const versions=document.createElement('p');
        versions.textContent='v'+match.before.apiVersion+' → v'+match.after.apiVersion;
        const schemas=document.createElement('pre');
        schemas.textContent=JSON.stringify({
          [tr('Current','Текущая версия')]:match.before,
          [tr('Proposed','Предложенная версия')]:match.after,
        },null,2);
        detail.append(title,versions,schemas);
        row.append(detail);
      }
      if (match.kind==='UPDATE' && match.object==='connection') {
        const changes=document.createElement('ul');
        for (const key of ['host','port','target_endpoint','targetApi']) {
          if (match.before[key]===match.after[key]) continue;
          const item=document.createElement('li');
          const label=key==='targetApi' ? tr('Target API','Целевой API') : key;
          item.textContent=label+' · '+(match.before[key] ?? '—')+' → '+(match.after[key] ?? '—');
          changes.append(item);
        }
        if (JSON.stringify(match.before.mappingRules)!==JSON.stringify(match.after.mappingRules)) {
          const item=document.createElement('li');
          const detail=document.createElement('pre');
          detail.textContent=JSON.stringify({before:match.before.mappingRules,after:match.after.mappingRules},null,2);
          item.append(tr('Mapping changes','Изменения маппинга'),detail);
          changes.append(item);
        }
        row.append(changes);
      }
      if (editor && ['SERVICE_CHANGE','API_CHANGE','CHOOSE_ID'].includes(match.reason)) {
        const use=document.createElement('button');
        use.type='button';
        use.className='secondary';
        use.textContent=tr('Use existing '+role.toLowerCase(),'Выбрать объект — '+role);
        use.onclick=()=>{
          editor.elements[idField].value=match.id;
          if (match.object==='api' && match.before) {
            for (const [field,value] of Object.entries(match.before))
              editor.elements[field].value=field.endsWith('Schema') ? (value ? JSON.stringify(value,null,2) : '') : value;
          }
          if (match.reason==='SERVICE_CHANGE') editor.elements[match.object+'Service'].value=match.before.name;
          editor.dispatchEvent(new Event('input'));
        };
        row.append(' ',use);
      }
      list.append(row);
    }
    return list;
  }

  function devDesignForm(container, route, activeSpec, baseline, graph, apis, environment) {
    const section = document.createElement('details');
    const heading = document.createElement('summary');
    heading.textContent = tr('Design a '+environment+' integration with AI','Спроектировать интеграцию '+environment+' с ИИ');
    const form = document.createElement('form');
    form.className = 'form';
    const prompt = document.createElement('textarea');
    prompt.required = true;
    prompt.maxLength = 4000;
    const promptLabel = document.createElement('label');
    promptLabel.append(tr('Describe the two services and their interaction','Опишите два сервиса и их взаимодействие'),prompt);
    const remote = document.createElement('input');
    remote.type = 'checkbox';
    const consent = document.createElement('label');
    consent.className = 'inline';
    consent.append(remote,tr('Allow sending the request, clarifications, selected source excerpts and project object identifiers and names to remote AI',
      'Разрешить отправку запроса, уточнений, выбранных фрагментов источников, идентификаторов и имён объектов проекта удалённому ИИ'));
    const sources=document.createElement('details');
    const sourceTitle=document.createElement('summary');
    sourceTitle.textContent=tr('Select project sources','Выбрать источники проекта');
    const help=document.createElement('p');
    help.textContent=tr('Optional. Select up to three entries in each list. Connection sources come from the selected environment.',
      'Необязательно. Выберите до трёх записей в каждом списке. Связи берутся из выбранного окружения.');
    function sourceList(id,title) {
      const field=document.createElement('div');
      const label=document.createElement('label');
      const select=document.createElement('select');
      label.htmlFor=id;
      label.textContent=title;
      select.id=id;
      select.multiple=true;
      select.size=4;
      field.append(label,select);
      return {field,select};
    }
    const rfcs=sourceList('design-rfc-sources',tr('RFC sources','Источники RFC'));
    const contracts=sourceList('design-api-sources',tr('API contract sources','Источники API-контрактов'));
    const knowledge=sourceList('design-knowledge-sources',tr('Glossary and standards sources','Термины глоссария и стандарты'));
    const architecture=sourceList('design-graph-sources',tr('Service and connection sources','Сервисы и связи'));
    const lookup=document.createElement('label');
    const query=document.createElement('input');
    query.type='search';
    query.maxLength=120;
    lookup.append(tr('Filter glossary and standards by title','Фильтр глоссария и стандартов по названию'),query);
    const search=document.createElement('button');
    search.type='button';
    search.className='secondary';
    search.textContent=tr('Find knowledge sources','Найти в базе знаний');
    const knowledgeStatus=document.createElement('p');
    knowledgeStatus.setAttribute('role','status');
    const sourceStatus=document.createElement('p');
    sourceStatus.setAttribute('role','status');
    for (const api of apis) {
      const owner=graph.nodes.find(node=>node.id===api.serviceId)?.name ?? api.serviceId;
      contracts.select.add(new Option(owner+' · '+api.name+' v'+api.version,api.id));
    }
    if (!apis.length) contracts.select.disabled=true;
    for (const node of graph.nodes)
      architecture.select.add(new Option(tr('Service','Сервис')+' · '+node.name,JSON.stringify({kind:'SERVICE',id:node.id})));
    for (const edge of graph.edges) {
      const names=[edge.source,edge.target].map(id=>graph.nodes.find(node=>node.id===id)?.name ?? id);
      architecture.select.add(new Option(tr('Connection','Связь')+' · '+names.join(' → ')+' · '+edge.id,
        JSON.stringify({kind:'CONNECTION',id:edge.id})));
    }
    if (!architecture.select.options.length) architecture.select.disabled=true;
    sources.append(sourceTitle,help,rfcs.field,contracts.field,architecture.field,lookup,search,knowledge.field,
      knowledgeStatus,sourceStatus);
    async function loadKnowledge() {
      search.disabled=true;
      try {
        const items=await window.SDDP.api(projectBase()+'/knowledge?'+new URLSearchParams({q:query.value}));
        const picked=Array.from(knowledge.select.selectedOptions);
        const retained=new Map(picked.map(option=>[option.value,option]));
        knowledge.select.replaceChildren(...picked);
        for (const item of items) {
          if (retained.has(item.slug)) continue;
          const kind=item.kind==='STANDARD' ? tr('Standard','Стандарт') : tr('Glossary','Глоссарий');
          knowledge.select.add(new Option(kind+' · '+item.title,item.slug));
        }
        knowledgeStatus.textContent=items.length ? '' : tr('No matching entries','Записи не найдены');
      } catch(e) { knowledgeStatus.textContent=e.message; }
      finally { search.disabled=false; }
    }
    search.onclick=loadKnowledge;
    query.onkeydown=event=>{
      if (event.key==='Enter') {
        event.preventDefault();
        if (!search.disabled) loadKnowledge();
      }
    };
    let loaded=false;
    sources.ontoggle=async ()=>{
      if (!sources.open || loaded) return;
      loaded=true;
      rfcs.select.disabled=true;
      if (!search.disabled) loadKnowledge();
      try {
        const specs=await window.SDDP.api(projectBase()+'/specifications');
        for (const item of specs)
          rfcs.select.add(new Option(item.title+' · v'+item.version,JSON.stringify({id:item.id,revision:item.version})));
        rfcs.select.disabled=!specs.length;
        sourceStatus.textContent='';
      } catch(e) {
        loaded=false;
        sourceStatus.textContent=e.message;
      }
    };
    for (const {select} of [rfcs,contracts,knowledge,architecture]) select.onchange=()=>{
      select.setCustomValidity(select.selectedOptions.length<=3 ? '' :
        tr('Select up to three sources of this type.','Выберите не более трёх источников этого типа.'));
      select.reportValidity();
    };
    const generate = document.createElement('button');
    generate.textContent = tr('Generate design preview','Подготовить предпросмотр');
    form.append(promptLabel,sources,consent,generate);
    const preview = document.createElement('div');
    const status = document.createElement('p');
    status.setAttribute('role','status');
    const current = () => spec===activeSpec && $('baselines').value===baseline && window.SDDP.state.environment===environment
      && !dirty && !saving && !loading && container.contains(section);
    const post = (path, body) => request(route+path,{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    form.onsubmit = event => {
      event.preventDefault();
      generatePreview('');
    };
    async function generatePreview(clarification) {
      if (!current() || generate.disabled || !form.reportValidity()) return;
      generate.disabled=true;
      preview.replaceChildren();
      status.textContent='';
      try {
        const proposal=await (await post('/design-preview',{revision:activeSpec.version,
          prompt:prompt.value,allowRemote:remote.checked,clarification,environment,
          rfcs:Array.from(rfcs.select.selectedOptions,option=>JSON.parse(option.value)),
          apiContracts:Array.from(contracts.select.selectedOptions,option=>option.value),
          knowledgeEntries:Array.from(knowledge.select.selectedOptions,option=>option.value),
          graphSources:Array.from(architecture.select.selectedOptions,option=>JSON.parse(option.value))})).json();
        if (!current()) return;
        if (proposal.questions) {
          window.SDDP.designFields.ask(preview,proposal.questions,clarification,generatePreview);
          return;
        }
        const edit=document.createElement('form');
        edit.className='form';
        const selection=document.createElement('fieldset');
        const legend=document.createElement('legend');
        legend.textContent=tr('Elements to accept','Элементы для принятия');
        const help=document.createElement('p');
        help.textContent=tr('Clear a checkbox to reject an element. An API needs its target service. A connection needs both services and the API.',
          'Снимите отметку, чтобы отклонить элемент. API требует целевой сервис, а связь — оба сервиса и API.');
        selection.append(legend,help);
        const elements=[
          ['SOURCE',tr('Accept source service','Принять сервис-источник'),['sourceService','sourceServiceId']],
          ['TARGET',tr('Accept target service','Принять целевой сервис'),['targetService','targetServiceId']],
          ['API',tr('Accept target API','Принять целевой API'),['apiName','apiVersion','requestSchema','responseSchema','targetApiId']],
          ['CONNECTION',tr('Accept '+environment+' connection','Принять связь '+environment),['host','port','path','connectionId','mappingRules']],
        ].map(([value,label,fields])=>{
          const entry=document.createElement('label');
          entry.className='inline';
          const checkbox=document.createElement('input');
          checkbox.type='checkbox';
          checkbox.checked=true;
          entry.append(checkbox,label);
          selection.append(entry);
          return {value,checkbox,fields};
        });
        edit.append(selection);
        window.SDDP.designFields.append(edit,proposal,true,proposal.evidence);
        const comparison=document.createElement('div');
        comparison.setAttribute('aria-live','polite');
        comparison.dataset.designMatches='';
        const stage=document.createElement('button');
        stage.textContent=tr('Add design to Change Set','Добавить проектирование в набор изменений');
        const discard=document.createElement('button');
        discard.type='button';
        discard.className='secondary';
        discard.textContent=tr('Discard design preview','Отменить предпросмотр');
        discard.onclick=()=>{ preview.replaceChildren(); generate.focus(); };
        const actions=document.createElement('div');
        actions.className='button-row';
        actions.append(stage,discard);
        edit.append(comparison,actions);
        let timer, check=0;
        const draft=()=>({
          revision:activeSpec.version,
          design:{...window.SDDP.designFields.read(edit,proposal),environment:environment==='DEV' ? undefined : environment},
          accepted:elements.filter(element=>element.checkbox.checked).map(element=>element.value),
        });
        const refresh=async version=>{
          if (!current() || !preview.contains(edit) || !edit.checkValidity()) return;
          try {
            const matches=await (await post('/design-match',draft())).json();
            if (version!==check || !current() || !preview.contains(edit)) return;
            comparison.replaceChildren(designMatches(matches,edit,environment));
            const changed=matches.some(match=>match.kind==='ADD' || match.kind==='UPDATE');
            const conflict=matches.some(match=>match.kind==='CONFLICT');
            stage.disabled=!changed || conflict;
            status.textContent=changed || conflict ? '' : tr('The design contains no changes.','Предложение не содержит изменений.');
          } catch(e) { if (version===check && preview.contains(edit)) status.textContent=e.message; }
        };
        const schedule=()=>{
          for (const {checkbox,fields} of elements)
            for (const field of fields) edit.elements[field].disabled=!checkbox.checked;
          stage.disabled=true;
          clearTimeout(timer);
          const version=++check;
          timer=setTimeout(()=>refresh(version),250);
        };
        edit.addEventListener('input',schedule);
        edit.onsubmit=async submit=>{
          submit.preventDefault();
          if (!current() || stage.disabled) return;
          stage.disabled=true;
          edit.inert=true;
          try {
            await post('/design',draft());
            if (current()) $('compare').click();
          } catch(e) {
            status.textContent=e.message;
            stage.disabled=false;
          } finally { edit.inert=false; }
        };
        preview.append(edit);
        schedule();
        status.textContent=tr('Review the proposed services, API and connection before adding them.',
          'Проверьте предложенные сервисы, API и связь перед добавлением.');
        edit.elements.sourceService.focus();
      } catch(e) { status.textContent=e.message; }
      finally { generate.disabled=false; }
    }
    section.append(heading,form,preview,status);
    container.append(section);
  }

  function draftForms(container, route, graph, apis, proposals, environment) {
    const option = (value,label) => ({value,label});
    const nodeOptions = graph.nodes.map(node=>option(node.id,node.name));
    const nodeName = id => graph.nodes.find(n=>n.id===id)?.name ?? id;
    const remainingApis = apis.filter(api=>!proposals.some(p=>p.id===api.id && p.operation==='DELETE_API_VERSION'));
    const availableApis = [...remainingApis,...proposals.filter(p=>p.operation==='ADD_API_VERSION')];
    const apiOptions = items => items.map(api=>option(api.id,nodeName(api.serviceId)+' · '+api.name+' v'+api.version));
    function form(title, fields, payload) {
      const section = document.createElement('details');
      const heading = document.createElement('summary');
      heading.textContent = title;
      const editor = document.createElement('form');
      editor.className = 'form';
      for (const [name,label,value] of fields) {
        const wrapper = document.createElement('label');
        wrapper.textContent = label;
        const field = document.createElement(Array.isArray(value) ? 'select' : value?.json ? 'textarea' : 'input');
        field.name = name;
        if (Array.isArray(value)) value.forEach(o=>field.add(new Option(o.label,o.value)));
        else field.value = value?.json ?? value ?? '';
        field.required = !value?.optional;
        wrapper.append(field);
        editor.append(wrapper);
      }
      const submit = document.createElement('button');
      submit.textContent = tr('Save proposal','Сохранить предложение');
      editor.append(submit);
      editor.onsubmit = async event => {
        event.preventDefault();
        submit.disabled = true;
        try {
          await request(route+'/operations',{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify(payload(Object.fromEntries(new FormData(editor))))});
          if (container.contains(editor)) $('compare').click();
        } catch (e) { feedback(e.message); }
        finally { submit.disabled = false; }
      };
      section.append(heading,editor);
      container.append(section);
      return editor;
    }
    if (apis.length) {
      const versionForm = form(tr('New API version','Новая версия API'),[
        ['api','API',apiOptions(apis)],['version',tr('Version','Версия'),''],
        ['request',tr('Request schema (JSON)','Схема запроса (JSON)'),{json:'{}'}],
        ['response',tr('Response schema (JSON)','Схема ответа (JSON)'),{json:'',optional:true}]
      ], values=>{
        const api = apis.find(a=>a.id===values.api);
        return {connectionId:crypto.randomUUID(),version:{serviceId:api.serviceId,apiId:api.id,
          request:{version:values.version,pattern:api.pattern,requestSchema:JSON.parse(values.request),
            responseSchema:values.response ? JSON.parse(values.response) : null}}};
      });
      const fill = () => {
        const api = apis.find(item=>item.id===versionForm.elements.api.value);
        versionForm.elements.request.value = JSON.stringify(api.requestSchema,null,2);
        versionForm.elements.response.value = api.responseSchema ? JSON.stringify(api.responseSchema,null,2) : '';
      };
      versionForm.elements.api.onchange = fill;
      fill();
    }
    if (nodeOptions.length>1 && availableApis.length) form(tr('New connection','Новая связь'),[
      ['source',tr('Source service','Исходный сервис'),nodeOptions],['target',tr('Target API','Целевой API'),apiOptions(availableApis)],
      ['transport',tr('Transport','Транспорт'),['REST','KAFKA','GRPC','RABBITMQ'].map(v=>option(v,v))],
      ['host',tr('Host','Хост'),''],['port',tr('Port','Порт'),'8080'],['endpoint',tr('Endpoint','Конечная точка'),'/']
    ], values=>{
      const target = availableApis.find(a=>a.id===values.target);
      return {connectionId:crypto.randomUUID(),connection:{environment,sourceServiceId:values.source,
        targetServiceId:target.serviceId,targetApiId:target.id,transportType:values.transport,
        connectionSettings:{host:values.host,port:Number(values.port),target_endpoint:values.endpoint}}};
    });
    const editable = graph.edges.filter(edge=>!proposals.some(p=>p.id===edge.id));
    if (remainingApis.length) form(tr('Remove API version','Удалить версию API'),[
      ['api','API',apiOptions(remainingApis)]
    ], values=>({connectionId:values.api,deletion:'DELETE_API_VERSION'}));
    if (editable.length) {
      form(tr('Remove connection','Удалить связь'),[
        ['edge',tr('Connection','Связь'),editable.map(e=>option(e.id,nodeName(e.source)+' → '+nodeName(e.target)+' · '+e.targetApi))]
      ], values=>({connectionId:values.edge,deletion:'DELETE_CONNECTION'}));
      const mappingForm = form(tr('Change mapping','Изменить маппинг'),[
        ['edge',tr('Connection','Связь'),editable.map(e=>option(e.id,nodeName(e.source)+' → '+nodeName(e.target)+' · '+e.targetApi))],
        ['mapping',tr('Mapping rules (JSON)','Правила маппинга (JSON)'),{json:'null'}]
      ], values=>({connectionId:values.edge,mapping:{mappingRules:JSON.parse(values.mapping)}}));
      const fill = () => {
        const edge = editable.find(item=>item.id===mappingForm.elements.edge.value);
        mappingForm.elements.mapping.value = JSON.stringify(edge.mappingRules ?? {target_api:edge.targetApi,transformations:[]},null,2);
      };
      mappingForm.elements.edge.onchange = fill;
      fill();
      const suggestions=document.createElement('button');
      suggestions.type='button';
      suggestions.textContent=tr('Suggest direct mappings','Предложить прямые соответствия');
      suggestions.onclick=async ()=>{
        const selected=mappingForm.elements.edge.value;
        try {
          const response=await request(projectBase()+'/connections/'+selected+'/mapping-suggestions');
          const plan=await response.json();
          if (mappingForm.elements.edge.value!==selected) return;
          if (!plan.transformations.length) return feedback(tr('No mapping suggestions for these schemas.','Для этих схем нет предложений маппинга.'));
          mappingForm.elements.mapping.value=JSON.stringify(plan,null,2);
        } catch (e) { feedback(e.message); }
      };
      mappingForm.append(suggestions);
      const sample=document.createElement('textarea');
      sample.setAttribute('aria-label',tr('Example input JSON','Пример входного JSON'));
      sample.placeholder='{"rubles":12.345}';
      const output=document.createElement('pre');
      const preview=document.createElement('button');
      preview.type='button';
      preview.textContent=tr('Preview mapped JSON','Показать результат маппинга');
      preview.onclick=async ()=>{
        output.textContent='';
        try {
          const response=await request(projectBase()+'/connections/'+mappingForm.elements.edge.value+'/mapping-preview',{
            method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
              input:JSON.parse(sample.value),mapping:JSON.parse(mappingForm.elements.mapping.value)
            })
          });
          output.textContent=JSON.stringify(await response.json(),null,2);
        } catch (e) { feedback(e.message); }
      };
      mappingForm.append(sample,preview,output);
    }
  }
  $('compare').onclick = async () => {
    const id = $('baselines').value;
    if (!id) return;
    try {
      const result = await (await request(projectBase()+'/change-sets/'+id+'/preview')).json();
      if (id !== $('baselines').value) return;
      const container = $('differences');
      $('graph').hidden = true;
      const activeSpec = spec;
      container.textContent = result.stale
        ? tr('Changed objects: ','Изменено объектов: ')+result.changes.length
        : tr('Architecture unchanged.', 'Архитектура не изменилась.');
      if (result.stale && !compared && result.proposals.length) {
        const resolutions = document.createElement('fieldset');
        const legend = document.createElement('legend');
        legend.textContent = tr('Omit from the rebased draft', 'Исключить из черновика на новой базе');
        resolutions.append(legend);
        for (const proposal of result.proposals) {
          const label = document.createElement('label');
          const omit = document.createElement('input');
          omit.type = 'checkbox';
          omit.value = proposal.id;
          label.append(omit, proposal.operation+' · '+(proposal.targetApi ?? proposal.name ?? proposal.id));
          resolutions.append(label);
        }
        const rebase = document.createElement('button');
        rebase.textContent = tr('Rebase proposals', 'Перенести предложения на новую базу');
        rebase.onclick = async () => {
          rebase.disabled = true;
          try {
            const options = new URLSearchParams();
            for (const omit of resolutions.querySelectorAll('input:checked')) options.append('discard',omit.value);
            const query = options.size ? '?'+options : '';
            const response = await window.SDDP.sessionFetch(projectBase()+'/change-sets/'+id+'/rebase'+query, {method:'POST'});
            const body = await response.json();
            if (!response.ok) {
              const fallback = response.status === 409
                ? tr('A referenced object changed or the new baseline already has proposals.',
                     'Связанный объект изменился или новая база уже содержит предложения.')
                : failed;
              throw Error(body.detail || body.message || fallback);
            }
            if (spec !== activeSpec || id !== $('baselines').value) return;
            await baselines(body.id);
            if (spec === activeSpec && $('baselines').value === body.id) $('compare').click();
          } catch (e) {
            if (spec === activeSpec && id === $('baselines').value) feedback(e.message);
          } finally {
            rebase.disabled = false;
          }
        };
        container.append(resolutions,rebase);
      }
      for (const edge of result.proposals) {
        const proposed = document.createElement(edge.matches ? 'section' : 'pre');
        proposed.dataset.changeSummary = '';
        const label = edge.operation === 'REBIND_TARGET'
          ? tr('Proposed version','Предложенная версия')
          : edge.operation;
        const target = edge.targetApi ?? (edge.name ? edge.name+' v'+edge.version : edge.id);
        if (edge.matches) {
          const title=document.createElement('h3');
          title.textContent=tr('Proposed design for ','Предложение для окружения ')+edge.environment;
          const details=document.createElement('details');
          const summary=document.createElement('summary');
          summary.textContent=tr('Proposal details','Подробности предложения');
          const raw=document.createElement('pre');
          raw.textContent=JSON.stringify(edge.design,null,2);
          details.append(summary,raw);
          proposed.append(title,designMatches(edge.matches,null,edge.environment),details);
        } else proposed.textContent = label+' · '+target+'\n'+JSON.stringify(edge,null,2);
        container.append(proposed);
        if (!compared) {
          const discard = document.createElement('button');
          discard.className = 'secondary';
          discard.textContent = tr('Discard proposal','Отменить предложение');
          discard.onclick = async () => {
            if (!confirm(tr('Discard the proposed version?', 'Отменить предложенную версию?'))) return;
            try {
              await request(projectBase()+'/change-sets/'+id+'/operations/'+edge.id,{method:'DELETE'});
              if (id === $('baselines').value) $('compare').click();
            } catch (e) { feedback(e.message); }
          };
          container.append(discard);
        }
      }
      if (!result.stale) {
        const env = window.SDDP.state.environment;
        const [graph,apis] = await Promise.all([
          window.SDDP.api(projectBase()+'/topology?environment='+encodeURIComponent(env)),
          window.SDDP.api(projectBase()+'/apis')
        ]);
        if (id !== $('baselines').value) return;
        const route = projectBase()+'/change-sets/'+id;
        const proposals = result.proposals.filter(p=>p.environment===env);
        const draftNodes=proposals.flatMap(edge=>edge.design ? [
          {id:edge.source,name:edge.design.sourceService,serviceType:'CORE'},
          {id:edge.target,name:edge.design.targetService,serviceType:'CORE'}
        ] : []).filter(node=>node.id && !graph.nodes.some(existing=>existing.id===node.id));
        const edges = new Map(graph.edges.map(edge=>[edge.id,edge]));
        proposals.filter(edge=>edge.hasConnection!==false).forEach(edge=>edges.set(edge.id,{...edges.get(edge.id),...edge}));
        $('graph').hidden = false;
        const filter = document.createElement('label');
        const relatedOnly = document.createElement('input');
        relatedOnly.type = 'checkbox';
        filter.append(relatedOnly,tr(' Proposed objects only',' Только объекты из предложений'));
        container.append(filter);
        const showGraph = () => {
          const marked=new Set((healthReport?.findings ?? [])
            .filter(entry=>entry.finding.status==='VIOLATION').map(entry=>entry.graphObject));
          const related = new Set([
            ...proposals.flatMap(edge=>[edge.source,edge.target]),
            ...result.proposals.filter(p=>p.operation==='ADD_API_VERSION').map(p=>p.serviceId)
          ]);
          window.dispatchEvent(new CustomEvent('sddp:graph-data',{detail:{
            nodes:[...graph.nodes,...draftNodes].filter(n=>!relatedOnly.checked || related.has(n.id))
              .map(n=>({id:n.id,label:(marked.has(n.id) ? '⚠ ' : '')+n.name,kind:n.serviceType.toLowerCase()})),
            edges:[...edges.values()].filter(e=>!relatedOnly.checked || e.operation)
              .map(e=>({id:e.id,source:e.source,target:e.target,
                label:(e.design ? (e.design.connectionId ? '~ ' : '+ ')
                  : ({ADD_CONNECTION:'+ ',DELETE_CONNECTION:'− ',REBIND_TARGET:'~ ',UPDATE_MAPPING:'~ '}[e.operation] ?? ''))+
                  (e.targetApi ?? e.transportType),
                kind:e.operation==='DELETE_CONNECTION' ? 'error' : e.operation ? 'warn' : ''}))
          }}));
        };
        relatedOnly.onchange = showGraph;
        showGraph();
        const validate = document.createElement('button');
        validate.textContent = tr('Check IR','Проверить IR');
        validate.onclick = async () => {
          validate.disabled = true;
          try {
            const manifest = await (await request(route+'/ir?environment='+encodeURIComponent(env))).json();
            if (!container.contains(validate)) return;
            const output = document.createElement('pre');
            output.textContent = JSON.stringify(manifest,null,2);
            container.querySelector('[data-ir]')?.remove();
            output.dataset.ir = '';
            validate.after(output);
          } catch (e) { feedback(e.message); }
          finally { validate.disabled = false; }
        };
        container.append(validate);
        const checks=document.createElement('button');
        checks.textContent=tr('Run global checks','Запустить общие проверки');
        checks.onclick=async ()=>{
          checks.disabled=true;
          try {
            const query='?environment='+encodeURIComponent(env);
            const checkedVersion=spec.version;
            const [health,impact]=await Promise.all([
              request(route+'/health/runs'+query+'&revision='+checkedVersion,{method:'POST'}).then(response=>response.json()),
              request(route+'/impact').then(response=>response.json())
            ]);
            if (!container.contains(checks) || spec.version!==checkedVersion) return;
            healthReport=health;
            placeDiagnostics();
            showGraph();
            const report=document.createElement('section');
            report.dataset.checkReport='';
            const heading=document.createElement('h3');
            heading.textContent=tr('Architecture Health','Состояние архитектуры');
            const detail=document.createElement('p');
            detail.textContent=env+' · v'+health.revision+' · '+health.policyVersion+' · '+new Date(health.checkedAt).toLocaleString()
              +' · '+Object.entries(health.totals).map(([key,value])=>key+': '+value).join(' · ');
            const list=document.createElement('ul');
            const history=document.createElement('details');
            const historyTitle=document.createElement('summary');
            historyTitle.textContent=tr('Check history','История проверок');
            const runs=document.createElement('ul');
            history.append(historyTitle,runs);
            history.ontoggle=async ()=>{
              if (!history.open) return;
              try {
                const entries=await (await request(route+'/health/runs')).json();
                runs.replaceChildren(...entries.map(entry=>{
                  const li=document.createElement('li');
                  li.textContent=new Date(entry.checkedAt).toLocaleString()+' · '+entry.environment+
                    ' · v'+entry.revision+' · '+entry.policyVersion+' · '+
                    Object.entries(entry.totals).map(([key,value])=>key+': '+value).join(' · ');
                  return li;
                }));
              } catch(e) { feedback(e.message); }
            };
            report.append(heading,detail,history,list);
            for (const {finding,blocks,graphObject} of health.findings) {
              const row=document.createElement('li');
              row.textContent=[finding.status,finding.code,finding.source,finding.recommendation].filter(Boolean).join(' · ');
              for (const id of blocks) {
                const link=document.createElement('button');
                link.textContent=tr('Show RFC block','Показать блок RFC');
                link.onclick=()=>{
                  showTab(tabs[0]);
                  [...$('fields').children].find(element=>element.dataset.blockId===id)?.scrollIntoView({block:'center'});
                };
                const fix=document.createElement('button');
                fix.textContent=tr('Fix with AI','Исправить с AI');
                fix.onclick=()=>{
                  showTab(tabs[0]);
                  prepareAiFix?.(id,{changeSet:health.changeSet,code:finding.code,source:finding.source});
                };
                if (prepareAiFix && finding.status==='VIOLATION') row.append(' ',fix);
                row.append(' ',link);
              }
              if (graphObject) {
                const link=document.createElement('button');
                link.textContent=tr('Show on graph','Показать на графе');
                link.onclick=()=>{
                  relatedOnly.checked=false;
                  showGraph();
                  $('graph').scrollIntoView({block:'center'});
                  const node=[...$('graph').querySelectorAll('[data-id]')].find(element=>element.dataset.id===graphObject);
                  node?.focus();
                };
                row.append(' ',link);
              }
              list.append(row);
            }
            for (const item of impact) {
              const row=document.createElement('li');
              row.textContent=tr('Consumer','Потребитель')+' · '+item.consumer+' · '+item.environment+
                ' · '+(item.dependency==='INDIRECT'
                  ? tr('Potential upstream impact','Возможное косвенное влияние')
                  : tr('Direct dependency','Прямая зависимость'))+
                ' · '+tr('mapping rules','правила маппинга')+': '+item.mapping_rules;
              if (item.path?.length) row.append(' · '+[
                ...item.path.map(step=>step.consumer),item.path.at(-1).provider
              ].join(' → '));
              if (item.mapping_fields?.length) row.append(' · '+item.mapping_fields.map(field=>
                [field.from,field.to].filter(Boolean).join(' → ')).join(', '));
              for (const reference of item.rfcs ?? []) {
                const link=document.createElement('a');
                link.href='/specifications.html?'+new URLSearchParams({projectId:window.SDDP.state.projectId,
                  specification:reference.spec_id,environment:item.environment,connection:reference.connection_id});
                link.textContent=reference.requirement_key+' · '+reference.title;
                row.append(' · ',link);
              }
              for (const owner of item.owners ?? []) {
                const label=tr('Owner','Владелец')+': '+owner.name;
                if (owner.url) {
                  const link=document.createElement('a');
                  link.href=owner.url;
                  link.textContent=label;
                  row.append(' · ',link);
                } else row.append(' · '+label);
              }
              list.append(row);
            }
            container.querySelector('[data-check-report]')?.remove();
            checks.after(report);
          } catch (e) { feedback(e.message); }
          finally { checks.disabled=false; }
        };
        container.append(checks);
        if (!compared) {
        if (!result.proposals.some(p=>p.operation==='ADD_DEV_INTEGRATION')) {
          window.SDDP.api(projectBase()+'/features').then(features=>{
            if (features.design && spec===activeSpec && $('baselines').value===id && container.contains(checks))
              devDesignForm(container,route,activeSpec,id,graph,apis,env);
          }).catch(()=>{});
        }
        architectureBlockForm(container,id,graph,apis);
        draftForms(container,route,graph,apis,result.proposals,env);
        for (const edge of graph.edges) {
          if (result.proposals.some(p=>p.id===edge.id)) continue;
          const current = apis.find(a=>a.id===edge.targetApiId);
          if (!current) continue;
          const versions = apis.filter(a=>a.serviceId===current.serviceId && a.name===current.name &&
            a.pattern===current.pattern && a.id!==current.id);
          if (!versions.length) continue;
          const row = document.createElement('div');
          row.className = 'button-row';
          const label = env+' · '+edge.targetApi+' · '+edge.id.slice(0,8);
          const select = document.createElement('select');
          select.setAttribute('aria-label',label);
          versions.forEach(a=>select.add(new Option(a.version,a.id)));
          const propose = document.createElement('button');
          propose.textContent = tr('Propose version','Предложить версию');
          propose.onclick = async () => {
            propose.disabled = true;
            try {
              await request(projectBase()+'/change-sets/'+id+'/operations',{
                method:'POST', headers:{'Content-Type':'application/json'},
                body:JSON.stringify({connectionId:edge.id,rebind:{expectedTargetApiId:current.id,targetApiId:select.value}})
              });
              if (id === $('baselines').value) $('compare').click();
            } catch (e) { feedback(e.message); propose.disabled = false; }
          };
          row.append(label,select,propose);
          container.append(row);
        }
        }
      }
      for (const change of result.changes) {
        const row = document.createElement('details');
        row.dataset.changeSummary = '';
        const title = document.createElement('summary');
        const item = change.current || change.before;
        title.textContent = (!change.before ? '+ ' : !change.current ? '− ' : '~ ')+
          change.collection+' · '+(item.name || item.code || change.id);
        if (change.affectedEnvironments?.length) {
          title.textContent += ' · '+tr('Used in ', 'Используется в ')+change.affectedEnvironments.join(', ');
        }
        const text = document.createElement('pre');
        text.textContent = JSON.stringify(change.before,null,2)+'\n→\n'+JSON.stringify(change.current,null,2);
        row.append(title,text);
        container.append(row);
      }
    } catch (e) { feedback(e.message); }
  };

  async function open(id, version) {
    if (accessLost || liveEditor) return;
    if (saving || loading || !confirmDiscard()) {
      if (spec) $('versions').value = spec.version;
      return;
    }
    loading = true;
    clearTimeout(timer);
    $('fields').inert = true;
    try {
      const url = base + '/' + id;
      const response = await request(url);
      const latest = await response.json();
      const history = await (await request(url + '/revisions')).json();
      const old = version && Number(version) !== latest.version;
      spec = old ? await (await request(url + '?version=' + version)).json() : latest;
      aiRequest?.abort();
      healthReport=undefined;
      $('ai-tools').hidden=true;
      $('ai-form').replaceChildren();
      $('ai-preview').replaceChildren();
      baseDocument = structuredClone(spec.document);
      dirty = false;
      etag = response.headers.get('etag');
      $('name').textContent = spec.title;
      $('document-status').textContent = spec.status;
      $('versions').replaceChildren(...history.map(r => new Option('v' + r.version + ' · ' + r.author,r.version)));
      $('versions').value = spec.version;
      compared = old ? latest : null;
      $('collaboration-tools').hidden=!spec.collaboration || !!old;
      $('collaboration-start').disabled=false;
      $('collaboration-save').hidden=true;
      $('mode').disabled=false;
      $('versions').disabled=false;
      $('architecture-panel').inert=false;
      draw();
      loadAiTools().catch(()=>{});
      $('capture').disabled = !!old;
      $('differences').replaceChildren();
      $('graph').hidden = true;
      $('baselines').replaceChildren();
      $('compare').disabled = true;
      await baselines();
      $('workspace').hidden = false;
      const previousLink = document.getElementById('requirement-link');
      previousLink?.remove();
      const connection = new URLSearchParams(location.search).get('connection');
      if (connection && !old) {
        const form = document.createElement('form');
        form.id = 'requirement-link';
        form.className = 'button-row';
        const field = document.createElement('input');
        field.required = true;
        field.pattern = '[A-Za-z0-9][A-Za-z0-9._\\-]{0,79}';
        field.placeholder = 'REQ-001';
        field.setAttribute('aria-label',tr('Requirement ID','ID требования'));
        const submit = document.createElement('button');
        submit.textContent = tr('Link connection to requirement','Связать с требованием');
        form.onsubmit = async event => {
          event.preventDefault();
          submit.disabled = true;
          try {
            await request(url+'/connection-requirements',{method:'POST',headers:{'Content-Type':'application/json'},
              body:JSON.stringify({connectionId:connection,requirementKey:field.value})});
            feedback(tr('Requirement linked','Требование привязано'));
          } catch (e) { feedback(e.message); }
          finally { submit.disabled = false; }
        };
        form.append(field,submit);
        $('workspace').prepend(form);
      }
      feedback(old ? tr('Read only. Latest changes below each block.', 'Только чтение. Под блоками показаны отличия последней версии.') : saved);
    } catch (e) { feedback(e.message); }
    finally { loading = false; $('fields').inert = false; }
  }

  async function list() {
    const items = await (await request(base)).json();
    if (!items.length) {
      const empty = document.createElement('p');
      empty.className = 'empty-state';
      empty.textContent = tr('No specifications yet.','Спецификаций пока нет.');
      $('list').replaceChildren(empty);
      return;
    }
    $('list').replaceChildren(...items.map(item => {
      const button = document.createElement('button');
      button.className = 'secondary';
      button.textContent = item.title;
      button.onclick = () => open(item.id);
      return button;
    }));
  }

  $('knowledge-label').textContent=tr('Search project knowledge','Поиск по знаниям проекта');
  $('knowledge-submit').textContent=tr('Search','Найти');
  $('knowledge-mode').setAttribute('aria-label',tr('Search mode','Режим поиска'));
  $('knowledge-mode').replaceChildren(new Option(tr('Text','Текстовый'),'TEXT'),
    new Option(tr('Semantic','Семантический'),'SEMANTIC'));
  $('knowledge-refresh').textContent=tr('Refresh semantic index','Обновить семантический индекс');
  $('knowledge-rebuild').textContent=tr('Rebuild index','Перестроить индекс');
  $('knowledge-cancel').textContent=tr('Stop indexing','Остановить индексацию');
  let monitor=0;
  async function semanticJob(action) {
    const project=projectBase();
    const current=++monitor;
    let showProgress=Boolean(action);
    const endpoint=project+'/knowledge/semantic';
    try {
      if (action) await request(endpoint+'?action='+action,{method:'POST'});
      while (current===monitor && project===projectBase()) {
        const state=await (await request(endpoint)).json();
        if (current!==monitor || project!==projectBase()) return;
        const running=state.jobState==='RUNNING';
        $('knowledge-mode').hidden=!state.enabled;
        $('knowledge-refresh').hidden=$('knowledge-rebuild').hidden=!state.canRefresh || running;
        $('knowledge-cancel').hidden=!state.canRefresh || !running;
        if (state.jobState==='FAILED') feedback(tr('Indexing failed. Retry refresh.','Ошибка индексации. Повторите обновление.'));
        else if (showProgress || running) {
          showProgress=true;
          feedback(tr('Indexed passages','Проиндексировано фрагментов')+' '+(state.total-state.pending)+' / '+state.total);
        }
        if (!running) return;
        await new Promise(resolve=>setTimeout(resolve,2000));
      }
    } catch(e) { if (current===monitor) feedback(e.message); }
  }
  $('knowledge-refresh').onclick=()=>semanticJob('START');
  $('knowledge-cancel').onclick=()=>semanticJob('CANCEL');
  $('knowledge-rebuild').onclick=()=>{
    if (confirm(tr('Clear this project index and rebuild it? Search will be unavailable until completion.',
      'Удалить индекс проекта и построить заново? До завершения семантический поиск будет недоступен.')))
      semanticJob('REBUILD');
  };
  $('knowledge-search').onsubmit=async event=>{
    event.preventDefault();
    const project=projectBase();
    const q=encodeURIComponent($('knowledge-query').value.trim());
    const output=$('knowledge-results');
    const semantic=$('knowledge-mode').value==='SEMANTIC';
    $('knowledge-submit').disabled=true;
    $('knowledge-refresh').disabled=true;
    try {
      output.replaceChildren();
      let results;
      if (semantic) {
        const response=await window.SDDP.sessionFetch(project+'/knowledge/search?mode=SEMANTIC&q='+q);
        if (response.status===422) throw Error(tr('Model dimensions changed. Rebuild the index.',
          'Размерность модели изменилась. Перестройте индекс.'));
        if (response.status===409) throw Error(tr('Refresh the semantic index and try again.',
          'Обновите семантический индекс и повторите поиск.'));
        if (!response.ok) throw Error(await window.SDDP.errorMessage(response));
        results=await response.json();
      } else {
        const [documents,knowledge]=await Promise.all([
          request(project+'/specifications/search?q='+q).then(response=>response.json()),
          request(project+'/knowledge/search?q='+q).then(response=>response.json())
        ]);
        results=[...documents,...knowledge];
      }
      if (project!==projectBase()) return;
      const projectId=window.SDDP.state.projectId;
      const url=(page,params)=>'/' + page + '.html?'+new URLSearchParams({projectId,...params});
      for (const result of results) {
        const row=document.createElement('li');
        if (result.kind==='GLOSSARY' || result.kind==='STANDARD') {
          const entry=document.createElement('details');
          const title=document.createElement('summary');
          title.textContent=result.title+' · '+result.kind;
          entry.append(title);
          entry.ontoggle=async ()=>{
            if (!entry.open || entry.children.length>1) return;
            try {
              const value=await (await request(project+'/knowledge/'+encodeURIComponent(result.id))).json();
              const text=document.createElement('pre');
              text.textContent=value.content;
              entry.append(text);
            } catch(e) { feedback(e.message); }
          };
          row.append(entry);
        } else {
          const link=document.createElement('a');
          link.href=result.kind==='SERVICE' ? url('service',{serviceId:result.id})
            : result.kind==='API' ? url('api',{serviceId:result.service_id,apiId:result.id})
            : result.kind==='CONNECTION' ? url('graph',{environment:result.excerpt,connection:result.id})
            : url('specifications',{specification:result.id});
          link.textContent=result.title;
          row.append(link);
        }
        if (result.excerpt) row.append(' · '+result.excerpt);
        output.append(row);
      }
      if (!output.childElementCount) feedback(tr('No matching entries','Совпадений нет'));
    } catch(e) { feedback(e.message); }
    finally {
      $('knowledge-submit').disabled=false;
      $('knowledge-refresh').disabled=false;
    }
  };

  $('create').onsubmit = async event => {
    event.preventDefault();
    if (saving || loading || dirty) return feedback(tr('Wait for save or reload first.', 'Дождитесь сохранения или перезагрузите документ.'));
    $('submit').disabled = true;
    try {
      const response = await request(base, {method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({title:$('title').value, template:$('template').value, russian:window.I18N.language === 'ru'})});
      $('title').value = '';
      await list();
      await open((await response.json()).id);
    } catch (e) { feedback(e.message); }
    finally { $('submit').disabled = false; }
  };
  $('versions').onchange = () => open(spec.id, $('versions').value);
  $('reload').onclick = () => open(spec.id);
  $('export').onclick = () => {
    const text = spec.document.blocks.map(b=>b.markdown).join('\n\n');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([text],{type:'text/markdown'}));
    link.download = spec.id + '.md';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  window.addEventListener('beforeunload', e => { if (dirty) e.preventDefault(); });
  onContextChange(() => location.assign(projectUrl()));
  onReady(() => {
    if (!requireProject()) return;
    base = projectBase() + '/specifications';
    semanticJob();
    $('back').href = projectUrl();
    $('architecture').textContent = tr('Architecture history','История архитектуры');
    $('ai-heading').textContent = tr('AI skills','Навыки AI');
    $('specification-tab').textContent = tr('Specification','Спецификация');
    $('contracts-tab').textContent = tr('Contracts','Контракты');
    $('changes-tab').textContent = tr('Changes','Изменения');
    $('reviews-tab').textContent = tr('Reviews','Согласования');
    const featuresReady=window.SDDP.api(projectBase()+'/features').then(features=>{
      $('reviews-tab').hidden=!features.reviews;
      return features.reviews;
    }).catch(()=>false);
    $('graph').setAttribute('aria-label',tr('Topology preview','Предпросмотр топологии'));
    $('capture').textContent = tr('Capture baseline','Зафиксировать базу');
    $('baselines').setAttribute('aria-label',tr('Baseline','База сравнения'));
    $('compare').textContent = tr('Compare with project','Сравнить с проектом');
    $('back').textContent = tr('← Project','← Проект');
    $('heading').textContent = tr('Specifications','Спецификации');
    $('title').placeholder = tr('Specification title','Название спецификации');
    $('title').setAttribute('aria-label',$('title').placeholder);
    $('versions').setAttribute('aria-label',tr('Revision','Редакция'));
    $('template').setAttribute('aria-label',tr('Template','Шаблон'));
    $('template').replaceChildren(new Option('Feature RFC','feature-rfc'), new Option('ADR','adr'),
      new Option(tr('Integration Specification','Спецификация интеграции'),'integration'),
      new Option(tr('Change Request','Запрос изменений'),'change-request'));
    $('submit').textContent = tr('Create','Создать');
    $('submit').disabled = false;
    const connection = new URLSearchParams(location.search).get('connection');
    const specification = new URLSearchParams(location.search).get('specification');
    if (specification && /^[0-9a-f-]{36}$/i.test(specification)) {
      const selectedReview=new URLSearchParams(location.search).get('review');
      Promise.all([open(specification),featuresReady]).then(([,reviewsEnabled])=>{
        if (selectedReview && reviewsEnabled && spec?.id===specification) showTab($('reviews-tab'));
      }).catch(e=>feedback(e.message));
    }
    if (connection) window.SDDP.api(projectBase()+'/topology?environment='+encodeURIComponent(window.SDDP.state.environment))
      .then(graph=>{
        const edge = graph.edges.find(item=>item.id===connection);
        const name = id=>graph.nodes.find(node=>node.id===id)?.name;
        if (edge && !$('title').value) $('title').value = (name(edge.source)+' → '+name(edge.target)).slice(0,240);
      }).catch(e=>feedback(e.message));
    $('reload').textContent = tr('Reload latest','Загрузить последнюю версию');
    $('collaboration-start').textContent = tr('Join live draft','Открыть общий черновик');
    $('collaboration-save').textContent = tr('Save live revision','Сохранить общую редакцию');
    list().catch(e=>feedback(e.message));
  });
})();
