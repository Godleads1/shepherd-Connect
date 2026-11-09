import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { auditLogsTable, childrenTable, classesTable, db } from "@workspace/db";
import { serviceDateAt } from "../lib/serviceTime";

/**
 * Children move up to the class for their new age on their birthday.
 *
 * Ages are counted on the church's calendar day (Africa/Lagos), not the
 * server's clock, so a birthday counts from local midnight. A child is only
 * moved when they have grown older than their current class; children placed
 * in an older class on purpose are left alone until they outgrow it.
 */

export interface PromotionChild { id: number; dob: string; currentClassId: number | null }
export interface PromotionClass { id: number; name: string; ageMin: number; ageMax: number; serviceSlot: string }
export interface PromotionPlan {
  childId: number;
  age: number;
  from: PromotionClass;
  to: PromotionClass | null;
}

/** Whole years between a YYYY-MM-DD date of birth and a YYYY-MM-DD day. */
export function ageOnDate(dob: string, onDate: string): number {
  const [by, bm, bd] = dob.slice(0, 10).split("-").map(Number);
  const [ty, tm, td] = onDate.slice(0, 10).split("-").map(Number);
  return ty - by - (tm < bm || (tm === bm && td < bd) ? 1 : 0);
}

/** Best class for an age: same service first, then the narrowest age band. */
export function classForAge(age: number, classes: PromotionClass[], preferredSlot: string): PromotionClass | null {
  const matches = classes.filter(c => c.ageMin <= age && c.ageMax >= age);
  matches.sort((a, b) =>
    Number(b.serviceSlot === preferredSlot) - Number(a.serviceSlot === preferredSlot)
    || (a.ageMax - a.ageMin) - (b.ageMax - b.ageMin)
    || a.ageMin - b.ageMin
    || a.id - b.id);
  return matches[0] ?? null;
}

/** Children who are older than their current class, with where they should go. */
export function planAgePromotions(children: PromotionChild[], classes: PromotionClass[], onDate: string): PromotionPlan[] {
  const byId = new Map(classes.map(c => [c.id, c]));
  const plans: PromotionPlan[] = [];
  for (const child of children) {
    const from = child.currentClassId == null ? undefined : byId.get(child.currentClassId);
    if (!from) continue;
    const age = ageOnDate(child.dob, onDate);
    if (age <= from.ageMax) continue;
    plans.push({ childId: child.id, age, from, to: classForAge(age, classes, from.serviceSlot) });
  }
  return plans;
}

async function loadPlans(childIds: number[] | undefined, onDate: string) {
  if (childIds && childIds.length === 0) return [];
  const conditions = [isNotNull(childrenTable.currentClassId)];
  if (childIds) conditions.push(inArray(childrenTable.id, childIds));
  const [children, classes] = await Promise.all([
    db.select({ id: childrenTable.id, dob: childrenTable.dob, currentClassId: childrenTable.currentClassId })
      .from(childrenTable).where(and(...conditions)),
    db.select({
      id: classesTable.id, name: classesTable.name, ageMin: classesTable.ageMin,
      ageMax: classesTable.ageMax, serviceSlot: classesTable.serviceSlot,
    }).from(classesTable),
  ]);
  return planAgePromotions(children, classes as PromotionClass[], onDate);
}

/** Aged-out children for admin review, without changing anything. */
export async function listAgePromotionCandidates(childIds?: number[], onDate = serviceDateAt()) {
  return loadPlans(childIds, onDate);
}

export interface PromotionResult { childId: number; fromClassId: number; toClassId: number; newClass: string }

/**
 * Moves aged-out children into the class for their age. Each move is its own
 * transaction, only applies if the child is still in the class we planned
 * from (so a concurrent manual change wins), and is written to the audit log.
 */
export async function promoteChildrenByAge(options: {
  childIds?: number[];
  actorId?: number | null;
  trigger: "birthday_schedule" | "admin";
  onDate?: string;
}): Promise<{ promoted: PromotionResult[]; noClassAvailable: number[] }> {
  const plans = await loadPlans(options.childIds, options.onDate ?? serviceDateAt());
  const promoted: PromotionResult[] = [];
  const noClassAvailable: number[] = [];
  for (const plan of plans) {
    if (!plan.to) { noClassAvailable.push(plan.childId); continue; }
    const to = plan.to;
    const moved = await db.transaction(async tx => {
      const updated = await tx.update(childrenTable).set({ currentClassId: to.id })
        .where(and(eq(childrenTable.id, plan.childId), eq(childrenTable.currentClassId, plan.from.id)))
        .returning({ id: childrenTable.id });
      if (updated.length === 0) return false;
      await tx.insert(auditLogsTable).values({
        userId: options.actorId ?? null,
        action: "child_class_promoted_by_age",
        entityType: "child",
        entityId: plan.childId,
        metadataJson: JSON.stringify({
          trigger: options.trigger, age: plan.age,
          fromClassId: plan.from.id, fromClassName: plan.from.name,
          toClassId: to.id, toClassName: to.name,
        }),
      });
      return true;
    });
    if (moved) promoted.push({ childId: plan.childId, fromClassId: plan.from.id, toClassId: to.id, newClass: to.name });
  }
  return { promoted, noClassAvailable };
}
