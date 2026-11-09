import { Router } from "express";
import { eq, and, isNull, ilike, or, sql, asc, inArray } from "drizzle-orm";
import { db, childrenTable, classesTable, attendanceTable, classAssignmentsTable, pickupDelegatesTable, childAppraisalsTable, classChangeRequestsTable, emergenciesTable, familiesTable, usersTable } from "@workspace/db";
import { CreateChildBody, ListChildrenQueryParams } from "@workspace/api-zod";
import { authMiddleware, requireRoles } from "../middlewares/auth";
import { getParentFamilyIds, parentOwnsChild, parentOwnsFamily } from "../lib/parentScope";
import { assertObjectCanBind, bindObjectToResource } from "../lib/privateObjectAccess";
import { toSafeChildResponse } from "../lib/childResponse";
import {
  canCreateOrEditChild,
  canManageChildBiometrics,
  getTeacherClassIds,
  isFamilyChildOperationalRole,
  teacherCanReadChild,
} from "../lib/routeAuthorization";
import { sendRouteError } from "../lib/httpErrors";
import { listAgePromotionCandidates, promoteChildrenByAge } from "../services/agePromotion";

const router = Router();

async function assertCanReadChild(req: import("express").Request, res: import("express").Response, childId: number): Promise<boolean> {
  const { role, userId } = req.user!;
  if (isFamilyChildOperationalRole(role)
    || (role === "parent" && await parentOwnsChild(userId, childId))
    || (role === "teacher" && await teacherCanReadChild(userId, childId))) return true;
  res.status(403).json({ error: "Forbidden", message: "Access denied" });
  return false;
}

function calcAge(dob: string): number {
  const d = new Date(dob);
  const now = new Date();
  return now.getFullYear() - d.getFullYear() -
    (now < new Date(now.getFullYear(), d.getMonth(), d.getDate()) ? 1 : 0);
}

async function formatChild(child: typeof childrenTable.$inferSelect, query: Pick<typeof db, "select"> = db) {
  const age = calcAge(child.dob);
  let currentClass = null;
  if (child.currentClassId) {
    const [cls] = await query.select().from(classesTable).where(eq(classesTable.id, child.currentClassId));
    if (cls) {
      const [{ count }] = await query.select({ count: sql<number>`count(*)` }).from(childrenTable).where(eq(childrenTable.currentClassId, cls.id));
      currentClass = { ...cls, enrollmentCount: Number(count) };
    }
  }
  return toSafeChildResponse(child, { age, currentClass });
}

router.get("/children", authMiddleware, async (req, res): Promise<void> => {
  try {
    const rawQuery = { ...req.query };
    if (rawQuery.unassigned === "false") delete rawQuery.unassigned;
    const params = ListChildrenQueryParams.safeParse(rawQuery);
    if (!params.success) { res.status(400).json({ error: "Bad request", message: params.error.message }); return; }
    const { classId, familyId, unassigned, search, page = 1, limit = 300 } = params.data;
    const conditions: ReturnType<typeof eq>[] = [];
    if (classId) conditions.push(eq(childrenTable.currentClassId, classId));
    if (familyId) conditions.push(eq(childrenTable.familyId, familyId));
    if (unassigned) conditions.push(isNull(childrenTable.currentClassId));
    if (search) {
      const term = `%${search}%`;
      conditions.push(or(ilike(childrenTable.firstName, term), ilike(childrenTable.lastName, term))!);
    }
    // Parents only ever see their own family's children.
    if (req.user!.role === "parent") {
      const familyIds = await getParentFamilyIds(req.user!.userId);
      if (familyIds.length === 0) { res.json({ data: [], total: 0, page, limit }); return; }
      if (familyId && !familyIds.includes(familyId)) {
        res.status(403).json({ error: "Forbidden", message: "You can only access your own family" }); return;
      }
      conditions.push(sql`${childrenTable.familyId} IN (${sql.join(familyIds.map(id => sql`${id}`), sql`, `)})`);
    } else if (req.user!.role === "teacher") {
      const classIds = await getTeacherClassIds(req.user!.userId);
      if (!classIds.length) { res.json({ data: [], total: 0, page, limit }); return; }
      if (classId && !classIds.includes(classId)) {
        res.status(403).json({ error: "Forbidden", message: "Access denied" }); return;
      }
      conditions.push(inArray(childrenTable.currentClassId, classIds));
    } else if (!isFamilyChildOperationalRole(req.user!.role)) {
      res.status(403).json({ error: "Forbidden", message: "Insufficient permissions" }); return;
    }
    const offset = (page - 1) * limit;
    const whereClause = conditions.length ? and(...conditions) : undefined;
    const children = await db.select().from(childrenTable)
      .where(whereClause)
      .limit(limit).offset(offset);
    const [{ count }] = await db.select({ count: sql<number>`count(*)` }).from(childrenTable)
      .where(whereClause);
    const formatted = await Promise.all(children.map(child => formatChild(child)));
    res.json({ data: formatted, total: Number(count), page, limit });
  } catch (err) {
    req.log.error({ err }, "Failed to list children");
    sendRouteError(req, res, err, "Failed to list children");
  }
});

