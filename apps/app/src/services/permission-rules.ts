import { asc, eq } from 'drizzle-orm';
import { PermissionRule } from '@harness/shared';
import type { PermissionDecision } from '@harness/shared';
import type { Db } from '../db/client.ts';
import { permissionRules } from '../db/schema.ts';
import { newId } from '../ids.ts';

/** Rules the user added with "always for this agent". They apply to every later start of that agent. */
export class PermissionRulesService {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  forAgent(agent: string): { rule: string; decision: PermissionDecision }[] {
    return this.#db
      .select({ rule: permissionRules.rule, decision: permissionRules.decision })
      .from(permissionRules)
      .where(eq(permissionRules.agent, agent))
      .orderBy(asc(permissionRules.createdAt), asc(permissionRules.id))
      .all();
  }

  allow(agent: string, rules: readonly string[]): void {
    for (const rule of rules) {
      this.#db
        .insert(permissionRules)
        .values({ id: newId(), agent, rule: PermissionRule.parse(rule), decision: 'allow' })
        .onConflictDoUpdate({ target: [permissionRules.agent, permissionRules.rule], set: { decision: 'allow' } })
        .run();
    }
  }
}
