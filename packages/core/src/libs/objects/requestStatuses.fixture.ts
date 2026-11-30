import type { PageRow } from '@/libs/workspace/pageFields';
import { readStatusModel, withFollowedStatus } from './statusModel';

/**
 * A fictional `request` type's status — a client asks a service team for a
 * change, the team triages it, does it, has it reviewed and delivers it — for
 * tests that need one status model to read (`statusModel.test.ts`,
 * `services/objects/statusField.test.ts`) and for tests that run where no YAML
 * can be read (the browser project). It mirrors no plugin: core names no
 * value, so any type that declares its status this way reads the same.
 */
export const REQUEST_STATUS_SCHEMA = {
  type: 'object',
  properties: {
    status: {
      'x-display': {
        label: 'Status',
        format: 'badge',
        group: 'Triage',
        tones: {
          new: 'muted',
          triaged: 'muted',
          deciding: 'warn',
          queued: 'muted',
          deferred: 'muted',
          building: 'info',
          in_review: 'info',
          changes_asked: 'warn',
          awaiting_approval: 'warn',
          stopped: 'bad',
          delivered: 'ok',
          confirmed: 'ok',
          answered: 'muted',
          out_of_scope: 'muted',
          duplicate: 'muted',
        },
      },
      'x-labels': {
        new: 'Not triaged',
        triaged: 'Triaged',
        deciding: 'Decide',
        queued: 'Queued',
        deferred: 'Deferred',
        building: 'In the works',
        in_review: 'In review',
        changes_asked: 'Changes asked',
        awaiting_approval: 'Waiting on your approval',
        stopped: 'Stopped · needs you',
        delivered: 'Delivered',
        confirmed: 'Delivered · confirmed',
        answered: 'Answered',
        out_of_scope: 'Out of scope',
        duplicate: 'Duplicate',
      },
      'x-groups': [
        {
          key: 'progress',
          label: 'In progress',
          role: 'progress',
          default: true,
          in: ['building', 'in_review', 'changes_asked', 'awaiting_approval', 'stopped'],
        },
        {
          key: 'proposed',
          label: 'Proposed',
          role: 'proposed',
          in: ['new', 'triaged', 'deciding', 'queued', 'deferred'],
          last: ['deferred'],
        },
        {
          key: 'done',
          label: 'Done',
          role: 'done',
          in: ['delivered', 'confirmed', 'answered'],
        },
        {
          key: 'archived',
          label: 'Archived',
          role: 'archived',
          in: ['out_of_scope', 'duplicate'],
        },
      ],
      'x-needs-you': ['deciding', 'changes_asked', 'awaiting_approval', 'stopped'],
      'x-transitions': {
        'created': 'new',
        'recommended': 'deciding',
        'starting': 'building',
        'building': 'building',
        'review': 'in_review',
        'changes': 'changes_asked',
        'approval_waits': 'awaiting_approval',
        'stopped': 'stopped',
        'delivered': 'delivered',
        'confirmed': 'confirmed',
        'resolved': 'answered',
        'duplicateOf:*': 'duplicate',
        'recommendationState:rejected': 'out_of_scope',
        'state:out_of_scope': 'out_of_scope',
        'state:delivered': 'delivered',
        'state:answered': 'answered',
        'state:deferred': 'deferred',
        'recommendationState:deferred': 'deferred',
        'state:building': 'building',
        'recommendationState:proposed': 'deciding',
        'recommendationState:approved': 'queued',
        'state:in_scope': 'queued',
        'state:triaged': 'triaged',
        'state:new': 'new',
      },
      'type': 'string',
      'description': 'Where the request stands, in one field: Proposed, In progress, Done or Archived. `statusLine` says what is happening in a sentence, `statusAt` when it was written.',
      'enum': [
        'new',
        'triaged',
        'deciding',
        'queued',
        'deferred',
        'building',
        'in_review',
        'changes_asked',
        'awaiting_approval',
        'stopped',
        'delivered',
        'confirmed',
        'answered',
        'out_of_scope',
        'duplicate',
      ],
    },
  },
};

export const REQUEST_STATUSES = readStatusModel(REQUEST_STATUS_SCHEMA)!;

/**
 * A request row as its writers leave it: a given `state` carries the status
 * a write of it carries (the type's `state:` transitions); a given `status` stays.
 * @param row - The row.
 */
export function withRequestStatus<T extends PageRow>(row: T): T {
  // Only the value: when it was written is the fixture's own business.
  const { statusAt: _at, statusLine: _line, ...meta } = withFollowedStatus(REQUEST_STATUSES, row.meta);
  return { ...row, meta: 'statusAt' in row.meta ? { ...meta, statusAt: row.meta.statusAt } : meta };
}
