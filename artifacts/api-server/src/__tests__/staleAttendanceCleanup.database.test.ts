import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import app from "../app";
import { generateToken } from "../middlewares/auth";
import { serviceDateAt } from "../lib/serviceTime";
import { STALE_CLEANUP_REASON, countStaleRecords, resolveStaleRecords } from "../services/staleAttendanceCleanup";

const databaseDescribe = process.env.RUN_DATABASE_ATTENDANCE_TESTS === "true" ? describe : describe.skip;
const prefix = `stale-cleanup-${Date.now()}`;
const pastDay = "2026-01-04";
const otherPastDay = "2026-01-11";
const today = serviceDateAt();
let adminId = 0, teacherId = 0, familyId = 0, classId = 0;
let inClassId = 0, droppedId = 0, requestedId = 0, todayId = 0, pickedUpId = 0;
let inClassEpisode = 0, requestedEpisode = 0, pickedUpEpisode = 0;
let inClassAttendance = 0, droppedAttendance = 0, todayAttendance = 0;

const fixtureChildren = () => [inClassId, droppedId, requestedId, todayId, pickedUpId];
function token(id: number, role: "teacher" | "admin") {
  return `Bearer ${generateToken({ userId: id, email: `${prefix}-${id}@test`, role, firstName: "T", lastName: "U" })}`;
}
async function one(query: ReturnType<typeof sql>) {
  return (await db.execute(query)).rows[0] as Record<string, unknown>;
}

beforeAll(async () => {
  classId = Number((await one(sql`
    INSERT INTO classes (name, age_min, age_max, capacity, room_location, service_slot)
    VALUES (${prefix}, 1, 12, 50, 'A', '7am') RETURNING id`)).id);
  const users = (await db.execute(sql`
    INSERT INTO users (email, password_hash, first_name, last_name, role, status, is_active) VALUES
      (${`${prefix}-admin@test`}, 'x', 'Stale', 'Admin', 'admin', 'active', true),
      (${`${prefix}-teacher@test`}, 'x', 'Stale', 'Teacher', 'teacher', 'active', true)
    RETURNING id, role`)).rows as Array<{ id: number; role: string }>;
  adminId = Number(users.find(u => u.role === "admin")!.id);
  teacherId = Number(users.find(u => u.role === "teacher")!.id);
  familyId = Number((await one(sql`
    INSERT INTO families (family_code) VALUES (${`FAM-${prefix.slice(-8)}`}) RETURNING id`)).id);
  const kids = (await db.execute(sql`
    INSERT INTO children (family_id, first_name, last_name, dob, gender, current_class_id) VALUES
      (${familyId}, 'InClass', 'Child', '2020-01-01', 'female', ${classId}),
      (${familyId}, 'Dropped', 'Child', '2020-01-01', 'male', ${classId}),
      (${familyId}, 'Requested', 'Child', '2020-01-01', 'female', ${classId}),
      (${familyId}, 'Today', 'Child', '2020-01-01', 'male', ${classId}),
      (${familyId}, 'PickedUp', 'Child', '2020-01-01', 'female', ${classId})
    RETURNING id, first_name`)).rows as Array<{ id: number; first_name: string }>;
  [inClassId, droppedId, requestedId, todayId, pickedUpId] =
    ["InClass", "Dropped", "Requested", "Today", "PickedUp"].map(n => Number(kids.find(k => k.first_name === n)!.id));

  const episode = async (childId: number, day: string, status: "requested" | "accepted") => Number((await one(sql`
    INSERT INTO custody_episodes (child_id, family_id, service_date, requested_services, requested_by, status, custodian_user_id, accepted_at)
    VALUES (${childId}, ${familyId}, ${day}, 'first', ${adminId}, ${status},
      ${status === "accepted" ? teacherId : null}, ${status === "accepted" ? sql`now()` : null})
    RETURNING id`)).id);
  inClassEpisode = await episode(inClassId, pastDay, "accepted");
  requestedEpisode = await episode(requestedId, otherPastDay, "requested");
  pickedUpEpisode = await episode(pickedUpId, pastDay, "accepted");

  const attendance = async (childId: number, day: string, status: string, episodeId: number | null) => Number((await one(sql`
    INSERT INTO attendance (child_id, class_id, service_date, service_slot, check_in_time, checked_in_by, status, custody_episode_id)
    VALUES (${childId}, ${classId}, ${day}, '7am', now(), ${adminId}, ${status}, ${episodeId})
    RETURNING id`)).id);
  inClassAttendance = await attendance(inClassId, pastDay, "in_class", inClassEpisode);
  droppedAttendance = await attendance(droppedId, pastDay, "dropped_off", null);
  todayAttendance = await attendance(todayId, today, "in_class", null);
  await attendance(pickedUpId, pastDay, "picked_up", pickedUpEpisode);

  await db.execute(sql`
    INSERT INTO pickup_requests (child_id, class_id, service_date, requested_by, child_name, parent_name, class_name)
    VALUES (${inClassId}, ${classId}, ${pastDay}, ${adminId}, 'InClass Child', 'Parent', ${prefix})`);
});

