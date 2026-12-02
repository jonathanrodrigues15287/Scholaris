const { test, expect } = require('@playwright/test');

const password = 'Browser1!Secure';

async function register(page, suffix) {
  await page.addInitScript(() => {
    localStorage.setItem('scholaris_api_base', 'http://127.0.0.1:8000/api/v1');
  });
  await page.goto('/');
  await page.click('[data-target="accounts"]');
  await expect(page.locator('#accounts')).toBeVisible();
  await page.fill('#api-auth-email', `browser-${suffix}@example.com`);
  await page.fill('#api-auth-username', `browser_${suffix}`);
  await page.fill('#api-auth-password', password);
  await page.click('#api-register-btn');
  await expect(page.locator('#api-auth-status')).toContainText(`Connected as browser-${suffix}@example.com`);
}

async function openAssignments(page) {
  await page.click('[data-target="assignments"]');
  await expect(page.locator('#assignments')).toBeVisible();
}

test('real registration creates auth cookies and CSRF-protected mutations', async ({ page, context }) => {
  await register(page, 'csrf');

  const cookies = await context.cookies();
  expect(cookies.some(cookie => cookie.name === 'access_token')).toBeTruthy();
  expect(cookies.some(cookie => cookie.name === 'refresh_token')).toBeTruthy();
  expect(cookies.some(cookie => cookie.name === 'csrf_token')).toBeTruthy();

  await openAssignments(page);
  let mutatingRequest;
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes('/api/v1/assignments')) {
      mutatingRequest = request;
    }
  });
  await page.fill('#assignment-title', 'Browser CSRF assignment');
  await page.click('#add-assignment-btn');

  await expect(page.locator('#assignments-list')).toContainText('Browser CSRF assignment');
  await expect.poll(() => mutatingRequest?.headers()['x-csrf-token'] || '').not.toBe('');
});

test('offline assignment creation is queued and replayed after reconnect', async ({ page, context }) => {
  await register(page, 'offline');
  await openAssignments(page);

  await context.setOffline(true);
  await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
  await page.route('**/api/v1/assignments', route => {
    if (route.request().method() === 'POST') {
      return route.abort('internetdisconnected');
    }
    return route.continue();
  });
  await page.fill('#assignment-title', 'Offline browser assignment');
  await page.click('#add-assignment-btn');

  await expect(page.locator('#assignments-list')).toContainText('Offline browser assignment');
  await expect.poll(() => page.evaluate(() => ({
    onLine: navigator.onLine,
    authenticated: window.ScholarisApi?.isAuthenticated(),
    queue: JSON.parse(localStorage.getItem('scholaris_sync_queue') || '[]').length
  })), { timeout: 10_000 }).toMatchObject({
    onLine: false,
    authenticated: true
  });
  await expect.poll(() => page.evaluate(() =>
    JSON.parse(localStorage.getItem('scholaris_sync_queue') || '[]').length
  )).toBeGreaterThan(0);

  await context.setOffline(false);
  await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(true);
  await page.unroute('**/api/v1/assignments');
  await page.evaluate(() => window.ScholarisApi.flushSyncQueue());
  await expect.poll(() => page.evaluate(() =>
    JSON.parse(localStorage.getItem('scholaris_sync_queue') || '[]').length
  )).toBe(0);
  await expect(page.locator('#assignments-list')).toContainText('Offline browser assignment');

  const response = await context.request.get('http://127.0.0.1:8000/api/v1/assignments');
  expect(response.ok()).toBeTruthy();
});

test('a second tab shares the browser session and CSRF cookies', async ({ page, context }) => {
  await register(page, 'tabs');
  const second = await context.newPage();
  await second.addInitScript(() => {
    localStorage.setItem('scholaris_api_base', 'http://127.0.0.1:8000/api/v1');
  });
  await second.goto('/');

  await expect(second.locator('#api-auth-status')).toContainText('Backend connected');
  await second.click('[data-target="accounts"]');
  await expect(second.locator('#api-logout-btn')).toBeVisible();

  const [firstCookies, secondCookies] = await Promise.all([
    context.cookies(),
    context.cookies()
  ]);
  expect(firstCookies.some(cookie => cookie.name === 'access_token')).toBeTruthy();
  expect(secondCookies.some(cookie => cookie.name === 'csrf_token')).toBeTruthy();
});

test('assignment titles render HTML-like content as text', async ({ page }) => {
  await page.addInitScript(() => {
    window.__xssProbe = false;
  });
  await register(page, 'xss');
  await openAssignments(page);

  const title = '<svg onload="window.__xssProbe = true"></svg>';
  await page.fill('#assignment-title', title);
  await page.click('#add-assignment-btn');

  await expect(page.locator('#assignments-list')).toContainText(title);
  await expect(page.locator('#assignments-list svg')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__xssProbe)).toBe(false);
});

