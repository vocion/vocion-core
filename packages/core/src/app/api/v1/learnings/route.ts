import { NextResponse } from 'next/server';
import { learningRuleMaxCharsFor } from '@/services/learnings/ruleLimit';
import { listNamespaces } from '@/services/MemoryService';
import { authApi, isErrorResponse } from '../_shared';

/**
 * GET /api/v1/learnings
 *
 * The org's learning steps with a rule count each — the index a client needs
 * before it can show, add to, or retarget rules. `ruleMaxChars` is the
 * workspace's rule limit (`defaults.learningRuleMaxChars`; 600 when it set
 * none), so a client can count against the number the writes enforce. (The
 * rules routes hold to it only once the workspace set it; adding a rule
 * through `POST /api/v1/learning-candidates` always does.)
 * Auth: tenant API token or dashboard session.
 * @param req
 */
export async function GET(req: Request) {
  const caller = await authApi(req);
  if (isErrorResponse(caller)) {
    return caller;
  }
  const [steps, ruleMaxChars] = await Promise.all([listNamespaces(caller.orgId), learningRuleMaxCharsFor(caller.orgId)]);
  return NextResponse.json({ steps, ruleMaxChars });
}
