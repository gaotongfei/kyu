import { expect, test } from '@playwright/test';

// Run against an isolated migrated test database, never a user-owned instance.
test('company switches persist through server reads without triggering collection', async ({
  page,
}) => {
  const providerRequests: string[] = [];
  await page.route(
    /https:\/\/(api\.ashbyhq\.com|boards-api\.greenhouse\.io|api\.hirebase\.org)\//,
    async (route) => {
      providerRequests.push(route.request().url());
      await route.abort();
    }
  );
  await page.goto('/companies?q=ashby%3Aashby');
  const control = page.getByRole('switch', {
    name: 'Collection for Ashby (ashby:ashby)',
    exact: true,
  });
  await expect(control).toBeVisible();
  const original = await control.getAttribute('aria-checked');
  const target = original !== 'true';
  try {
    await control.click();
    await expect(control).toHaveAttribute('aria-checked', String(target));
    await expect(control).toHaveAttribute('aria-busy', 'false');
    await page.reload();
    await expect(control).toHaveAttribute('aria-checked', String(target));
    await page.getByRole('link', { name: 'Discover', exact: true }).click();
    await expect(page).toHaveURL(/\/jobs$/);
    await page.getByRole('link', { name: 'Companies', exact: true }).click();
    await expect(control).toHaveAttribute('aria-checked', String(target));
    await page.getByRole('searchbox', { name: 'Company or board' }).fill('not-a-seeded-employer');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'No companies match.' })).toBeVisible();
    await page.getByRole('link', { name: 'Clear search', exact: true }).click();
    await expect(control).toHaveAttribute('aria-checked', String(target));
    expect(providerRequests).toEqual([]);
    await expect(page.getByRole('button', { name: /collect|scan/i })).toHaveCount(0);
  } finally {
    await page.goto('/companies?q=ashby%3Aashby');
    if ((await control.getAttribute('aria-checked')) !== original) {
      await control.click();
      await expect(control).toHaveAttribute('aria-checked', original!);
      await expect(control).toHaveAttribute('aria-busy', 'false');
    }
  }
});
