(() => {
  const tr = (en, ru) => window.I18N.language === 'ru' ? ru : en;
  const fields = [
    ['sourceService','Source service','Сервис-источник',120],
    ['targetService','Target service','Целевой сервис',120],
    ['apiName','API name','Имя API',80],['apiVersion','API version','Версия API',50],
    ['requestSchema','Request schema (JSON)','Схема запроса (JSON)'],
    ['responseSchema','Response schema (JSON)','Схема ответа (JSON)'],
    ['host','Host','Хост',253],['port','Port','Порт'],['path','Path','Путь',512],
    ['mappingRules','Mapping rules (JSON)','Правила маппинга (JSON)'],
    ['assumptions','Assumptions','Допущения',2000],
  ];
  const identifiers = [
    ['sourceServiceId','Source service UUID','UUID сервиса-источника'],
    ['targetServiceId','Target service UUID','UUID целевого сервиса'],
    ['targetApiId','Target API UUID','UUID целевого API'],
    ['connectionId','DEV connection UUID','UUID связи DEV'],
  ];

  const evidenceFields={sourceService:'source',targetService:'target',apiName:'api',host:'connection'};

  function showEvidence(container,evidence,role) {
    const item=evidence?.[role];
    const section=document.createElement('div');
    section.dataset.designEvidence=role;
    for (const [label,items,empty] of [
      [tr('Sources','Источники'),(item?.sources ?? []).map(source=>{
        if (source.kind==='PROMPT') return tr('Request and clarifications','Запрос и уточнения');
        if (source.kind==='ARCHITECTURE') return tr('Compared architecture','Сравниваемая архитектура');
        const kinds={RFC:'RFC',API:'API',STANDARD:tr('Standard','Стандарт'),GLOSSARY:tr('Glossary','Глоссарий'),
          SERVICE:tr('Service','Сервис'),CONNECTION:tr('Connection','Связь')};
        const version=source.version && (source.kind==='CONNECTION' ? source.version : 'v'+source.version);
        return [kinds[source.kind],source.label,version,source.id].filter(Boolean).join(' · ');
      }),tr('None cited','Нет ссылок')],
      [tr('AI assumptions','Допущения ИИ'),item?.assumptions ?? [],tr('None stated','Не указаны')],
    ]) {
      const line=document.createElement('p');
      line.textContent=label+' · '+(items.length ? items.join(' · ') : empty);
      section.append(line);
    }
    container.append(section);
  }

  function ask(container,questions,previous,continueWith) {
    const form=document.createElement('form');
    form.className='form';
    const heading=document.createElement('h3');
    heading.textContent=tr('Clarification needed','Нужно уточнение');
    const list=document.createElement('ol');
    for (const question of questions) {
      const row=document.createElement('li');
      row.textContent=question;
      list.append(row);
    }
    const label=document.createElement('label');
    const answer=document.createElement('textarea');
    const prefix=[previous,questions.join('\n')].filter(Boolean).join('\n\n')+'\n';
    answer.required=true;
    answer.maxLength=Math.max(0,4000-prefix.length);
    label.append(tr('Your clarification','Ваше уточнение'),answer);
    const submit=document.createElement('button');
    submit.textContent=tr('Continue with clarification','Продолжить с уточнением');
    form.append(heading,list,label,submit);
    if (!answer.maxLength) {
      submit.disabled=true;
      const help=document.createElement('p');
      help.textContent=tr('Add the relevant details to the original request and generate a new preview.',
        'Внесите нужные сведения в исходный запрос и подготовьте новый предпросмотр.');
      form.append(help);
    }
    form.onsubmit=event=>{
      event.preventDefault();
      if (answer.value.trim()) continueWith(prefix+answer.value.trim());
    };
    container.replaceChildren(form);
    answer.focus();
  }

  function append(form, design, matching=false, evidence) {
    for (const [name,en,ru,limit] of fields) {
      const label=document.createElement('label');
      const isJson=name.endsWith('Schema') || name==='mappingRules';
      const field=document.createElement(isJson || name==='assumptions' ? 'textarea' : 'input');
      field.name=name;
      field.required=!['responseSchema','assumptions','mappingRules'].includes(name);
      if (limit) field.maxLength=limit;
      if (name==='port') {
        field.type='number';
        field.min='1';
        field.max='65535';
      }
      field.value=isJson ? (design[name] ? JSON.stringify(design[name],null,2) : '') : (design[name] ?? '');
      label.append(tr(en,ru),field);
      form.append(label);
      if (evidenceFields[name]) showEvidence(form,evidence,evidenceFields[name]);
    }
    if (matching) {
      const group=document.createElement('fieldset');
      const legend=document.createElement('legend');
      legend.textContent=tr('Existing object identifiers','Идентификаторы существующих объектов');
      const help=document.createElement('p');
      help.textContent=tr('Leave an identifier blank to propose an addition.',
        'Оставьте идентификатор пустым, чтобы предложить добавление.');
      group.append(legend,help);
      for (const [name,en,ru] of identifiers) {
        const label=document.createElement('label');
        const input=document.createElement('input');
        input.name=name;
        input.value=design[name] ?? '';
        input.pattern='[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}';
        label.append(tr(en,ru),input);
        group.append(label);
      }
      form.append(group);
    }
  }

  function read(form,original={}) {
    const data=new FormData(form);
    const design=Object.fromEntries(fields.map(([name])=>[name,data.has(name) ? data.get(name) : original[name]]));
    for (const key of ['requestSchema','responseSchema']) {
      if (data.has(key)) design[key]=design[key].trim() ? window.SDDP.parseJson(design[key],key) : null;
    }
    if (data.has('port')) design.port=Number(design.port);
    if (data.has('mappingRules')) {
      const text=design.mappingRules.trim();
      design.mappingRules=text ? window.SDDP.parseJson(text,'mappingRules') : undefined;
    }
    for (const [key] of identifiers) {
      const id=data.has(key) ? data.get(key).trim() : original[key];
      if (id) design[key]=id;
    }
    return design;
  }

  window.SDDP.designFields={append,read,showEvidence,ask};
})();
