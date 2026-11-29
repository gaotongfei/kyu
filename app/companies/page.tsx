import { loadCompanies } from '../../companies/server';
import { CompanyDirectory } from '../../components/CompanyDirectory/CompanyDirectory';
import { companySearch } from './search';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Kyu · Companies' };

export default async function CompaniesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { query, page } = companySearch(await searchParams);
  const result = await loadCompanies(query, page);
  return <CompanyDirectory result={result} query={query} />;
}
