/** @jest-environment node */
jest.mock('../../companies/server', () => ({ updateCompanyEnabled: jest.fn() }));

import { updateCompanyEnabled } from '../../companies/server';
import { setCompanyEnabled } from './actions';

beforeEach(() => jest.clearAllMocks());

test.each([true, false])(
  'the action delegates the explicit target %s to the guarded mutation',
  async (enabled) => {
    jest.mocked(updateCompanyEnabled).mockResolvedValue({ ok: true });
    await expect(setCompanyEnabled('ashby:fixture-company', enabled)).resolves.toEqual({
      ok: true,
    });
    expect(updateCompanyEnabled).toHaveBeenCalledWith('ashby:fixture-company', enabled);
  }
);

test('the action preserves a serializable safe failure response', async () => {
  const failure = {
    ok: false as const,
    error: 'Company is unavailable. Refresh the directory and retry.',
  };
  jest.mocked(updateCompanyEnabled).mockResolvedValue(failure);
  const result = await setCompanyEnabled('ashby:retired-fixture', true);
  expect(JSON.parse(JSON.stringify(result))).toEqual(failure);
});