router.get("/children/my-class-roster", authMiddleware, requireRoles("teacher"), async (req, res): Promise<void> => {
  try {
    const [teacher] = await db.select({
      primaryClassId: usersTable.primaryClassId,
    }).from(usersTable).where(eq(usersTable.id, req.user!.userId)).limit(1);

    if (!teacher?.primaryClassId) {
      res.json({ data: [], total: 0, class: null });
      return;
    }

    const [assignedClass] = await db.select({
      id: classesTable.id,
      name: classesTable.name,
    }).from(classesTable).where(eq(classesTable.id, teacher.primaryClassId)).limit(1);

    if (!assignedClass) {
      res.json({ data: [], total: 0, class: null });
      return;
    }

    const children = await db.select({
      id: childrenTable.id,
      firstName: childrenTable.firstName,
      lastName: childrenTable.lastName,
      dob: childrenTable.dob,
      photoUrl: childrenTable.photoUrl,
    }).from(childrenTable)
      .where(eq(childrenTable.currentClassId, teacher.primaryClassId))
      .orderBy(asc(childrenTable.lastName), asc(childrenTable.firstName));

    const data = children.map(child => ({
      id: child.id,
      firstName: child.firstName,
      lastName: child.lastName,
      age: calcAge(child.dob),
      photoUrl: child.photoUrl,
      class: assignedClass,
    }));

    res.json({ data, total: data.length, class: assignedClass });
  } catch (err) {
    req.log.error({ err }, "Failed to list teacher class roster");
    sendRouteError(req, res, err, "Failed to list class roster");
  }
});

router.post("/children", authMiddleware, async (req, res): Promise<void> => {
  // REQUIRED PRE-COMMIT VALIDATION: body, family access, object bind eligibility, and age-matched class.
  // AUTHORITATIVE: child insert. PARTIAL-MULTI-WRITE COMMAND: the existing post-insert object binding/compensation.
  // RESPONSE ENRICHMENT: class/count reads are required inside the insert transaction so they cannot fail after commit.
  try {
    if (!canCreateOrEditChild(req.user!.role)) {
      res.status(403).json({ error: "Forbidden", message: "Insufficient permissions" }); return;
    }
    const parsed = CreateChildBody.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: "Bad request", message: parsed.error.message }); return; }
    // Parents may only add children to their own family.
    if (req.user!.role === "parent" && !(await parentOwnsFamily(req.user!.userId, parsed.data.familyId))) {
      res.status(403).json({ error: "Forbidden", message: "You can only add children to your own family" }); return;
    }
    if (!(await assertObjectCanBind(parsed.data.photoUrl, req.user!))) {
      res.status(403).json({ error: "Forbidden", message: "This uploaded photo cannot be attached to this child" }); return;
    }
    // Auto-assign class based on age calculated from DOB
    const age = calcAge(parsed.data.dob);
    const [matchedClass] = await db.select().from(classesTable)
      .where(and(eq(classesTable.ageMin, age), eq(classesTable.ageMax, age)));
    const dataWithClass = { ...parsed.data, currentClassId: matchedClass?.id ?? null };
    const { child, response } = await db.transaction(async tx => {
      const [inserted] = await tx.insert(childrenTable).values(dataWithClass).returning();
      return { child: inserted, response: await formatChild(inserted, tx) };
    });
    if (!(await bindObjectToResource(child.photoUrl, "child", child.id, req.user!))) {
      await db.delete(childrenTable).where(eq(childrenTable.id, child.id));
      res.status(403).json({ error: "Forbidden", message: "This uploaded photo cannot be attached to this child" });
      return;
    }
    res.status(201).json(response);
  } catch (err) {
    req.log.error({ err }, "Failed to create child");
    sendRouteError(req, res, err, "Failed to create child");
  }
});

