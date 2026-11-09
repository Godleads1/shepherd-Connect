import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { attendanceTable, auditLogsTable, custodyEpisodesTable, db } from "@workspace/db";
import { recordChildRelease } from "./checkoutReleaseProof";
import { resolvePickupRequestsForCheckout } from "./classroomDisplayAlerts";

/**
 * Admin end-of-day cleanup for children whose records were left open after a
 * past service: attendance still dropped off / in transit / in class, or a
 * custody handover still requested / accepted. The child clearly went home;
 * closing the records is an admin override, audited per child, and sends no
 * parent notifications.
 */
export const STALE_CLEANUP_REASON = "End-of-day cleanup: record left open after a past service";
const OPEN_ATTENDANCE = ["dropped_off", "in_transit", "in_class"] as const;
const OPEN_CUSTODY = ["requested", "accepted"] as const;

async function findStale(beforeDate: string, childIds?: number[]) {
  const scope = (column: typeof attendanceTable.childId | typeof custodyEpisodesTable.childId) =>
    childIds ? [inArray(column, childIds)] : [];
  const [attendance, episodes] = await Promise.all([
    db.select({ childId: attendanceTable.childId, serviceDate: attendanceTable.serviceDate })
      .from(attendanceTable)
      .where(and(lt(attendanceTable.serviceDate, beforeDate), inArray(attendanceTable.status, [...OPEN_ATTENDANCE]), ...scope(attendanceTable.childId))),
    db.select({ childId: custodyEpisodesTable.childId, serviceDate: custodyEpisodesTable.serviceDate })
      .from(custodyEpisodesTable)
      .where(and(lt(custodyEpisodesTable.serviceDate, beforeDate), inArray(custodyEpisodesTable.status, [...OPEN_CUSTODY]), ...scope(custodyEpisodesTable.childId))),
  ]);
  const childDays = new Map<string, { childId: number; serviceDate: string }>();
  for (const row of [...attendance, ...episodes]) childDays.set(`${row.childId}|${row.serviceDate}`, row);
  return { childDays: [...childDays.values()], attendance: attendance.length, handovers: episodes.length };
}

/** Counts for the admin banner. */
export async function countStaleRecords(beforeDate: string) {
  const stale = await findStale(beforeDate);
  return { total: stale.childDays.length, attendance: stale.attendance, handovers: stale.handovers };
}

/**
 * Closes every stale child-day before `beforeDate`. Each child-day is its own
 * transaction under the same child-day lock as checkout and handover, and
 * re-checks state after locking, so a concurrent normal checkout wins.
 */
export async function resolveStaleRecords(input: {
  actorUserId: number; beforeDate: string;
  /** Limits cleanup to these children (used by tests; the route closes everything). */
  childIds?: number[];
}) {
  if (input.childIds?.length === 0) return { childDays: 0, attendanceClosed: 0, handoversReleased: 0, requestsCancelled: 0 };
  const { childDays } = await findStale(input.beforeDate, input.childIds);
  let attendanceClosed = 0, handoversReleased = 0, requestsCancelled = 0;

  for (const { childId, serviceDate } of childDays) {
    const outcome = await db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${childId}, ${Number(serviceDate.replace(/-/g, ""))})`);
      const now = new Date();
      const released = await tx.update(custodyEpisodesTable).set({
        status: "picked_up", pickedUpAt: now, pickedUpBy: input.actorUserId,
        checkoutMode: "admin_override", overrideReason: STALE_CLEANUP_REASON, overriddenBy: input.actorUserId,
      }).where(and(
        eq(custodyEpisodesTable.childId, childId), eq(custodyEpisodesTable.serviceDate, serviceDate),
        eq(custodyEpisodesTable.status, "accepted"),
      )).returning({ id: custodyEpisodesTable.id });
      const cancelled = await tx.update(custodyEpisodesTable).set({ status: "cancelled" }).where(and(
        eq(custodyEpisodesTable.childId, childId), eq(custodyEpisodesTable.serviceDate, serviceDate),
        eq(custodyEpisodesTable.status, "requested"),
      )).returning({ id: custodyEpisodesTable.id });
      const closed = await tx.update(attendanceTable).set({
        status: "picked_up", checkOutTime: now, checkedOutBy: input.actorUserId,
      }).where(and(
        eq(attendanceTable.childId, childId), eq(attendanceTable.serviceDate, serviceDate),
        inArray(attendanceTable.status, [...OPEN_ATTENDANCE]),
      )).returning({ id: attendanceTable.id, custodyEpisodeId: attendanceTable.custodyEpisodeId });
      await resolvePickupRequestsForCheckout(tx, { childId, serviceDate, actorUserId: input.actorUserId, resolvedAt: now });

      const release = { method: "admin_override" as const, reason: STALE_CLEANUP_REASON };
      for (const row of closed) {
        await recordChildRelease(tx, {
          actorUserId: input.actorUserId, childId, attendanceId: row.id, custodyEpisodeId: row.custodyEpisodeId, release,
        });
      }
      const auditedEpisodes = new Set(closed.map(row => row.custodyEpisodeId));
      for (const episode of released) {
        if (auditedEpisodes.has(episode.id)) continue;
        await recordChildRelease(tx, { actorUserId: input.actorUserId, childId, custodyEpisodeId: episode.id, release });
      }
      for (const episode of cancelled) {
        await tx.insert(auditLogsTable).values({
          userId: input.actorUserId,
          action: "custody_request_closed_stale",
          entityType: "custody_episode",
          entityId: episode.id,
          metadataJson: JSON.stringify({ childId, serviceDate, reason: STALE_CLEANUP_REASON }),
        });
      }
      return { closed: closed.length, released: released.length, cancelled: cancelled.length };
    });
    attendanceClosed += outcome.closed;
    handoversReleased += outcome.released;
    requestsCancelled += outcome.cancelled;
  }
  return { childDays: childDays.length, attendanceClosed, handoversReleased, requestsCancelled };
}
