import cron from "node-cron";
import { eq, and } from "drizzle-orm";
import {
  db,
  pool,
  pickupDelegatesTable,
  familiesTable,
  childrenTable,
  usersTable,
  teacherAllocationsTable,
  teachersTable,
  staffScansTable,
} from "@workspace/db";
import { logger } from "./logger";
import { sendNotification } from "./notify";
import { cleanupNotificationDeliveryHistory } from "../services/notificationDeliveryWorker";
import { promoteChildrenByAge } from "../services/agePromotion";
import { serviceDateAt } from "./serviceTime";
import { churchProfileSync, deploymentProfile } from "./churchProfile";

/**
 * Attempt to acquire a named scheduler lock using an atomic DB upsert.
 * Returns true if this instance should run the job, false if another instance
 * already ran it within the given window (default 5 minutes).
 *
 * Pattern: INSERT … ON CONFLICT DO UPDATE … WHERE locked_at is old enough → RETURNING
 * If the row was NOT updated (another instance holds a fresh lock), returns 0 rows → false.
 */
async function acquireSchedulerLock(jobName: string, windowMinutes = 5): Promise<boolean> {
  try {
    const { rows } = await pool.query<{ job_name: string }>(
      `INSERT INTO scheduler_locks (job_name, locked_at) VALUES ($1, now())
       ON CONFLICT (job_name) DO UPDATE
         SET locked_at = now()
         WHERE scheduler_locks.locked_at < now() - ($2 || ' minutes')::interval
       RETURNING job_name`,
      [jobName, String(windowMinutes)],
    );
    return rows.length > 0;
  } catch {
    // If the lock table doesn't exist yet or any DB error, default to running the job.
    return true;
  }
}

// Service start times come from the church profile (SERVICE_1_START /
// SERVICE_2_START, church local time = WAT, UTC+1). Checkpoints and clock-out
// reminders keep their original offsets from each start, so the default
// 07:00 / 10:30 times reproduce the original schedule exactly.
const WAT_OFFSET_MINUTES = 60;

function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return h * 60 + m;
}

/** Sunday cron (in UTC) for a church-local time given as minutes after midnight. */
export function sundayCronAt(localMinutes: number): string {
  const utc = localMinutes - WAT_OFFSET_MINUTES;
  if (utc < 0 || utc >= 24 * 60) throw new Error(`Service time ${localMinutes} min is outside Sunday in UTC`);
  return `${utc % 60} ${Math.floor(utc / 60)} * * 0`;
}