// Age promotion routes are registered before "/children/:id" so their paths
// are not swallowed by the numeric child-id route.
async function describePromotionPlans(plans: Awaited<ReturnType<typeof listAgePromotionCandidates>>) {
  if (plans.length === 0) return [];
  const names = await db.select({ id: childrenTable.id, firstName: childrenTable.firstName, lastName: childrenTable.lastName })
    .from(childrenTable).where(inArray(childrenTable.id, plans.map(p => p.childId)));
  const nameById = new Map(names.map(n => [n.id, `${n.firstName} ${n.lastName}`]));
  return plans.map(p => ({ ...p, childName: nameById.get(p.childId) ?? "" }));
}

router.get("/children/age-out", authMiddleware, requireRoles("super_admin", "admin"), async (req, res): Promise<void> => {
  try {
    const plans = await describePromotionPlans(await listAgePromotionCandidates());
    const band = (c: { id: number; name: string; ageMin: number; ageMax: number }) =>
      ({ id: c.id, name: c.name, ageMin: c.ageMin, ageMax: c.ageMax });
    const children = plans.map(p => ({
      childId: p.childId, childName: p.childName, age: p.age,
      currentClass: band(p.from), suggestedClass: p.to ? band(p.to) : null,
    }));
    res.json({ total: children.length, children });
  } catch (err) {
    req.log.error({ err }, "Failed to get aged-out children");
    sendRouteError(req, res, err, "Failed to get aged-out children");
  }
});

router.get("/children/age-out-candidates", authMiddleware, requireRoles("super_admin", "admin"), async (req, res): Promise<void> => {
  try {
    const plans = await describePromotionPlans(await listAgePromotionCandidates());
    res.json({
      candidates: plans.map(p => ({
        childId: p.childId, childName: p.childName, age: p.age,
        currentClassId: p.from.id, currentClassName: p.from.name,
        suggestedClassId: p.to?.id ?? null, suggestedClassName: p.to?.name ?? null,
      })),
    });
  } catch (err) {
    req.log.error({ err }, "Failed to get age-out candidates");
    sendRouteError(req, res, err, "Failed to get age-out candidates");
  }
});

router.post("/children/auto-promote", authMiddleware, requireRoles("super_admin", "admin"), async (req, res): Promise<void> => {
  try {
    // Omitted childIds promotes every aged-out child; a list limits the move
    // to exactly the children the admin selected.
    const raw = (req.body as { childIds?: unknown } | undefined)?.childIds;
    let childIds: number[] | undefined;
    if (raw !== undefined) {
      if (!Array.isArray(raw) || raw.length > 1000 || !raw.every(id => Number.isInteger(id) && id > 0)) {
        res.status(400).json({ error: "Bad request", message: "childIds must be a list of child IDs" }); return;
      }
      childIds = raw as number[];
    }
    const outcome = await promoteChildrenByAge({ childIds, actorId: req.user!.userId, trigger: "admin" });
    res.json({
      promoted: outcome.promoted.length,
      results: outcome.promoted.map(r => ({ childId: r.childId, newClass: r.newClass })),
      noClassAvailable: outcome.noClassAvailable.length,
    });
  } catch (err) {
    req.log.error({ err }, "Failed to auto-promote children");
    sendRouteError(req, res, err, "Failed to auto-promote children");
  }
});

