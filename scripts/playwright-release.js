async page => {
  const origin = new URL(page.url()).origin;
  const url = path => new URL(path, origin).href;
  const receiveJson = async response => {
    if (!response.ok()) {
      throw new Error(response.status() + ' ' + response.url() + ': ' + await response.text());
    }
    return response.json();
  };
  const post = async (path, data) => receiveJson(
    await page.request.post(url(path), { data, headers: { Origin: origin } })
  );
  const expect = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const projectReady = async () => {
    await page.waitForFunction(() => typeof window.SDDP?.onReady === 'function');
    await page.evaluate(() => new Promise(resolve => window.SDDP.onReady(resolve)));
  };

  const projectName = 'browser-project-' + Date.now();
  await projectReady();
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  const activeTheme = page.locator('html');
  await page.getByRole('radio', { name: 'Dark', exact: true }).check();
  await page.getByRole('link', { name: 'Projects', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.reload();
  expect(await activeTheme.getAttribute('data-theme') === 'dark', 'Dark theme was not retained after reload');
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.getByRole('radio', { name: 'System', exact: true }).check();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  await page.getByRole('radio', { name: 'Light', exact: true }).check();
  await page.getByRole('link', { name: 'Projects', exact: true }).click();
  await projectReady();
  await page.getByRole('button', { name: 'New project', exact: true }).click();
  await page.getByRole('textbox', { name: 'System name' }).fill(projectName);
  const created = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/v1/projects' && response.request().method() === 'POST'
  );
  await page.getByRole('button', { name: 'Create project' }).click();
  const project = await receiveJson(await created);
  await page.getByRole('link', { name: projectName, exact: true }).waitFor();
  const searchProjects = page.getByRole('searchbox', { name: 'Search projects' });
  await searchProjects.fill(project.id);
  expect(await page.locator('#projectList tr').count() === 1, 'Search by project ID did not filter the directory');
  await page.reload();
  await projectReady();
  expect(await searchProjects.inputValue() === project.id, 'Project search was not retained after reload');
  await searchProjects.fill('');

  const base = '/api/v1/projects/' + project.id;
  const source = await post(base + '/services', { name: 'orders', serviceType: 'CORE' });
  const target = await post(base + '/services', { name: 'billing', serviceType: 'EXTERNAL' });
  const addApi = (service, name, field) => post(base + '/services/' + service.id + '/apis', {
    name, version: '1', pattern: 'REQUEST_RESPONSE',
    requestSchema: { type: 'object', properties: { [field]: { type: 'string' } }, required: [field] }
  });
  const sourceApi = await addApi(source, 'sendOrder', 'orderId');
  await page.goto(url('/service.html?projectId=' + project.id + '&serviceId=' + target.id));
  await page.getByText('Import OpenAPI', { exact: true }).click();
  await page.getByLabel('OpenAPI file (JSON or YAML)', { exact: true }).setInputFiles('docs/examples/orders.openapi.json');
  await page.getByRole('button', { name: 'Preview operations' }).click();
  await page.getByRole('checkbox', { name: 'GET /orders/{id} · getOrder' }).waitFor();
  await page.getByRole('checkbox', { name: 'POST /orders · createOrder' }).waitFor();
  await page.getByRole('button', { name: 'Import selected operations' }).click();
  await page.getByRole('link', { name: 'createOrder', exact: true }).waitFor();
  const targetApis = await receiveJson(await page.request.get(url(base + '/services/' + target.id + '/apis')));
  const targetApi = targetApis.find(operation => operation.name === 'createOrder');
  expect(targetApi?.httpOperation?.method === 'POST' && targetApis.length === 2, 'OpenAPI import did not preserve both operations');

  const graphUrl = url('/graph.html?projectId=' + project.id + '&environment=DEV');
  await page.goto(graphUrl);
  const node = id => page.locator('.react-flow__node[data-id="' + id + '"]');
  const sourceNode = node(source.id);
  const targetNode = node(target.id);
  await sourceNode.waitFor();
  await targetNode.waitFor();
  await page.locator('#fitView').click();
  await sourceNode.locator('.react-flow__handle.source')
    .dragTo(targetNode.locator('.react-flow__handle.target'));

  const dialog = page.getByRole('dialog', { name: 'New connection' });
  await dialog.locator('#connectSourceApi').selectOption(sourceApi.id);
  await dialog.locator('#connectTargetApi').selectOption(targetApi.id);
  expect(await dialog.locator('#connectEndpoint').inputValue() === '/orders', 'Imported path was not suggested');
  const connectionCreated = page.waitForResponse(response =>
    new URL(response.url()).pathname === base + '/connections' && response.request().method() === 'POST'
  );
  await dialog.getByRole('button', { name: 'Create connection' }).click();
  await receiveJson(await connectionCreated);
  await dialog.waitFor({ state: 'hidden' });

  const positionSaves = [source, target].map(service => page.waitForResponse(response =>
    new URL(response.url()).pathname === base + '/services/' + service.id + '/position' && response.request().method() === 'PATCH'
  ).then(receiveJson).then(position => ({ id: service.id, ...position })));
  await page.getByRole('button', { name: 'Auto-layout' }).click();
  const savedServices = await Promise.all(positionSaves);
  const reloadPosition = page.waitForResponse(response =>
    new URL(response.url()).pathname === base + '/services' && response.request().method() === 'GET'
  );
  await page.reload();
  const services = await receiveJson(await reloadPosition);
  for (const saved of savedServices) {
    expect(Number.isFinite(saved.positionX) && Number.isFinite(saved.positionY), 'Graph position was not saved');
    const reloaded = services.find(service => service.id === saved.id);
    expect(reloaded?.positionX === saved.positionX && reloaded?.positionY === saved.positionY,
      'Graph position did not survive reload');
  }
  await page.locator('#issueList').getByRole('button').filter({ hasText: '$.productCode' }).click();
  await page.locator('#selectedConnection').getByRole('link', { name: 'Edit' }).click();

  await page.locator('#endpoint').waitFor();
  await page.locator('#addMappingRule').click();
  await page.locator('.mapping-source select').selectOption('$.orderId');
  await page.locator('.mapping-rule > select').last().selectOption('$.productCode');
  const edited = page.waitForResponse(response =>
    new URL(response.url()).pathname.startsWith(base + '/connections/') && response.request().method() === 'PUT'
  );
  await page.locator('#saveConnection').click();
  const update = await edited;
  expect(update.ok(), 'Editing the connection failed: HTTP ' + update.status());

  await page.waitForURL(url('/project.html?projectId=' + project.id + '&tab=connections'));
  await projectReady();
  await page.locator('[data-tab="environments"]').click();
  await page.locator('#copySource').selectOption('DEV');
  await page.locator('#copyTarget').selectOption('PROD');
  // Record both native prompts while allowing the CLI to complete without manual input.
  await page.evaluate(() => {
    window.releaseConfirmations = [];
    window.confirm = message => {
      window.releaseConfirmations.push(message);
      return true;
    };
  });
  const copied = page.waitForResponse(response =>
    new URL(response.url()).pathname === base + '/connections/copy' && response.request().method() === 'POST'
  );
  await page.locator('#copyConnections').click();
  const confirmations = await page.evaluate(() => window.releaseConfirmations);
  expect(confirmations.length === 2 && confirmations[1].includes('PROD'),
    'The protected-environment confirmation is missing');
  const promotion = await copied;
  expect(promotion.request().headers()['x-sddp-confirm-protected'] === 'true',
    'The copy request did not confirm the protected write');
  expect((await receiveJson(promotion)).copied === 1, 'Expected one promoted connection');

  await page.goto(url('/project.html?projectId=' + project.id + '&environment=PROD&tab=build'));
  await projectReady();
  const generated = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/v1/codegen/generate'
  );
  await page.getByRole('button', { name: 'Generate', exact: true }).click();
  const result = await receiveJson(await generated);
  const java = result.files['GeneratedClient.java'];
  expect(java?.includes('/orders') && java.includes('$.productCode') && java.includes('$.orderId'),
    'The generated client did not use the promoted endpoint and mapping');
  await page.locator('#codegenResult').getByText('GeneratedClient.java', { exact: true }).waitFor();

  const artifactForm = page.getByRole('form', { name: 'Download Maven ZIP', exact: true });
  await artifactForm.getByLabel('Artifact version', { exact: true }).fill('2.1.0-rc1');
  const artifactResponse = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/v1/codegen/artifact' && response.request().method() === 'POST'
  );
  const artifactDownload = page.waitForEvent('download');
  await artifactForm.getByRole('button', { name: 'Download Maven ZIP', exact: true }).click();
  const artifact = await artifactResponse;
  expect(artifact.ok() && artifact.headers()['content-type'] === 'application/zip'
    && artifact.request().postDataJSON().environment === 'PROD', 'Maven ZIP did not use the selected environment');
  const download = await artifactDownload;
  expect(download.suggestedFilename() === 'GeneratedClient-2.1.0-rc1.zip' && await download.failure() === null,
    'The versioned Maven ZIP download failed');

  const projectMenu = page.getByRole('navigation', { name: 'Project sections' });
  await projectMenu.getByRole('button', { name: 'Overview', exact: true }).click();
  await page.locator('.project-topbar #environmentSelect').waitFor();
  const projectSelector = page.locator('.project-topbar #projectSelect');
  expect(await projectSelector.inputValue() === project.id, 'Project selector did not preserve the current project');
  expect(await page.locator('body').evaluate(body => getComputedStyle(body).colorScheme) === 'light',
    'Project workspace did not load its light theme');
  await page.locator('#recentBuilds').getByText('Maven ZIP · v2.1.0-rc1', { exact: true }).waitFor();
  const selectedEnvironment = page.locator('#environmentSelect');
  await selectedEnvironment.selectOption('DEV');
  await page.locator('#recentBuilds').getByText('No Maven ZIP builds in this environment yet.').waitFor();
  await page.reload();
  await projectReady();
  await selectedEnvironment.selectOption('PROD');
  await page.locator('#recentBuilds').getByText('Maven ZIP · v2.1.0-rc1', { exact: true }).waitFor();

  const bulk = await post(base + '/services', { name: 'bulk', serviceType: 'EXTERNAL' });
  await page.goto(url('/service.html?projectId=' + project.id + '&serviceId=' + bulk.id));
  await page.getByText('Import OpenAPI', { exact: true }).click();
  const yamlOperation = (path, method, name) =>
    `  ${path}:\n    ${method}:\n      operationId: ${name}\n      responses:\n        204:\n          description: No content\n`;
  const yaml = "openapi: 3.0.3\ninfo:\n  version: '1'\npaths:\n"
    + Array.from({ length: 200 }, (_, i) => yamlOperation('/bulk/' + i, 'get', 'bulk' + i)).join('')
    + yamlOperation('/review', 'get', 'reviews/list')
    + yamlOperation('/submit', 'post', 'submit');
  await page.getByLabel('OpenAPI file (JSON or YAML)', { exact: true }).setInputFiles({
    name: 'bulk.yaml', mimeType: 'application/yaml', buffer: Buffer.from(yaml),
  });
  await page.getByRole('button', { name: 'Preview operations' }).click();
  const filter = page.getByRole('searchbox', { name: 'Filter by method, path, or name' });
  await filter.fill('/review');
  await page.getByRole('checkbox', { name: /^GET \/review · op_reviews_list_/ }).check();
  await filter.fill('/submit');
  await page.getByRole('checkbox', { name: 'POST /submit · submit' }).check();
  const validate = page.getByRole('button', { name: 'Validate selected operations' });
  await validate.click();
  await page.getByRole('button', { name: 'Change selection' }).click();
  expect(await page.locator('#openApiOperations input:checked').count() === 2, 'Filtering or back lost selected operations');
  await validate.click();
  await page.getByRole('button', { name: 'Import selected operations' }).click();
  await page.getByRole('link', { name: 'submit', exact: true }).waitFor();
  const bulkApis = await receiveJson(await page.request.get(url(base + '/services/' + bulk.id + '/apis')));
  expect(bulkApis.length === 2 && bulkApis.some(operation => operation.httpOperation?.path === '/review'),
    'YAML import did not preserve both selected operations');

  const changedYaml = "openapi: 3.0.3\ninfo:\n  version: '1'\npaths:\n"
    + yamlOperation('/submit', 'post', 'submit').replace('204:', '202:');
  await page.getByLabel('OpenAPI file (JSON or YAML)', { exact: true }).setInputFiles({
    name: 'changed.yaml', mimeType: 'application/yaml', buffer: Buffer.from(changedYaml),
  });
  await page.getByRole('button', { name: 'Preview operations' }).click();
  await page.getByText('Changes since version 1', { exact: true }).click();
  await page.getByText('Changed /http/responseStatus', { exact: true }).waitFor();
  await page.getByRole('checkbox', { name: /POST \/submit · submit/ }).check();
  const importButton = page.getByRole('button', { name: 'Import selected operations' });
  await importButton.click();
  await page.getByText('Enter a new version for the selected contract changes.', { exact: true }).waitFor();
  await page.getByLabel('New import version', { exact: true }).fill('2');
  await importButton.click();
  await page.getByText('Imported 1. Kept 0 existing operations.', { exact: true }).waitFor();
  const versions = await receiveJson(await page.request.get(url(base + '/services/' + bulk.id + '/apis')));
  expect(versions.filter(api => api.name === 'submit').map(api => api.version).sort().join(',') === '1,2',
    'Changed OpenAPI contract did not preserve both versions');

  await page.getByText('Import AsyncAPI', { exact: true }).click();
  const asyncApi = page.locator('#asyncApiPanel');
  const file = asyncApi.getByLabel('AsyncAPI 3.0.0 file (JSON)', { exact: true });
  const preview = asyncApi.getByRole('button', { name: 'Preview operations', exact: true });
  const importEvents = asyncApi.getByRole('button', { name: 'Import selected operations', exact: true });
  await file.setInputFiles({ name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from('{') });
  await preview.click();
  await asyncApi.getByText('Choose a valid JSON file.', { exact: true }).waitFor();
  await file.setInputFiles('docs/examples/orders-events.asyncapi.json');
  await preview.click();
  await asyncApi.getByRole('checkbox', { name: 'receiveOrderCreated · Receive', exact: true }).uncheck();
  await importEvents.click();
  await asyncApi.getByText('Imported 1. Kept 0 existing operations.', { exact: true }).waitFor();
  await page.getByRole('link', { name: 'publishOrderCreated', exact: true }).waitFor();
  expect(await page.getByRole('link', { name: 'receiveOrderCreated', exact: true }).count() === 0,
    'The unselected AsyncAPI operation was imported');
  await file.setInputFiles('docs/examples/orders-events.asyncapi.json');
  await preview.click();
  await importEvents.click();
  await asyncApi.getByText('Imported 1. Kept 1 existing operations.', { exact: true }).waitFor();
  await page.getByRole('link', { name: 'receiveOrderCreated', exact: true }).waitFor();
  await page.getByText('Receive · orders.created', { exact: false }).waitFor();
  return 'SDDP browser release check passed';
}
