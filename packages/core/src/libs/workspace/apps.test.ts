import { describe, expect, it } from 'vitest';
import { ICONS_BY_NAME } from '@/features/dashboard/iconByName';
import { isSurfaceId } from '@/features/navigation/surfaces';
import { listAppIds, listApps, loadApp } from './apps';
import { listPluginSlugs } from './plugins';
import { AppManifestSchema } from './schemas';

// The shipped app catalogue (templates/apps), read through the real loader so
// a broken app.yaml fails here and not in the sidebar.

describe('the shipped apps', () => {
  it('ships Workforce as the one core app, the prebuilt apps, and the Assistants slot', () => {
    expect(listAppIds()).toEqual(['assistants', 'company', 'dashboards', 'finance', 'gtm', 'marketing', 'production-watch', 'routines', 'seo', 'workforce']);
    expect(listApps().filter(a => a.core).map(a => a.id)).toEqual(['workforce']);
    expect(loadApp('workforce').entry).toBe('/dashboard/scorecard');
    expect(listApps().map(a => a.id)).toEqual(['workforce', 'assistants', 'production-watch', 'gtm', 'company', 'finance', 'routines', 'marketing', 'seo', 'dashboards']);
  });

  it('opens Production Watch on its incidents, behind its own plugin', () => {
    const watch = loadApp('production-watch');

    expect(watch.plugins).toEqual(['production-watch']);
    expect(watch.entry).toBe('/dashboard/p/incidents');
    expect(watch.nav).toEqual(['Production Watch']);
  });

  it('starts the Company app on its templates, behind its own plugin', () => {
    const company = loadApp('company');

    expect(company.plugins).toEqual(['company']);
    expect(company.entry).toBe('/dashboard/apps/company');
    expect(company.nav).toEqual(['Company']);
  });

  it('opens the Finance app on its account rules, behind the finance plugin', () => {
    const finance = loadApp('finance');

    expect(finance.plugins).toEqual(['finance']);
    expect(finance.entry).toBe('/dashboard/p/account-rules');
    expect(finance.nav).toEqual(['Finance']);
  });

  it('ships two marketing apps side by side: Paid Marketing, then Search Engine Optimization', () => {
    const paid = loadApp('marketing');
    const seo = loadApp('seo');

    // The id, routes and plugin stay `marketing`; only the name a person reads changed.
    expect(paid.name).toBe('Paid Marketing');
    expect(paid.entry).toBe('/dashboard/marketing');
    expect(seo.name).toBe('Search Engine Optimization');
    expect(seo.plugins).toEqual(['seo']);
    expect(seo.entry).toBe('/dashboard/p/seo');
    expect(seo.nav).toEqual(['SEO']);
    expect(seo.order).toBeGreaterThan(paid.order);
  });

  it('keeps the Assistants slot hidden until it has plugins of its own', () => {
    const assistants = loadApp('assistants');

    expect(assistants.hidden).toBe(true);
    expect(assistants.plugins).toEqual([]);
  });

  it('names only plugins and surfaces this core ships, and icons the sidebar can draw', () => {
    const plugins = new Set(listPluginSlugs());
    for (const app of listApps()) {
      for (const slug of app.plugins) {
        expect(plugins.has(slug), `${app.id} lists unknown plugin ${slug}`).toBe(true);
      }
      for (const id of app.surfaces) {
        expect(isSurfaceId(id), `${app.id} lists unknown surface ${id}`).toBe(true);
      }

      expect(ICONS_BY_NAME[app.icon], `${app.id} icon ${app.icon}`).toBeDefined();
      expect(app.entry.startsWith('/')).toBe(true);
    }
  });

  it('gives each plugin to at most one app', () => {
    const owners = new Map<string, string>();
    for (const app of listApps()) {
      for (const slug of app.plugins) {
        expect(owners.get(slug), `${slug} is in ${owners.get(slug)} and ${app.id}`).toBeUndefined();

        owners.set(slug, app.id);
      }
    }
  });

  it('refuses an unknown id and names the catalogue', () => {
    expect(() => loadApp('nope')).toThrow(/unknown app "nope" — this core ships: assistants, company, dashboards, finance, gtm, marketing, production-watch, routines, seo, workforce/);
  });
});

describe('AppManifestSchema', () => {
  const minimal = { id: 'sales', name: 'Sales', icon: 'target', description: 'Deals and the documents they need.', entry: '/dashboard/p/deals' };

  it('fills the defaults: not core, not hidden, no plugins, surfaces or sections, ordered last', () => {
    expect(AppManifestSchema.parse(minimal)).toEqual({ ...minimal, order: 100, core: false, hidden: false, plugins: [], surfaces: [], nav: [] });
  });

  it('refuses a core app that lists plugins — it keeps every row no other app claims', () => {
    expect(AppManifestSchema.safeParse({ ...minimal, core: true, plugins: ['deals'] }).success).toBe(false);
  });

  it('refuses an entry that is not a path, and an id that is not a slug', () => {
    expect(AppManifestSchema.safeParse({ ...minimal, entry: 'deals' }).success).toBe(false);
    expect(AppManifestSchema.safeParse({ ...minimal, id: 'Sales App' }).success).toBe(false);
  });
});
