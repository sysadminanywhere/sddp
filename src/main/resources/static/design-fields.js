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

  function append(form, design) {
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
  }

  function read(form) {
    const data=new FormData(form);
    const design=Object.fromEntries(fields.map(([name])=>[name,data.get(name)]));
    for (const key of ['requestSchema','responseSchema'])
      design[key]=design[key].trim() ? window.SDDP.parseJson(design[key],key) : null;
    design.port=Number(design.port);
    return design;
  }

  window.SDDP.designFields={append,read};
})();
