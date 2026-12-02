const { test, expect } = require('@playwright/test');

test.beforeEach(async ({ page }) => {
  await page.route('**/api/v1/**', route => route.abort());
});

async function openAcademicRecords(page) {
  await page.goto('/');
  await page.click('[data-target="cgpa"]');
  await expect(page.locator('#cgpa')).toBeVisible();
}

test('empty sync-queue rendering does not recurse on startup', async ({ page }) => {
  const recursionErrors = [];
  page.on('console', message => {
    if (
      message.type() === 'error'
      && /Maximum call stack size exceeded|sync-state-changed/.test(message.text())
    ) recursionErrors.push(message.text());
  });

  await page.goto('/');
  await expect(page.locator('#sync-review-list')).toContainText('All changes are synced.');
  expect(recursionErrors).toEqual([]);
});

test('Add Semester, Add Subject, remove controls, and empty-state Add Semester work', async ({ page }) => {
  await openAcademicRecords(page);
  await page.evaluate(() => {
    window.ScholarisStateApi.set('academicRecords', [], { persist: true });
    window.Scholaris.utils.render.cgpa();
  });

  await page.click('#add-semester-btn');
  await expect(page.locator('.semester-card')).toHaveCount(1);
  await expect(page.locator('.cgpa-row')).toHaveCount(1);

  await page.click('.add-subject-btn');
  await expect(page.locator('.cgpa-row')).toHaveCount(2);
  await page.locator('.cgpa-row').nth(1).locator('.remove-row-btn').click();
  await expect(page.locator('.cgpa-row')).toHaveCount(1);

  await page.click('#add-semester-btn');
  await expect(page.locator('.semester-card')).toHaveCount(2);
  await page.locator('.semester-card').nth(1).locator('.remove-sem-btn').click();
  await expect(page.locator('.semester-card')).toHaveCount(1);

  await page.locator('.semester-card .remove-sem-btn').click();
  await expect(page.locator('.semester-card')).toHaveCount(0);
  await page.locator('#cgpa-empty-add-btn').click();
  await expect(page.locator('.semester-card')).toHaveCount(1);
});

test('Save and target-CGPA buttons handle offline and mocked account flows', async ({ page }) => {
  await openAcademicRecords(page);
  await page.evaluate(() => {
    window.ScholarisStateApi.set('academicRecords', [], { persist: true });
    window.Scholaris.utils.render.cgpa();
    window.__academicCalls = [];
    window.__academicToasts = [];
    window.ScholarisApi.isAuthenticated = () => false;
    window.Scholaris.utils.toast = (message, type) => {
      window.__academicToasts.push({ message, type });
    };
  });

  await page.click('#save-cgpa-btn');
  await expect.poll(() => page.evaluate(() => window.__academicToasts.at(-1)?.message))
    .toContain('Connect your account');
  await page.click('#target-cgpa-btn');
  await expect(page.locator('#target-cgpa-result'))
    .toHaveText('Connect your account to use the target CGPA planner.');

  await page.click('#add-semester-btn');
  await page.locator('.semester-name').first().fill('Semester One');
  await page.locator('.semester-year').first().fill('2026');
  await page.locator('.subj-name').first().fill('Calculus');
  await page.locator('.subj-credits').first().fill('3');
  await page.locator('.subj-grade').first().fill('8.5');

  await page.evaluate(() => {
    const api = window.ScholarisApi;
    api.isAuthenticated = () => true;
    api.createAcademicSemester = async payload => {
      window.__academicCalls.push({ name: 'create-semester', payload });
      return { id: 101 };
    };
    api.createAcademicCourse = async (semesterId, payload) => {
      window.__academicCalls.push({ name: 'create-course', semesterId, payload });
      return { id: 202 };
    };
    api.getAcademicRecords = async () => {
      window.__academicCalls.push({ name: 'get-records' });
      return {
        semesters: [{
          id: 101,
          name: 'Semester One',
          academic_year: '2026',
          semester_number: 1,
          courses: [{
            id: 202,
            name: 'Calculus',
            code: 'CALCULUS',
            credits: 3,
            grade: 8.5
          }]
        }]
      };
    };
    api.calculateTargetCgpa = async payload => {
      window.__academicCalls.push({ name: 'target-cgpa', payload });
      return { possible: true, required_sgpa: 8.25 };
    };
    api.deleteAcademicCourse = async id => {
      window.__academicCalls.push({ name: 'delete-course', id });
    };
    api.deleteAcademicSemester = async id => {
      window.__academicCalls.push({ name: 'delete-semester', id });
    };
  });

  await page.click('#save-cgpa-btn');
  await expect.poll(() => page.evaluate(() =>
    window.__academicCalls.map(call => call.name)
  )).toEqual(['create-semester', 'create-course', 'get-records']);
  await expect(page.locator('.semester-card')).toHaveCount(1);

  await page.click('#target-cgpa-btn');
  await expect(page.locator('#target-cgpa-result'))
    .toHaveText('You need approximately 8.25 SGPA next semester.');
  await expect.poll(() => page.evaluate(() =>
    window.__academicCalls.filter(call => call.name === 'target-cgpa').length
  )).toBe(1);

  await page.locator('.remove-row-btn').click();
  await expect(page.locator('.cgpa-row')).toHaveCount(0);
  await page.locator('.remove-sem-btn').click();
  await expect(page.locator('.semester-card')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() =>
    window.__academicCalls.filter(call =>
      call.name === 'delete-course' || call.name === 'delete-semester'
    ).map(call => [call.name, call.id])
  )).toEqual([['delete-course', 202], ['delete-semester', 101]]);
});

test('CGPA retry button recovers from a transient state read error', async ({ page }) => {
  await openAcademicRecords(page);
  await page.evaluate(() => {
    window.ScholarisStateApi.set('academicRecords', [], { persist: true });
    const originalGet = window.ScholarisStateApi.get;
    let failOnce = true;
    window.ScholarisStateApi.get = key => {
      if (key === 'academicRecords' && failOnce) {
        failOnce = false;
        throw new Error('mock state read failure');
      }
      return originalGet(key);
    };
    window.Scholaris.utils.render.cgpa();
  });

  await expect(page.locator('#cgpa-retry-btn')).toBeVisible();
  await page.click('#cgpa-retry-btn');
  await expect(page.locator('#cgpa-retry-btn')).toHaveCount(0);
  await expect(page.locator('.semester-card')).toHaveCount(0);
});
