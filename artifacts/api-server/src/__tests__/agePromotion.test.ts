import { describe, expect, it } from "vitest";
import { ageOnDate, classForAge, planAgePromotions, type PromotionClass } from "../services/agePromotion";

const cls = (id: number, age: number, serviceSlot = "7am", ageMax = age): PromotionClass =>
  ({ id, name: `Age ${age}`, ageMin: age, ageMax, serviceSlot });

describe("ageOnDate", () => {
  it("counts the birthday itself as the new age", () => {
    expect(ageOnDate("2020-11-07", "2026-11-06")).toBe(5);
    expect(ageOnDate("2020-11-07", "2026-11-07")).toBe(6);
    expect(ageOnDate("2020-11-07", "2026-11-08")).toBe(6);
  });

  it("uses the calendar day given, not the server clock", () => {
    // 00:10 in Lagos on 7 Nov is still 6 Nov in UTC; the church day decides.
    expect(ageOnDate("2020-11-07", "2026-11-07")).toBe(6);
  });

  it("treats 29 February birthdays as reached on 1 March in non-leap years", () => {
    expect(ageOnDate("2020-02-29", "2027-02-28")).toBe(6);
    expect(ageOnDate("2020-02-29", "2027-03-01")).toBe(7);
  });
});

describe("classForAge", () => {
  it("prefers the same service, then the narrowest age band", () => {
    const classes = [cls(1, 6, "10:30am"), cls(2, 1, "7am", 12), cls(3, 6, "7am")];
    expect(classForAge(6, classes, "7am")?.id).toBe(3);
    expect(classForAge(6, classes, "10:30am")?.id).toBe(1);
  });

  it("returns null when no class covers the age", () => {
    expect(classForAge(13, [cls(1, 12)], "7am")).toBeNull();
  });
});

describe("planAgePromotions", () => {
  const classes = [cls(5, 5), cls(6, 6), cls(7, 7), cls(12, 12)];

  it("moves a child who turned 6 out of Age 5 into Age 6", () => {
    const plans = planAgePromotions([{ id: 1, dob: "2020-11-07", currentClassId: 5 }], classes, "2026-11-09");
    expect(plans).toEqual([expect.objectContaining({ childId: 1, age: 6, from: classes[0], to: classes[1] })]);
  });

  it("does not move a child before their birthday", () => {
    expect(planAgePromotions([{ id: 1, dob: "2020-11-10", currentClassId: 5 }], classes, "2026-11-09")).toEqual([]);
  });

  it("leaves children placed in an older class until they outgrow it", () => {
    expect(planAgePromotions([{ id: 1, dob: "2021-01-01", currentClassId: 7 }], classes, "2026-11-09")).toEqual([]);
  });

  it("ignores unassigned children and reports when no class fits", () => {
    const plans = planAgePromotions([
      { id: 1, dob: "2018-01-01", currentClassId: null },
      { id: 2, dob: "2013-01-01", currentClassId: 12 },
    ], classes, "2026-11-09");
    expect(plans).toEqual([expect.objectContaining({ childId: 2, age: 13, to: null })]);
  });
});