router.get("/children/:id", authMiddleware, async (req, res): Promise<void> => {
  try {
    const id = parseInt(req.params.id as string, 10);
    if (isNaN(id)) { res.status(400).json({ error: "Bad request", message: "Invalid ID" }); return; }
    if (!(await assertCanReadChild(req, res, id))) return;
    const [child] = await db.select().from(childrenTable).where(eq(childrenTable.id, id));
    if (!child) { res.status(404).json({ error: "Not found", message: "Child not found" }); return; }
    res.json(await formatChild(child));
  } catch (err) {
    req.log.error({ err }, "Failed to get child");
    sendRouteError(req, res, err, "Failed to get child");
  }
});

router.put("/children/:id", authMiddleware, async (req, res): Promise<void> => {
  // REQUIRED PRE-COMMIT VALIDATION: id, ownership, body, existence, bind eligibility, and age-matched class.
  // AUTHORITATIVE: child update. PARTIAL-MULTI-WRITE COMMAND: the existing object binding/compensating photo restore.
  // RESPONSE ENRICHMENT: class/count reads are required inside the update transaction so they cannot fail after commit.
  try {
    if (!canCreateOrEditChild(req.user!.role)) {
      res.status(403).json({ error: "Forbidden", message: "Insufficient permissions" }); return;
    }
    const id = parseInt(req.params.id as string, 10);
    if (isNaN(id)) { res.status(400).json({ error: "Bad request", message: "Invalid ID" }); return; }
    if (req.user!.role === "parent" && !(await parentOwnsChild(req.user!.userId, id))) {
      res.status(403).json({ error: "Forbidden", message: "Access denied" }); return;
    }
    const parsed = CreateChildBody.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: "Bad request", message: parsed.error.message }); return; }
    const [existingChild] = await db.select({ photoUrl: childrenTable.photoUrl })
      .from(childrenTable).where(eq(childrenTable.id, id)).limit(1);
    if (!existingChild) { res.status(404).json({ error: "Not found", message: "Child not found" }); return; }
    if (
      parsed.data.photoUrl !== existingChild.photoUrl
      && !(await assertObjectCanBind(parsed.data.photoUrl, req.user!))
    ) {
      res.status(403).json({ error: "Forbidden", message: "This uploaded photo cannot be attached to this child" }); return;
    }
    // Auto-assign class based on updated DOB (ignore any manually-supplied currentClassId)
    const age = calcAge(parsed.data.dob);
    const [matchedClass] = await db.select().from(classesTable)
      .where(and(eq(classesTable.ageMin, age), eq(classesTable.ageMax, age)));
    const { currentClassId: _ignored, ...rest } = parsed.data as any;
    const updateData = { ...rest, currentClassId: matchedClass?.id ?? null };
    const outcome = await db.transaction(async tx => {
      const [updated] = await tx.update(childrenTable).set(updateData).where(eq(childrenTable.id, id)).returning();
      if (!updated) return null;
      return { child: updated, response: await formatChild(updated, tx) };
    });
    const child = outcome?.child;
    if (!child) { res.status(404).json({ error: "Not found", message: "Child not found" }); return; }
    if (
      child.photoUrl !== existingChild.photoUrl
      && !(await bindObjectToResource(child.photoUrl, "child", child.id, req.user!))
    ) {
      await db.update(childrenTable).set({ photoUrl: existingChild.photoUrl }).where(eq(childrenTable.id, id));
      res.status(403).json({ error: "Forbidden", message: "This uploaded photo cannot be attached to this child" });
      return;
    }
    res.json(outcome.response);
  } catch (err) {
    req.log.error({ err }, "Failed to update child");
    sendRouteError(req, res, err, "Failed to update child");
  }
});