afterAll(async () => {
  const kids = sql.join(fixtureChildren(), sql`, `);
  for (const query of [
    sql`DELETE FROM audit_logs WHERE action IN ('child_released', 'custody_request_closed_stale')
          AND (metadata_json::jsonb->>'childId')::int IN (${kids})`,
    sql`DELETE FROM pickup_requests WHERE child_id IN (${kids})`,
    sql`DELETE FROM attendance WHERE child_id IN (${kids})`,
    sql`DELETE FROM custody_episodes WHERE child_id IN (${kids})`,
    sql`DELETE FROM children WHERE id IN (${kids})`,
    sql`DELETE FROM families WHERE id = ${familyId}`,
    sql`DELETE FROM users WHERE id IN (${adminId}, ${teacherId})`,
    sql`DELETE FROM classes WHERE id = ${classId}`,
  ]) {
    try { await db.execute(query); } catch {}
  }
});

databaseDescribe("closing records left open after past services", () => {
  it("counts in-class children and open handovers, not only drop-offs", async () => {
    const counts = await countStaleRecords(today);
    // At least the four fixture child-days (other dev data may add more).
    expect(counts.total).toBeGreaterThanOrEqual(4);
    const res = await request(app).get("/api/attendance/stale").set("Authorization", token(adminId, "admin")).expect(200);
    expect(res.body).toEqual({ total: expect.any(Number), attendance: expect.any(Number), handovers: expect.any(Number) });
    expect(res.body.total).toBeGreaterThanOrEqual(4);
  });

  it("only lets an admin clear old records", async () => {
    await request(app).post("/api/attendance/resolve-stale").set("Authorization", token(teacherId, "teacher")).expect(403);
  });

  it("closes attendance and handovers as an audited admin override, leaving today alone", async () => {
    const result = await resolveStaleRecords({ actorUserId: adminId, beforeDate: today, childIds: fixtureChildren() });
    expect(result).toEqual({ childDays: 4, attendanceClosed: 2, handoversReleased: 2, requestsCancelled: 1 });

    const attendance = (await db.execute(sql`
      SELECT id, status, checked_out_by FROM attendance WHERE child_id IN (${sql.join(fixtureChildren(), sql`, `)})`)).rows as
      Array<{ id: number; status: string; checked_out_by: number | null }>;
    const byId = new Map(attendance.map(a => [Number(a.id), a]));
    expect(byId.get(inClassAttendance)).toMatchObject({ status: "picked_up", checked_out_by: adminId });
    expect(byId.get(droppedAttendance)).toMatchObject({ status: "picked_up", checked_out_by: adminId });
    expect(byId.get(todayAttendance)?.status).toBe("in_class");

    const episodes = (await db.execute(sql`
      SELECT id, status, checkout_mode, override_reason, overridden_by, picked_up_by, custodian_user_id
      FROM custody_episodes WHERE id IN (${inClassEpisode}, ${requestedEpisode}, ${pickedUpEpisode})`)).rows as Array<Record<string, unknown>>;
    const episode = (id: number) => episodes.find(e => Number(e.id) === id);
    for (const id of [inClassEpisode, pickedUpEpisode]) {
      expect(episode(id)).toMatchObject({
        status: "picked_up", checkout_mode: "admin_override", override_reason: STALE_CLEANUP_REASON,
        overridden_by: adminId, picked_up_by: adminId, custodian_user_id: teacherId,
      });
    }
    expect(episode(requestedEpisode)).toMatchObject({ status: "cancelled", checkout_mode: null });

    expect((await one(sql`SELECT status FROM pickup_requests WHERE child_id = ${inClassId}`)).status).toBe("resolved");

    const audits = (await db.execute(sql`
      SELECT action, entity_type, entity_id, metadata_json FROM audit_logs
      WHERE action IN ('child_released', 'custody_request_closed_stale')
        AND (metadata_json::jsonb->>'childId')::int IN (${sql.join(fixtureChildren(), sql`, `)})`)).rows as
      Array<{ action: string; entity_type: string; entity_id: number; metadata_json: string }>;
    expect(audits.map(a => `${a.action}:${a.entity_type}:${a.entity_id}`).sort()).toEqual([
      `child_released:attendance:${droppedAttendance}`,
      `child_released:attendance:${inClassAttendance}`,
      `child_released:custody_episode:${pickedUpEpisode}`,
      `custody_request_closed_stale:custody_episode:${requestedEpisode}`,
    ].sort());
    for (const audit of audits.filter(a => a.action === "child_released")) {
      expect(JSON.parse(audit.metadata_json)).toMatchObject({ method: "admin_override", overrideReason: STALE_CLEANUP_REASON });
    }

    const again = await resolveStaleRecords({ actorUserId: adminId, beforeDate: today, childIds: fixtureChildren() });
    expect(again).toEqual({ childDays: 0, attendanceClosed: 0, handoversReleased: 0, requestsCancelled: 0 });
  });
});
