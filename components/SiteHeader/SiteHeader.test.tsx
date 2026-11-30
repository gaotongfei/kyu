import { render, screen, within } from '@testing-library/react';
import { SiteHeader } from './SiteHeader';

describe('SiteHeader', () => {
  it.each(['jobs', 'resumes', 'companies'] as const)(
    'marks only %s as current in shared navigation',
    (activePage) => {
      render(<SiteHeader activePage={activePage} />);
      const header = screen.getByRole('banner');
      expect(header).toHaveTextContent('kyu.');
      const navigation = within(header).getByRole('navigation', { name: 'Main navigation' });
      const links = within(navigation).getAllByRole('link');
      expect(links).toHaveLength(3);
      const pages = ['jobs', 'resumes', 'companies'];
      const labels = ['Discover', 'Resumes', 'Companies'];
      links.forEach((link, index) => {
        expect(link).toHaveTextContent(labels[index]);
        expect(link).toHaveAttribute('href', `/${pages[index]}`);
      });
      const activeLink = links[pages.indexOf(activePage)];
      expect(activeLink).toHaveAttribute('aria-current', 'page');
      expect(
        links.filter((link) => link !== activeLink).map((link) => link.hasAttribute('aria-current'))
      ).toEqual([false, false]);
    }
  );
});