export function localClockLabel(localMinutes: number): string {
  const h = Math.floor(localMinutes / 60), m = localMinutes % 60;
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${hour12}:${String(m).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`;
}

export function buildSundaySchedule(service1Start: string, service2Start: string) {
  const s1 = minutesOf(service1Start), s2 = minutesOf(service2Start);
  const checkpoint = (at: number, service: "1st" | "2nd", slot: "7am" | "10:30am") =>
    ({ cron: sundayCronAt(at), label: localClockLabel(at), service, slot });
  return {
    checkpoints: [
      checkpoint(s1, "1st", "7am"),
      checkpoint(s1 + 90, "1st", "7am"),
      checkpoint(s1 + 150, "1st", "7am"),
      checkpoint(s2 - 30, "2nd", "10:30am"),
      checkpoint(s2 + 30, "2nd", "10:30am"),
      checkpoint(s2 + 90, "2nd", "10:30am"),
    ],
    clockOutReminders: [
      { cron: sundayCronAt(s1 + 165), service: "1st" as const, label: churchProfileSync().service1Label },
      { cron: sundayCronAt(s2 + 105), service: "2nd" as const, label: churchProfileSync().service2Label },
    ],
  };
}

const { checkpoints: SUNDAY_CHECKPOINTS, clockOutReminders: CLOCK_OUT_REMINDERS } =
  buildSundaySchedule(deploymentProfile.service1Start, deploymentProfile.service2Start);

/** Get the set of userIds for staff scheduled for a given serviceSlot on today's Sunday */
async function getScheduledUserIds(today: string, slot: "7am" | "10:30am"): Promise<Set<number>> {
  const rows = await db
    .select({ userId: teachersTable.userId })
    .from(teacherAllocationsTable)
    .innerJoin(teachersTable, eq(teachersTable.id, teacherAllocationsTable.teacherId))
    .where(
      and(
        eq(teacherAllocationsTable.serviceDate, today),
        eq(teacherAllocationsTable.serviceSlot, slot)
      )
    );
  return new Set(rows.map(r => r.userId));
}

async function runBirthdayPromotions(reason: "daily" | "catch_up"): Promise<boolean> {
  // Separate locks so a catch-up shortly before midnight cannot suppress the
  // daily run. Moves are conditional updates, so an overlap is harmless.
  if (!await acquireSchedulerLock(`birthday_class_promotion_${reason}`, reason === "daily" ? 60 : 5)) return true;
  try {
    const { promoted, noClassAvailable } = await promoteChildrenByAge({ trigger: "birthday_schedule" });
    logger.info({ reason, promoted: promoted.length, noClassAvailable: noClassAvailable.length },
      "scheduler: birthday class promotion completed");
    return true;
  } catch (err) {
    logger.error({ err, reason }, "scheduler: birthday class promotion failed");
    return false;
  }
}

let birthdayPromotionDate: string | null = null;
/**
 * Runs birthday promotions once per church day on this instance. Called on
 * startup and on incoming requests, because autoscaled instances may be
 * asleep (and miss the midnight cron) when a birthday starts.
 */
export function ensureBirthdayPromotionsToday(): void {
  const today = serviceDateAt();
  if (birthdayPromotionDate === today) return;
  birthdayPromotionDate = today;
  void runBirthdayPromotions("catch_up").then(ok => {
    if (!ok && birthdayPromotionDate === today) birthdayPromotionDate = null;
  });
}

export function startScheduler() {
  // Children move up to the class for their new age on their birthday:
  // 00:10 WAT (23:10 UTC) daily, plus a once-a-day catch-up on startup and on
  // the first request of each day.
  cron.schedule("10 23 * * *", () => { void runBirthdayPromotions("daily"); });
  ensureBirthdayPromotionsToday();

  // Daily bounded retention for terminal delivery coordination and consumed or
  // long-expired one-time SSE tickets. The database lock keeps this singleton
  // across horizontally scaled API instances.
  cron.schedule("20 2 * * *", async () => {
    if (!await acquireSchedulerLock("notification_delivery_retention", 60)) return;
    try {
      const deleted = await cleanupNotificationDeliveryHistory();
      logger.info(deleted, "scheduler: notification delivery retention completed");
    } catch (err) {
      logger.error({ err }, "scheduler: notification delivery retention failed");
    }
  });

  // Every Sunday at 15:00 WAT (14:00 UTC):
  //   1. Delete all pickup delegates (clean for next service)
  //   2. Delete all guest families + their children
  cron.schedule("0 14 * * 0", async () => {
    if (!await acquireSchedulerLock("sunday_cleanup", 30)) {
      logger.info("scheduler: sunday_cleanup already ran on another instance — skipping");
      return;
    }
    logger.info("scheduler: Sunday 3 pm WAT — running service cleanup");
    try {
      const delegates = await db
        .delete(pickupDelegatesTable)
        .returning({ id: pickupDelegatesTable.id });
      logger.info({ deleted: delegates.length }, "scheduler: pickup delegates cleared");
    } catch (err) {
      logger.error({ err }, "scheduler: failed to clear pickup delegates");
    }
    try {
      const guestFamilies = await db
        .select({ id: familiesTable.id })
        .from(familiesTable)
        .where(eq(familiesTable.isGuest, true));
      for (const fam of guestFamilies) {
        await db.delete(childrenTable).where(eq(childrenTable.familyId, fam.id));
      }
      const deleted = await db
        .delete(familiesTable)
        .where(eq(familiesTable.isGuest, true))
        .returning({ id: familiesTable.id });
      logger.info({ deleted: deleted.length }, "scheduler: guest families cleared");
    } catch (err) {
      logger.error({ err }, "scheduler: failed to clear guest families");
    }
  });

  // Sunday attendance checkpoint notifications (service-aware)
  for (const checkpoint of SUNDAY_CHECKPOINTS) {
    cron.schedule(checkpoint.cron, async () => {
      const lockKey = `checkpoint_${checkpoint.slot}_${checkpoint.label.replace(/\s+/g, "_")}`;
      if (!await acquireSchedulerLock(lockKey, 10)) {
        logger.info({ interval: checkpoint.label }, "scheduler: checkpoint already ran on another instance — skipping");
        return;
      }
      logger.info(
        { interval: checkpoint.label, service: checkpoint.service },
        "scheduler: Sunday attendance checkpoint — sending notifications"
      );
      try {
        const today = new Date().toISOString().slice(0, 10);
        const allUsers = await db
          .select({ id: usersTable.id, role: usersTable.role })
          .from(usersTable)
          .where(eq(usersTable.isActive, true));

        // Get teachers allocated to the OTHER service slot for this checkpoint.
        // Those teachers should NOT be notified (they're scheduled for the other service).
        const oppositeSlot = checkpoint.slot === "7am" ? "10:30am" : "7am";
        const oppositeOnlyIds = await getScheduledUserIds(today, oppositeSlot);
        // Also check if they have an allocation for THIS slot (meaning they serve both)
        const thisSlotIds = await getScheduledUserIds(today, checkpoint.slot);

        const recipients = allUsers.filter(u => {
          if (!["teacher", "support", "attendant"].includes(u.role as string)) return false;
          if (u.role !== "teacher") return true; // support/attendant always notified
          // Teacher: notify if they have this slot OR no allocation at all
          const inOppositeOnly = oppositeOnlyIds.has(u.id) && !thisSlotIds.has(u.id);
          return !inOppositeOnly;
        });

        for (const member of recipients) {
          await sendNotification({
            userId: member.id,
            type: "info",
            title: `📍 ${checkpoint.label} Attendance Check-in`,
            message: `Time to scan the attendance QR code for the ${checkpoint.service} service. Open the app → Service Attendance.`,
            identity: `scheduled-checkpoint:${today}:${checkpoint.slot}:${checkpoint.label}:user:${member.id}`,
          });
        }

        logger.info(
          { count: recipients.length, interval: checkpoint.label },
          "scheduler: attendance check-in notifications sent"
        );
      } catch (err) {
        logger.error(
          { err, interval: checkpoint.label },
          "scheduler: attendance notification failed"
        );
      }
    });
  }

  // Clock-out reminders — only send to staff who have scanned today for that service
  for (const reminder of CLOCK_OUT_REMINDERS) {
    cron.schedule(reminder.cron, async () => {
      if (!await acquireSchedulerLock(`clockout_reminder_${reminder.service}`, 10)) {
        logger.info({ service: reminder.service }, "scheduler: clock-out reminder already ran on another instance — skipping");
        return;
      }
      logger.info(
        { service: reminder.service },
        "scheduler: clock-out reminder — sending notifications"
      );
      try {
        const today = new Date().toISOString().slice(0, 10);

        // Find staff who scanned checkpoints for this service today but haven't clocked out
        const todayScans = await db
          .select()
          .from(staffScansTable)
          .where(eq(staffScansTable.serviceDate, today));

        const serviceScans = todayScans.filter(
          s => s.service === reminder.service && s.scanType === "checkpoint"
        );
        const alreadyOut = new Set(
          todayScans
            .filter(s => s.service === reminder.service && (s.scanType === "clock_out" || s.scanType === "emergency_out"))
            .map(s => s.userId)
        );

        const toNotify = new Set(
          serviceScans
            .filter(s => !alreadyOut.has(s.userId))
            .map(s => s.userId)
        );

        for (const userId of toNotify) {
          await sendNotification({
            userId,
            type: "info",
            title: `🔔 Clock Out — ${reminder.label}`,
            message: `The ${reminder.label} has ended. Please clock out on the Service Attendance page. God bless you for serving!`,
            identity: `scheduled-clockout:${today}:${reminder.service}:user:${userId}`,
          });
        }

        logger.info(
          { count: toNotify.size, service: reminder.service },
          "scheduler: clock-out reminders sent"
        );
      } catch (err) {
        logger.error(
          { err, service: reminder.service },
          "scheduler: clock-out reminder failed"
        );
      }
    });
  }

  // Saturday 10:00 WAT (9:00 UTC): auto-schedule every active teacher with a
  // permanent class for tomorrow's Sunday services and remind them.
  cron.schedule("0 9 * * 6", async () => {
    if (!await acquireSchedulerLock("saturday_auto_schedule", 60)) {
      logger.info("scheduler: saturday_auto_schedule already ran on another instance — skipping");
      return;
    }
    logger.info("scheduler: Saturday — auto-scheduling teachers for tomorrow's services");
    try {
      // Tomorrow in WAT (Saturday +1 day = Sunday)
      const sunday = new Date(Date.now() + 60 * 60 * 1000 + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

      const teachers = await db.select().from(teachersTable);
      let created = 0;
      let reminded = 0;
      let skippedNoClass = 0;

      for (const teacher of teachers) {
        const [user] = await db.select().from(usersTable).where(eq(usersTable.id, teacher.userId));
        if (!user || user.isActive === false || user.role !== "teacher") continue;
        if (!user.primaryClassId) { skippedNoClass++; continue; }

        let allocatedSlots: string[] = [];
        for (const slot of ["7am", "10:30am"] as const) {
          const [alloc] = await db.insert(teacherAllocationsTable).values({
            teacherId: teacher.id,
            classId: user.primaryClassId,
            serviceDate: sunday,
            serviceSlot: slot,
            status: "scheduled",
          }).onConflictDoNothing().returning();
          if (alloc) { created++; allocatedSlots.push(slot); }
        }

        // Remind every scheduled teacher (whether allocated just now or earlier by an admin)
        await sendNotification({
          userId: user.id,
          type: "schedule_reminder",
          title: "⛪ You're On Duty Tomorrow",
          message: `Reminder: you are scheduled to serve in Junior Church tomorrow (${sunday}). Please arrive on time and clock in when you get there. God bless you for serving!`,
          metadata: { serviceDate: sunday, slots: allocatedSlots },
            identity: `scheduled-duty:${sunday}:user:${user.id}`,
        });
        reminded++;
      }

      logger.info({ created, reminded, skippedNoClass, sunday }, "scheduler: Saturday auto-schedule complete");
    } catch (err) {
      logger.error({ err }, "scheduler: Saturday auto-schedule failed");
    }
  });

  logger.info(
    "scheduler: started (Sunday cleanup + 6 check-in notifications + 2 clock-out reminders + Saturday auto-schedule)"
  );
}
