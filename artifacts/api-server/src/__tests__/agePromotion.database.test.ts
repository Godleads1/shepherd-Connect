import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import app from "../app";
import { generateToken } from "../middlewares/auth";
import { promoteChildrenByAge } from "../services/agePromotion";
import { serviceDateAt } from "../lib/serviceTime";

const databaseDescribe = process.env.RUN_DATABASE_ATTENDANCE_TESTS === "true" ? describe : describe.skip;
const prefix = `age-promo-${Date.now()}`;
// Ages no real class uses, so the fixture classes are the only matches.
const year = Number(serviceDateAt().slice(0, 4));
const dobForAge = (age: number) => `${year - age}-01-01`;
let adminId = 0, teacherId = 0, familyId = 0;
let class39 = 0, class40 = 0, class40Other = 0;
let agedOutId = 0, inRangeId = 0, noClassId = 0, selectedId = 0, unselectedId = 0;

function token(id: number, role: "teacher" | "admin") {
  return `Bearer ${generateToken({ userId: id, email: `${prefix}-${id}@test`, role, firstName: "T", lastName: "U" })}`;
}
async function classOf(childId: number) {
  return Number((await db.execute(sql`SELECT current_class_id FROM children WHERE id = ${childId}`)).rows[0].current_class_id);
}

beforeAll(async () => {
  const classRows = (await db.execute(sql`
    INSERT INTO classes (name, age_min, age_max, capacity, room_location, service_slot) VALUES
      (${`${prefix}-39`}, 39, 39, 50, 'A', '7am'),
      (${`${prefix}-40`}, 40, 40, 50, 'B', '7am'),
      (${`${prefix}-40-late`}, 40, 40, 50, 'C', '10:30am')
    RETURNING id, room_location`)).rows as Array<{ id: number; room_location: string }>;
  [class39, class40, class40Other] = ["A", "B", "C"].map(r => Number(classRows.find(c => c.room_location === r)!.id));

  const users = (await db.execute(sql`
    INSERT INTO users (email, password_hash, first_name, last_name, role, status, is_active) VALUES
      (${`${prefix}-admin@test`}, 'x', 'Promo', 'Admin', 'admin', 'active', true),
      (${`${prefix}-teacher@test`}, 'x', 'Promo', 'Teacher', 'teacher', 'active', true)
    RETURNING id, role`)).rows as Array<{ id: number; role: string }>;
  adminId = Number(users.find(u => u.role === "admin")!.id);
  teacherId = Number(users.find(u => u.role === "teacher")!.id);

  familyId = Number((await db.execute(sql`
    INSERT INTO families (family_code) VALUES (${`FAM-${prefix.slice(-8)}`}) RETURNING id`)).rows[0].id);
  const kids = (await db.execute(sql`
    INSERT INTO children (family_id, first_name, last_name, dob, gender, current_class_id) VALUES
      (${familyId}, 'AgedOut', 'Child', ${dobForAge(40)}, 'female', ${class39}),
      (${familyId}, 'InRange', 'Child', ${dobForAge(39)}, 'male', ${class39}),
      (${familyId}, 'NoClass', 'Child', ${dobForAge(41)}, 'male', ${class40}),
      (${familyId}, 'Selected', 'Child', ${dobForAge(40)}, 'female', ${class39}),
      (${familyId}, 'Unselected', 'Child', ${dobForAge(40)}, 'male', ${class39})
    RETURNING id, first_name`)).rows as Array<{ id: number; first_name: string }>;
  const kid = (name: string) => Number(kids.find(k => k.first_name === name)!.id);
  [agedOutId, inRangeId, noClassId, selectedId, unselectedId] =
    ["AgedOut", "InRange", "NoClass", "Selected", "Unselected"].map(kid);
});

