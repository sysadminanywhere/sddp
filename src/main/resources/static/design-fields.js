(() => {
  const tr = (en, ru) => window.I18N.language === 'ru' ? ru : en;
  const fields = [
    ['sourceService','Source service','Сервис-источник',120],
    ['targetService','Target service','Целевой сервис',120],
    ['apiName','API name','Имя API',80],['apiVersion','API version','Версия API',50],
    ['requestSchema','Request schema (JSON)','Схема запроса (JSON)'],
    ['responseSchema','Response schema (JSON)','Схема ответа (JSON)'],
    ['host','Host','Хост',253],['port','Port','Порт'],['path','Path','Путь',512],
    ['assumptions','Assumptions','Допущения',2000],
  ];
  const identifiers = [
    ['sourceServiceId','Source service UUID','UUID сервиса-источника'],
    ['targetServiceId','Target service UUID','UUID целевого сервиса'],
    ['targetApiId','Target API UUID','UUID целевого API'],
    ['connectionId','DEV connection UUID','UUID связи DEV'],
  ];

  function append(form, design, matching=false) {
    for (const [name,en,ru,limit] of fields) {
      const label=document.createElement('label');
      const isSchema=name.endsWith('Schema');
      const field=document.createElement(isSchema || name==='assumptions' ? 'textarea' : 'input');
      field.name=name;
      field.required=!['responseSchema','assumptions'].includes(name);
      if (limit) field.maxLength=limit;
      if (name==='port') {
        field.type='number';
        field.min='1';
        field.max='65535';
      }
      field.value=isSchema ? (design[name] ? JSON.stringify(design[name],null,2) : '') : (design[name] ?? '');
      label.append(tr(en,ru),field);
      form.append(label);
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
    for (const [key] of identifiers) {
      const id=data.has(key) ? data.get(key).trim() : original[key];
      if (id) design[key]=id;
    }
    return design;
  }

  window.SDDP.designFields={append,read};
})();