test('malformed assignment priority cannot inject markup or attributes', async ({ page }) => {
  await page.addInitScript(() => {
    window.__xssProbe = false;
  });
  await register(page, 'xss-priority');
  await openAssignments(page);
  await page.evaluate(() => {
    window.ScholarisStateApi.set('assignments', [{
      id: 1,
      title: 'Priority rendering check',
      priority: 'high"><svg onload="window.__xssProbe = true">',
      due: '',
      done: false,
      submitted: false,
      priorityMode: 'manual'
    }]);
    window.Scholaris.utils.render.assignments();
  });

  await expect(page.locator('#assignments-list')).toContainText('Priority rendering check');
  await expect(page.locator('#assignments-list svg')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__xssProbe)).toBe(false);
});

test('CGPA empty state renders a working add-semester button', async ({ page }) => {
  await page.goto('/');
  await page.click('[data-target="cgpa"]');
  await page.evaluate(() => {
    window.ScholarisStateApi.set('academicRecords', [], { persist: true });
    window.Scholaris.utils.render.cgpa();
  });

  const addSemesterButton = page.locator('#cgpa-empty-add-btn');
  await expect(addSemesterButton).toHaveText('Add Semester');
  await addSemesterButton.click();
  await expect(page.locator('.semester-card')).toHaveCount(1);
});

test('Add Subject appends an editable subject row', async ({ page }) => {
  await page.goto('/');
  await page.click('[data-target="cgpa"]');
  await page.evaluate(() => {
    window.__academicRecordsRefreshes = 0;
    window.__semesterCreateStarted = false;
    window.__releaseSemesterCreate = null;
    const api = window.ScholarisApi;
    api.isAuthenticated = () => true;
    api.createAcademicSemester = async () => {
      window.__semesterCreateStarted = true;
      await new Promise(resolve => { window.__releaseSemesterCreate = resolve; });
      return { id: 42 };
    };
    api.getAcademicRecords = async () => {
      window.__academicRecordsRefreshes += 1;
      return {
        semesters: [{
          id: 42,
          name: 'Semester 1',
          academic_year: '2025',
          semester_number: 1,
          courses: []
        }]
      };
    };
    window.ScholarisStateApi.set('academicRecords', [{
      id: 'test-semester',
      name: 'Semester 1',
      academicYear: '2025',
      semesterNumber: 1,
      subjects: []
    }], { persist: true });
    window.Scholaris.utils.render.cgpa();
  });

  await page.click('.add-subject-btn');

  await expect(page.locator('.cgpa-row')).toHaveCount(1);
  await expect(page.locator('.cgpa-row .subj-name')).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__semesterCreateStarted)).toBe(true);
  await expect(page.locator('#semesters-container')).toHaveAttribute('aria-busy', 'true');
  await page.evaluate(() => window.__releaseSemesterCreate());
  await expect(page.locator('#semesters-container')).toHaveAttribute('aria-busy', 'false');
  await expect.poll(() => page.evaluate(() => window.__academicRecordsRefreshes)).toBe(0);
  await expect(page.locator('.cgpa-row')).toHaveCount(1);
});

test('navigation labels scale to fit desktop and remain readable on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 720 });
  await page.goto('/');

  const desktopNav = await page.locator('.sidebar > nav').evaluate(nav => {
    const links = Array.from(nav.querySelectorAll('.nav-links .nav-link'));
    const navBounds = nav.getBoundingClientRect();
    const lastLinkBounds = links[links.length - 1].getBoundingClientRect();
    const accountsBounds = nav.querySelector('.accounts-nav-btn').getBoundingClientRect();
    return {
      fontSize: parseFloat(getComputedStyle(links[0]).fontSize),
      linksFit: links.every(link => link.scrollWidth <= link.clientWidth),
      labelsFit: links.every(link => link.getBoundingClientRect().height <= 40),
      lastLinkInsideNav: lastLinkBounds.right <= navBounds.right,
      accountsInsideNav: accountsBounds.right <= navBounds.right,
      accountsDoNotOverlapLinks: accountsBounds.left >= lastLinkBounds.right
    };
  });

  expect(desktopNav.fontSize).toBeLessThan(16);
  expect(desktopNav.linksFit).toBeTruthy();
  expect(desktopNav.labelsFit).toBeTruthy();
  expect(desktopNav.lastLinkInsideNav).toBeTruthy();
  expect(desktopNav.accountsInsideNav).toBeTruthy();
  expect(desktopNav.accountsDoNotOverlapLinks).toBeTruthy();

  await page.setViewportSize({ width: 390, height: 844 });
  const rootFontSize = await page.evaluate(() =>
    parseFloat(getComputedStyle(document.documentElement).fontSize)
  );
  await expect.poll(() => page.locator('.sidebar .nav-link').first()
    .evaluate(link => parseFloat(getComputedStyle(link).fontSize)))
    .toBe(rootFontSize);
});
