import type { RunnerHello } from '@harness/shared';
import type { SessionTraffic } from '../services/runner-hub.ts';
import { isPlannerId } from './service.ts';

/**
 * Runner traffic of `planner-` ids goes to the PlannerService, the rest to the SessionManager
 * (DESIGN.md "Planner"). The SessionManager never sees a Planner id in `runner.hello`: it closes
 * every listed id that has no row in `sessions`.
 */
export function routeTraffic(planner: Omit<SessionTraffic, 'harnessCall'>, sessions: SessionTraffic): SessionTraffic {
  const to = (id: string) => (isPlannerId(id) ? planner : sessions);
  return {
    hello(hello: RunnerHello) {
      sessions.hello({ ...hello, liveSessionIds: hello.liveSessionIds.filter((id) => !isPlannerId(id)) });
      planner.hello({ ...hello, liveSessionIds: hello.liveSessionIds.filter(isPlannerId) });
    },
    event: (id, message) => to(id).event(id, message),
    ended: (params) => to(params.id).ended(params),
    permissionRequest: (params) => to(params.id).permissionRequest(params),
    permissionCancelled: (params) => to(params.id).permissionCancelled(params),
    // The Planner has no harness tools.
    harnessCall: (params) => sessions.harnessCall(params),
  };
}
