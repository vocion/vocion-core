import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import type { ConfigureInput } from './configurePlan';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/locales/en.json';
import { ConfigureLayout } from './ConfigureLayout';
import { planConfigure } from './configurePlan';

/**
 * Configure → a records tab (FE-535, 2026-10-26): the records a plugin works
 * from, every status, and where each stands — here Finance's account rules,
 * one in use, two turned down and one waiting on review. Every name is
 * invented.
 */
const input: ConfigureInput = {
  pluginName: 'Finance',
  seats: [],
  skills: [],
  automations: [],
  trust: [],
  learnings: [],
  measures: [],
  changes: [],
  records: [
    { id: 536, title: 'AI model providers', status: 'approved', facts: ['6120 AI services', 'Northwind Trading LLC', 'Learned from onboarding'], href: '/dashboard/objects/536' },
    { id: 530, title: 'Contoso Supply invoices', status: 'rejected', facts: ['5010 Cost of goods sold', 'Northwind Trading LLC', 'Learned from a correction'], href: '/dashboard/objects/530' },
    { id: 531, title: 'Card charges under $300', status: 'rejected', facts: ['6400 Office supplies', 'Northwind Holdings Inc.', 'Learned from review'], href: '/dashboard/objects/531' },
    { id: 532, title: 'Bellwater Hall venue deposits', status: 'candidate', facts: ['6710 Events', 'Northwind Trading LLC', 'Learned from a correction'], href: '/dashboard/objects/532' },
  ],
};

const view = planConfigure(input, {
  tabs: [{ kind: 'records', type: 'account_rule', label: 'Account rules' }, { kind: 'seats' }, { kind: 'automations' }, { kind: 'trust' }],
  aside: [],
}, { tab: 'records', now: Date.now() });

const meta = {
  title: 'Configure/Records',
  component: ConfigureLayout,
  decorators: [Story => <NextIntlClientProvider locale="en" messages={messages}><div className="p-6"><Story /></div></NextIntlClientProvider>],
  args: { view },
} satisfies Meta<typeof ConfigureLayout>;

export default meta;
type Story = StoryObj<typeof meta>;

export const AccountRules: Story = {};