router.get("/children/:id/qr-code", authMiddleware, async (req, res): Promise<void> => {
  try {
    const id = parseInt(req.params.id as string, 10);
    if (isNaN(id)) { res.status(400).json({ error: "Bad request", message: "Invalid ID" }); return; }
    if (req.user!.role === "parent") {
      if (!(await parentOwnsChild(req.user!.userId, id))) {
        res.status(403).json({ error: "Forbidden", message: "Access denied" }); return;
      }
    } else if (!isFamilyChildOperationalRole(req.user!.role)) {
      res.status(403).json({ error: "Forbidden", message: "Insufficient permissions" }); return;
    }
    const [child] = await db.select().from(childrenTable).where(eq(childrenTable.id, id));
    if (!child) { res.status(404).json({ error: "Not found", message: "Child not found" }); return; }
    const [family] = await db.select().from(familiesTable).where(eq(familiesTable.id, child.familyId));
    if (!family) { res.status(404).json({ error: "Not found", message: "Family not found" }); return; }
    const familyCode = family.familyCode;
    res.json({ qrCode: familyCode, familyCode, childId: child.id });
  } catch (err) {
    req.log.error({ err }, "Failed to get child QR code");
    sendRouteError(req, res, err, "Failed to get QR code");
  }
});

router.put("/children/:id/face-descriptor", authMiddleware, async (req, res): Promise<void> => {
  // REQUIRED PRE-COMMIT VALIDATION: id, ownership, consent, and descriptor shape.
  // AUTHORITATIVE: descriptor update. RESPONSE ENRICHMENT: class/count reads are required in the same transaction.
  try {
    if (!canManageChildBiometrics(req.user!.role)) {
      res.status(403).json({ error: "Forbidden", message: "Insufficient permissions" }); return;
    }
    const id = parseInt(req.params.id as string, 10);
    if (isNaN(id)) { res.status(400).json({ error: "Bad request", message: "Invalid ID" }); return; }
    if (req.user!.role === "parent" && !(await parentOwnsChild(req.user!.userId, id))) {
      res.status(403).json({ error: "Forbidden", message: "Access denied" }); return;
    }
    const { descriptorJson, consentGiven } = req.body as { descriptorJson: string; consentGiven: boolean };
    if (!descriptorJson || typeof descriptorJson !== "string") {
      res.status(400).json({ error: "Bad request", message: "descriptorJson is required" }); return;
    }
    if (!consentGiven) {
      res.status(400).json({ error: "Bad request", message: "Biometric consent is required" }); return;
    }
    // Validate the descriptor JSON is a valid 128-element float array
    try {
      const arr = JSON.parse(descriptorJson);
      if (!Array.isArray(arr) || arr.length !== 128) {
        res.status(400).json({ error: "Bad request", message: "descriptor must be a 128-element float array" }); return;
      }
    } catch {
      res.status(400).json({ error: "Bad request", message: "Invalid descriptor JSON" }); return;
    }
    const response = await db.transaction(async tx => {
      const [child] = await tx.update(childrenTable)
        .set({ faceDescriptorJson: descriptorJson })
        .where(eq(childrenTable.id, id))
        .returning();
      return child ? formatChild(child, tx) : null;
    });
    if (!response) { res.status(404).json({ error: "Not found", message: "Child not found" }); return; }
    res.json(response);
  } catch (err) {
    req.log.error({ err }, "Failed to update face descriptor");
    sendRouteError(req, res, err, "Failed to update face descriptor");
  }
});

