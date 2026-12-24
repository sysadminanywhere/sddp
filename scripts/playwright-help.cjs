const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { chromium } = require('playwright');

(async () => {
  const origin = new URL(process.env.SDDP_TEST_ORIGIN);
  const issuer = new URL(process.env.SDDP_TEST_IDP_ISSUER ?? 'http://127.0.0.1:18745');
  assert.ok([origin, issuer].every(url => ['127.0.0.1', 'localhost'].includes(url.hostname)));
  const tokenUrl = new URL('/fixture-token?subject=help-setup', issuer);
  const token = (await (await fetch(tokenUrl)).json()).token;
  const setup = await fetch(new URL('/api/v1/projects', origin), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Help fixture ' + randomUUID() }),
  });
  assert.equal(setup.status, 201);
  const project = (await setup.json()).id;
  const query = '?projectId=' + project;
  const browser = await chromium.launch({ channel: process.env.SDDP_BROWSER_CHANNEL });
  try {
    async function signIn(subject) {
      const context = await browser.newContext({ baseURL: origin.origin, viewport: { width: 900, height: 650 } });
      await context.addCookies([{ name: 'fixture_subject', value: subject, url: issuer.origin }]);
      const page = await context.newPage();
      await page.goto('/oauth2/authorization/sddp');
      await page.getByRole('heading', { name: 'Interface tour · Projects' }).waitFor();
      return page;
    }

    const admin = await signIn('fixture-help-admin');
    let tour = admin.getByRole('region', { name: /^Interface tour/ });
    await tour.getByRole('button', { name: 'Next', exact: true }).click();
    assert.ok(await tour.getByText('Open Services in a project', { exact: false }).isVisible());
    await tour.getByRole('link', { name: 'Open this page' }).click();
    await admin.waitForURL(/project\.html/);
    await tour.getByRole('heading', { name: /catalog/ }).waitFor();
    await tour.getByRole('button', { name: 'Skip tour' }).click();
    await admin.reload();
    await admin.locator('.contextual-help summary').waitFor();
    assert.equal(await tour.count(), 0);

    await admin.getByText('Help with this page', { exact: true }).focus();
    await admin.keyboard.press('Enter');
    await admin.getByRole('link', { name: 'Read the guide' }).click();
    await admin.waitForURL(/help\.html.*#catalog/);
    assert.ok(await admin.getByRole('heading', { name: 'Service and API catalog' }).isVisible());
    await admin.getByRole('button', { name: 'Start interface tour' }).click();
    await tour.getByRole('heading', { name: /Projects/ }).waitFor();
    assert.equal(await admin.locator('#tour-title').evaluate(node => document.activeElement === node), true);
    while (await tour.getByRole('button', { name: 'Next', exact: true }).count()) {
      await tour.getByRole('button', { name: 'Next', exact: true }).click();
    }
    await tour.getByRole('button', { name: 'Finish tour' }).click();
    await admin.getByLabel('Language', { exact: true }).selectOption('ru');
    await admin.getByRole('heading', { name: 'Каталог сервисов и API' }).waitFor();

    for (const [page, topic] of [['project', 'catalog'], ['graph', 'graph'], ['specifications', 'rfc']]) {
      await admin.goto('/' + page + '.html' + query);
      await admin.getByRole('heading', { level: 1 }).waitFor();
      assert.equal(await admin.locator('header a[href$="#' + topic + '"]').textContent(), 'Помощь');
      await admin.getByText('Подсказка по странице', { exact: true }).waitFor();
      assert.equal(await admin.locator('.breadcrumbs').getAttribute('aria-label'), 'Навигационная цепочка');
      assert.equal(await admin.locator('.app-tour:visible').count(), 0);
    }

    const reader = await signIn('fixture-read-' + project);
    tour = reader.getByRole('region', { name: /^Interface tour/ });
    await tour.getByRole('button', { name: 'Next', exact: true }).click();
    assert.ok(await tour.getByText('review its API operations', { exact: false }).isVisible());
    await tour.getByRole('button', { name: 'Next', exact: true }).click();
    assert.ok(await tour.getByText('inspect service connections', { exact: false }).isVisible());
    await tour.getByRole('button', { name: 'Next', exact: true }).click();
    assert.ok(await tour.getByText('read RFC revisions', { exact: false }).isVisible());
    assert.ok(await tour.getByRole('button', { name: 'Finish tour' }).isVisible());
    await tour.getByRole('button', { name: 'Skip tour' }).click();
    await reader.reload();
    await reader.getByText('Help with this page', { exact: true }).waitFor();
    assert.equal(await tour.count(), 0);
    console.log('E12 browser checks passed for administrator and project reader in EN/RU');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
