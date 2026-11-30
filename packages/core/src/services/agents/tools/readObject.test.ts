import { describe, expect, it, vi } from 'vitest';

const getBusinessObject = vi.fn();

// Codes are read from the types (`services/codes.ts`); here, a fixed one.
vi.mock('@/services/codes', () => ({ codeForRecord: async (_org: string, id: number) => `FE-${id}`, resolveCode: async () => ({ kind: 'none', reason: 'not here' }) }));
vi.mock('@/services/BusinessObjectService', () => ({ getBusinessObject: (...a: unknown[]) => getBusinessObject(...a) }));

const derivedFieldsOf = vi.fn(async () => ({ values: {}, drift: {} }) as unknown);

// A type's derived fields are read from other records (`x-derived`); none here unless a test says.
vi.mock('@/services/objects/related', () => ({ derivedFieldsOf: (...a: unknown[]) => (derivedFieldsOf as (...x: unknown[]) => unknown)(...a) }));

const { readObjectTool, readObjectTools } = await import('./readObject');

const ctx = (slugs: string[]) => ({ orgId: 'org-1', objectTypeSlugs: slugs }) as never;

describe('read_object', () => {
  it('is absent for an agent with no object types to work with', () => {
    expect(readObjectTools(ctx([]))).toHaveLength(0);
    expect(readObjectTools(ctx(['ticket']))).toHaveLength(1);
  });

  it('refuses a type the agent was not given', async () => {
    const out = await readObjectTool(ctx(['ticket'])).invoke({ object_type: 'account', id: 3 });

    expect(out).toContain('does not work with "account"');
  });

  it('returns the record whole — the point of the tool', async () => {
    // lookup_objects caps every value at 120 characters, which is why a lead
    // asked to move six acceptance criteria could see the work and not read it.
    const body = `Acceptance criteria: ${'a fairly long criterion sentence. '.repeat(10)}`;
    getBusinessObject.mockResolvedValue({ id: 3, title: 'Rename', status: 'active', metadata: { body, state: 'building' } });

    const out = await readObjectTool(ctx(['ticket'])).invoke({ object_type: 'ticket', id: 3 });
    const parsed = JSON.parse(out as string);

    expect(parsed.body).toBe(body);
    expect(parsed.body.length).toBeGreaterThan(300);
    expect(parsed.state).toBe('building');
    expect(parsed.id).toBe(3);
  });

  it('reads a derived field as its records say, with the stored value that disagrees as drift (2026-09-30)', async () => {
    getBusinessObject.mockResolvedValue({ id: 7, title: 'Northwind Portal', status: 'active', metadata: { slug: 'northwind', urls: { app: 'https://portal-guess.example' } }, type: { slug: 'account' } });
    derivedFieldsOf.mockResolvedValueOnce({ values: { urls: { app: 'https://portal.northwind.example' }, repos: ['portal'] }, drift: { urls: ['Stored urls.app is https://portal-guess.example; the record says https://portal.northwind.example.'] } });

    const parsed = JSON.parse(await readObjectTool(ctx(['account'])).invoke({ object_type: 'account', id: 7 }) as string);

    expect(parsed.urls).toEqual({ app: 'https://portal.northwind.example' });
    expect(parsed.repos).toEqual(['portal']);
    expect(parsed.derivedDrift.urls[0]).toContain('portal-guess.example');
  });

  it('says so when the id is not a record here', async () => {
    getBusinessObject.mockResolvedValue(null);

    expect(await readObjectTool(ctx(['ticket'])).invoke({ object_type: 'ticket', id: 99 })).toContain('No record #99');
  });

  it('will not read a record as the wrong type', async () => {
    getBusinessObject.mockResolvedValue({ id: 4, title: 'Send', status: 'active', metadata: {}, type: { slug: 'account' } });

    expect(await readObjectTool(ctx(['ticket', 'account'])).invoke({ object_type: 'ticket', id: 4 })).toContain('is a "account"');
  });
});
