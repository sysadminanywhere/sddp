(() => {
  const { projectBase, projectUrl, requireProject, onReady, onContextChange } = window.SDDP;
  let rich = false, editors = [], compared = null;
  const $ = id => document.getElementById(id);
  const tr = (en, ru) => window.I18N.language === 'ru' ? ru : en;
  const feedback = message => $('feedback').textContent = message;
  const failed = tr('Request failed. Export local edits before reloading.', 'Ошибка запроса. Перед перезагрузкой выгрузите локальные изменения.');
  const saved = tr('Saved', 'Сохранено');
  let base, spec, etag, timer, dirty = false, saving = false, loading = false;
  const endpoint = () => base + '/' + spec.id;
  const confirmDiscard = () => !dirty || confirm(tr('Discard unsaved edits?', 'Отменить несохранённые изменения?'));

  async function request(url, options) {
    const response = await fetch(url, options);
    if (!response.ok) throw Error(failed + ' HTTP ' + response.status);
    return response;
  }

  async function save() {
    if (!dirty || saving || loading) return;
    saving = true;
    const body = JSON.stringify(spec.document);
    try {
      const result = await fetch(endpoint(), {
        method:'PATCH', body, headers:{'Content-Type':'application/json','If-Match':etag}
      });
      if (result.status === 412) {
        const latest = await (await request(endpoint())).json();
        renderComparison(latest);
        feedback(tr('Conflict. Compare and export before reloading.', 'Конфликт. Сравните и выгрузите текст до перезагрузки.'));
        return;
      }
      if (!result.ok) throw Error();
      const next = await result.json();
      etag = result.headers.get('etag');
      spec.version = next.version;
      $('versions').prepend(new Option('v' + next.version, next.version, true, true));
      dirty = body !== JSON.stringify(spec.document);
      if (dirty) schedule();
      else feedback(saved);
    } catch { feedback(failed); }
    finally { saving = false; }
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
      const name = tr('Block ','Блок ') + (index + 1);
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
          if (editor.normalized.trim() !== block.markdown.trim())
            $('notice').textContent = tr('Editing may normalize Markdown formatting. Use Markdown to preserve it.',
              'Визуальная правка может изменить форматирование. Для точного сохранения используйте Markdown.');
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
  }
  $('mode').onclick = () => { rich = !rich; draw(); };

  async function baselines(selected) {
    const active = spec;
    const sets = await (await request(endpoint()+'/change-sets')).json();
    if (spec !== active) return;
    $('baselines').replaceChildren(...sets.map(item => new Option(
      'v'+item.spec_version+' · '+new Date(item.created_at).toLocaleString(), item.id)));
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
  $('baselines').onchange = () => $('differences').replaceChildren();
  $('compare').onclick = async () => {
    const id = $('baselines').value;
    if (!id) return;
    try {
      const result = await (await request(projectBase()+'/change-sets/'+id+'/preview')).json();
      if (id !== $('baselines').value) return;
      const container = $('differences');
      const activeSpec = spec;
      container.textContent = result.stale
        ? tr('Changed objects: ','Изменено объектов: ')+result.changes.length
        : tr('Architecture unchanged.', 'Архитектура не изменилась.');
      if (result.stale && !compared && result.proposals.length) {
        const rebase = document.createElement('button');
        rebase.textContent = tr('Rebase proposals', 'Перенести предложения на новую базу');
        rebase.onclick = async () => {
          rebase.disabled = true;
          try {
            const response = await fetch(projectBase()+'/change-sets/'+id+'/rebase', {method:'POST'});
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
        container.append(rebase);
      }
      for (const edge of result.proposals) {
        const proposed = document.createElement('pre');
        const label = edge.operation === 'REBIND_TARGET'
          ? tr('Proposed version','Предложенная версия')
          : edge.operation;
        const target = edge.targetApi ?? (edge.name ? edge.name+' v'+edge.version : edge.id);
        proposed.textContent = label+' · '+target+'\n'+JSON.stringify(edge,null,2);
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
      if (!result.stale && !compared) {
        const env = window.SDDP.state.environment;
        const [graph,apis] = await Promise.all([
          window.SDDP.api(projectBase()+'/topology?environment='+encodeURIComponent(env)),
          window.SDDP.api(projectBase()+'/apis')
        ]);
        if (id !== $('baselines').value) return;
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
      for (const change of result.changes) {
        const row = document.createElement('details');
        const title = document.createElement('summary');
        const item = change.current || change.before;
        title.textContent = (!change.before ? '+ ' : !change.current ? '− ' : '~ ')+
          change.collection+' · '+(item.name || item.code || change.id);
        const text = document.createElement('pre');
        text.textContent = JSON.stringify(change.before,null,2)+'\n→\n'+JSON.stringify(change.current,null,2);
        row.append(title,text);
        container.append(row);
      }
    } catch (e) { feedback(e.message); }
  };

  async function open(id, version) {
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
      dirty = false;
      etag = response.headers.get('etag');
      $('name').textContent = spec.title;
      $('versions').replaceChildren(...history.map(r => new Option('v' + r.version + ' · ' + r.author,r.version)));
      $('versions').value = spec.version;
      compared = old ? latest : null;
      draw();
      $('capture').disabled = !!old;
      $('differences').replaceChildren();
      $('baselines').replaceChildren();
      $('compare').disabled = true;
      await baselines();
      $('workspace').hidden = false;
      feedback(old ? tr('Read only. Latest changes below each block.', 'Только чтение. Под блоками показаны отличия последней версии.') : saved);
    } catch (e) { feedback(e.message); }
    finally { loading = false; $('fields').inert = false; }
  }

  async function list() {
    const items = await (await request(base)).json();
    $('list').replaceChildren(...items.map(item => {
      const button = document.createElement('button');
      button.className = 'secondary';
      button.textContent = item.title;
      button.onclick = () => open(item.id);
      return button;
    }));
  }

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
    $('back').href = projectUrl();
    $('architecture').textContent = tr('Architecture history','История архитектуры');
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
    $('reload').textContent = tr('Reload latest','Загрузить последнюю версию');
    list().catch(e=>feedback(e.message));
  });
})();
