import type { RunnerHello } from '@harness/shared';
import type { SessionTraffic } from '../services/runner-hub.ts';
import { isPlannerId } from './service.ts';

/** The Planner has no harness tools, and needs no lock and no slot: its draft ends with its result. */
export type PlannerTraffic = Omit<SessionTraffic, 'harnessCall' | 'turns' | 'turnOver' | 'turnUnclear'>;

/**
 * Runner traffic of `planner-` ids goes to the PlannerService, the rest to the SessionManager
 * (DESIGN.md "Planner"). The SessionManager never sees a Planner id in `runner.hello`: it closes
 * every listed id that has no row in `sessions`.
 */
export function routeTraffic(planner: PlannerTraffic, sessions: SessionTraffic): SessionTraffic {
  const to = (id: string) => (isPlannerId(id) ? planner : sessions);
  return {
    hello(hello: RunnerHello) {
      sessions.hello({ ...hello, liveSessionIds: hello.liveSessionIds.filter((id) => !isPlannerId(id)) });
      planner.hello({ ...hello, liveSessionIds: hello.liveSessionIds.filter(isPlannerId) });
    },
    turns({ inTurn, unclear }) {
      const own = (id: string) => !isPlannerId(id);
      sessions.turns({ inTurn: inTurn.filter(own), unclear: unclear.filter(own) });
    },
    turnOver(id) {
      if (!isPlannerId(id)) sessions.turnOver(id);
    },
    turnUnclear(id) {
      if (!isPlannerId(id)) sessions.turnUnclear(id);
    },
    event: (id, message) => to(id).event(id, message),
    ended: (params) => to(params.id).ended(params),
    permissionRequest: (params) => to(params.id).permissionRequest(params),
    permissionCancelled: (params) => to(params.id).permissionCancelled(params),
    harnessCall: (params) => sessions.harnessCall(params),
  };
}