router.delete("/children/:id", authMiddleware, async (req, res): Promise<void> => {
  try {
    const id = parseInt(req.params.id as string, 10);
    if (isNaN(id)) { res.status(400).json({ error: "Bad request", message: "Invalid ID" }); return; }
    const [child] = await db.select().from(childrenTable).where(eq(childrenTable.id, id));
    if (!child) { res.status(404).json({ error: "Not found", message: "Child not found" }); return; }

    const { role, userId } = req.user!;
    if (role === "parent") {
      // Parents may only delete children who belong to their own family
      const [family] = await db.select().from(familiesTable).where(eq(familiesTable.id, child.familyId));
      if (!family || (family.parent1Id !== userId && family.parent2Id !== userId)) {
        res.status(403).json({ error: "Forbidden", message: "You can only delete your own children" });
        return;
      }
    } else if (!["super_admin", "admin"].includes(role)) {
      res.status(403).json({ error: "Forbidden", message: "Insufficient permissions" });
      return;
    }

    // Cascade delete all dependent records
    await db.delete(attendanceTable).where(eq(attendanceTable.childId, id));
    await db.delete(classAssignmentsTable).where(eq(classAssignmentsTable.childId, id));
    await db.delete(pickupDelegatesTable).where(eq(pickupDelegatesTable.childId, id));
    await db.delete(childAppraisalsTable).where(eq(childAppraisalsTable.childId, id));
    await db.delete(classChangeRequestsTable).where(eq(classChangeRequestsTable.childId, id));
    // The class waitlist feature was removed. Until migration
    // 0002_remove_class_waitlist.sql has run, old waitlist rows would block
    // deleting the child, so clear them if the legacy table still exists.
    const legacy = await db.execute(sql`SELECT to_regclass('public.class_waitlist') IS NOT NULL AS present`);
    if ((legacy.rows[0] as { present?: boolean } | undefined)?.present) {
      await db.execute(sql`DELETE FROM class_waitlist WHERE child_id = ${id}`);
    }
    await db.update(emergenciesTable).set({ childId: null }).where(eq(emergenciesTable.childId, id));
    await db.delete(childrenTable).where(eq(childrenTable.id, id));
    res.json({ success: true, message: "Child deleted" });
  } catch (err) {
    req.log.error({ err }, "Failed to delete child");
    sendRouteError(req, res, err, "Failed to delete child");
  }
});

router.post("/children/bulk-import", authMiddleware, requireRoles("super_admin", "admin"), async (req, res): Promise<void> => {
  try {
    const { children: rows } = req.body as { children?: Array<{ firstName: string; lastName: string; dob: string; gender: string; familyId: number; allergies?: string; medicalNotes?: string }> };
    if (!Array.isArray(rows) || rows.length === 0) { res.status(400).json({ error: "Bad request", message: "children array required" }); return; }
    const classes = await db.select().from(classesTable);
    const inserted = [];
    const errors: Array<{ row: number; error: string }> = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      try {
        const age = calcAge(row.dob);
        const matchedClass = classes.find(c => c.ageMin <= age && c.ageMax >= age) ?? null;
        const [child] = await db.insert(childrenTable).values({
          firstName: row.firstName, lastName: row.lastName, dob: row.dob,
          gender: (row.gender as "male" | "female") || "male", familyId: row.familyId,
          allergies: row.allergies || null, medicalNotes: row.medicalNotes || null,
          currentClassId: matchedClass?.id ?? null,
        }).returning();
        inserted.push(child);
      } catch (err: any) {
        errors.push({ row: i + 1, error: err.message || "Insert failed" });
      }
    }
    res.json({ inserted: inserted.length, errors });
  } catch (err) {
    req.log.error({ err }, "Failed to bulk import children");
    sendRouteError(req, res, err, "Failed to bulk import children");
  }
});

router.delete("/children/:id/face-descriptor", authMiddleware, async (req, res): Promise<void> => {
  try {
    if (!canManageChildBiometrics(req.user!.role)) {
      res.status(403).json({ error: "Forbidden", message: "Insufficient permissions" }); return;
    }
    const id = parseInt(req.params.id as string, 10);
    if (isNaN(id)) { res.status(400).json({ error: "Bad request", message: "Invalid ID" }); return; }
    if (req.user!.role === "parent" && !(await parentOwnsChild(req.user!.userId, id))) {
      res.status(403).json({ error: "Forbidden", message: "Access denied" }); return;
    }
    const [child] = await db.update(childrenTable)
      .set({ faceDescriptorJson: null })
      .where(eq(childrenTable.id, id))
      .returning();
    if (!child) { res.status(404).json({ error: "Not found", message: "Child not found" }); return; }
    res.json({ success: true });
  } catch (err) {
    req.log.error({ err }, "Failed to delete face descriptor");
    sendRouteError(req, res, err, "Failed to delete face descriptor");
  }
});

export default router;
