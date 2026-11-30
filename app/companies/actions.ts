'use server';

import { updateCompanyEnabled, type CompanyMutationResult } from '../../companies/server';

export async function setCompanyEnabled(
  source: string,
  enabled: boolean
): Promise<CompanyMutationResult> {
  return updateCompanyEnabled(source, enabled);
}