afterAll(async () => {
  const kids = [agedOutId, inRangeId, noClassId, selectedId, unselectedId];
  for (const query of [
    sql`DELETE FROM audit_logs WHERE entity_type = 'child' AND entity_id IN (${sql.join(kids, sql`, `)})`,
    sql`DELETE FROM children WHERE id IN (${sql.join(kids, sql`, `)})`,
    sql`DELETE FROM families WHERE id = ${familyId}`,
    sql`DELETE FROM users WHERE id IN (${adminId}, ${teacherId})`,
    sql`DELETE FROM classes WHERE id IN (${class39}, ${class40}, ${class40Other})`,
  ]) {
    try { await db.execute(query); } catch {}
  }
});

databaseDescribe("birthday class promotion", () => {
  it("lists aged-out children on both admin review endpoints (not swallowed by /children/:id)", async () => {
    const ageOut = await request(app).get("/api/children/age-out").set("Authorization", token(adminId, "admin")).expect(200);
    expect(ageOut.body.children).toEqual(expect.arrayContaining([
      expect.objectContaining({ childId: agedOutId, age: 40, currentClass: expect.objectContaining({ id: class39 }), suggestedClass: expect.objectContaining({ id: class40 }) }),
      expect.objectContaining({ childId: noClassId, age: 41, suggestedClass: null }),
    ]));
    expect(ageOut.body.children.some((c: { childId: number }) => c.childId === inRangeId)).toBe(false);

    const candidates = await request(app).get("/api/children/age-out-candidates").set("Authorization", token(adminId, "admin")).expect(200);
    expect(candidates.body.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ childId: agedOutId, childName: "AgedOut Child", currentClassName: `${prefix}-39`, suggestedClassId: class40 }),
    ]));
  });

  it("keeps promotion admin-only", async () => {
    await request(app).get("/api/children/age-out-candidates").set("Authorization", token(teacherId, "teacher")).expect(403);
    await request(app).post("/api/children/auto-promote").set("Authorization", token(teacherId, "teacher")).send({ childIds: [selectedId] }).expect(403);
    await request(app).post("/api/children/auto-promote").set("Authorization", token(adminId, "admin")).send({ childIds: ["x"] }).expect(400);
    expect(await classOf(selectedId)).toBe(class39);
  });

  it("promotes only the children an admin selected", async () => {
    const res = await request(app).post("/api/children/auto-promote")
      .set("Authorization", token(adminId, "admin")).send({ childIds: [selectedId] }).expect(200);
    expect(res.body.promoted).toBe(1);
    expect(await classOf(selectedId)).toBe(class40);
    expect(await classOf(unselectedId)).toBe(class39);
  });

  it("moves birthday children into the same-service class, leaves others, and audits each move", async () => {
    const result = await promoteChildrenByAge({ childIds: [agedOutId, inRangeId, noClassId], trigger: "birthday_schedule" });
    expect(result.promoted).toEqual([expect.objectContaining({ childId: agedOutId, fromClassId: class39, toClassId: class40 })]);
    expect(result.noClassAvailable).toEqual([noClassId]);
    expect(await classOf(agedOutId)).toBe(class40);
    expect(await classOf(inRangeId)).toBe(class39);
    expect(await classOf(noClassId)).toBe(class40);

    const audit = (await db.execute(sql`
      SELECT user_id, metadata_json FROM audit_logs
      WHERE action = 'child_class_promoted_by_age' AND entity_type = 'child' AND entity_id = ${agedOutId}`)).rows as Array<{ user_id: number | null; metadata_json: string }>;
    expect(audit).toHaveLength(1);
    expect(audit[0].user_id).toBeNull();
    expect(JSON.parse(audit[0].metadata_json)).toMatchObject({ trigger: "birthday_schedule", age: 40, fromClassId: class39, toClassId: class40 });
    expect(audit[0].metadata_json).not.toContain("AgedOut");

    const again = await promoteChildrenByAge({ childIds: [agedOutId], trigger: "birthday_schedule" });
    expect(again.promoted).toEqual([]);
  });
});
