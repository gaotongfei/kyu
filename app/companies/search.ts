function text(raw: string | string[] | undefined): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return Array.from(raw)
    .filter((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127)
    .join('')
    .trim()
    .slice(0, 120);
}

export function companySearch(raw: Record<string, string | string[] | undefined>) {
  const page = typeof raw.page === 'string' ? raw.page : '';
  return {
    query: text(raw.q),
    page: /^\d{1,5}$/.test(page) ? Math.max(1, Math.min(10000, Number(page))) : 1,
  };
}

export function companyHref(query = '', page = 1): string {
  const params = new URLSearchParams();
  if (query) {
    params.set('q', query);
  }
  if (page > 1) {
    params.set('page', String(page));
  }
  const encoded = params.toString();
  return encoded ? `/companies?${encoded}` : '/companies';
}
