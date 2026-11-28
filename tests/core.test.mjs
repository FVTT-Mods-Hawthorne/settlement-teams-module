import assert from "node:assert/strict";
import { test } from "node:test";
import * as C from "../scripts/core.mjs";

const mk = () => {
  const s = C.blankState();
  const a = C.addTeam(s, "Foragers"), b = C.addTeam(s, "Builders");
  C.upsertMember(s, { id: "m1", name: "Ana", skills: { survival: { label: "Survival", mod: 7 }, nature: { label: "Nature", mod: 3 } } });
  C.upsertMember(s, { id: "m2", name: "Bo", skills: { survival: { label: "Survival", mod: 4 } } });
  C.upsertMember(s, { id: "L1", name: "Lead", leader: true, skills: { survival: { label: "Survival", mod: 6 } } });
  return { s, a, b };
};

test("members live in exactly one team", () => {
  const { s, a, b } = mk();
  C.moveMember(s, "m1", a); C.moveMember(s, "m1", b);
  assert.deepEqual(s.teams[a].memberIds, []); assert.deepEqual(s.teams[b].memberIds, ["m1"]);
  assert.equal(C.teamOf(s, "m1").id, b); assert.equal(C.unassigned(s).length, 2);
  C.moveMember(s, "m1", null); assert.equal(C.teamOf(s, "m1"), null);
});
test("leaders take the leader slot and replace placement", () => {
  const { s, a, b } = mk();
  C.moveMember(s, "L1", a); assert.equal(s.teams[a].leaderId, "L1"); assert.deepEqual(s.teams[a].memberIds, []);
  C.moveMember(s, "L1", b); assert.equal(s.teams[a].leaderId, ""); assert.equal(s.teams[b].leaderId, "L1");
});
test("removing a team frees its people", () => {
  const { s, a } = mk(); C.moveMember(s, "m1", a); C.removeTeam(s, a);
  assert.equal(C.teamOf(s, "m1"), null); assert.ok(s.members.m1);
});
test("team skill methods", () => {
  const { s, a } = mk(); C.moveMember(s, "m1", a); C.moveMember(s, "m2", a);
  assert.equal(C.teamSkillMod(s, a, "survival", "highest"), 7);
  assert.equal(C.teamSkillMod(s, a, "survival", "average"), 5);
  assert.equal(C.teamSkillMod(s, a, "survival", "lowest"), 4);
  assert.equal(C.teamSkillMod(s, a, "nature", "lowest"), 3);
  assert.equal(C.teamSkillMod(s, a, "arcana"), 0);
});
test("passive score: highest member, injuries, toolkit in use; the Leader is not added", () => {
  const { s, a } = mk(); C.moveMember(s, "m1", a); C.moveMember(s, "m2", a); C.moveMember(s, "L1", a);
  assert.equal(C.passiveScore(s, a, "survival").total, 17);
  C.setInjuries(s, a, 9); assert.equal(s.teams[a].injuries, 4); assert.equal(C.passiveScore(s, a, "survival").total, 13);
  const id = C.stashAdd(s, a, { name: "BNA tools", toolkit: true, uses: 5 });
  assert.equal(C.passiveScore(s, a, "survival").total, 13);                       // not in use yet
  C.stashUpdate(s, a, id, { inUse: true }); assert.equal(C.passiveScore(s, a, "survival").total, 18);
  assert.equal(C.passiveScore(s, a, "survival", { toolkit: 0 }).total, 13);
});
test("leading: both roll, higher counts, two successes make a critical", () => {
  assert.equal(C.combineDegrees("success", "success"), "criticalSuccess");
  assert.equal(C.combineDegrees("criticalSuccess", "success"), "criticalSuccess");
  assert.equal(C.combineDegrees("criticalSuccess", "criticalSuccess"), "criticalSuccess");
  assert.equal(C.combineDegrees("failure", "success"), "success");
  assert.equal(C.combineDegrees("criticalFailure", "failure"), "failure");
  assert.equal(C.combineDegrees("criticalFailure", "criticalSuccess"), "criticalSuccess");
  assert.equal(C.rollDegree(25, 10, 25), "success"); assert.equal(C.rollDegree(35, 10, 25), "criticalSuccess");
  assert.equal(C.rollDegree(26, 20, 25), "criticalSuccess"); assert.equal(C.rollDegree(24, 20, 25), "success");
  assert.equal(C.rollDegree(26, 1, 25), "failure"); assert.equal(C.rollDegree(14, 5, 25), "criticalFailure");
  assert.equal(C.capUnled("criticalSuccess"), "success"); assert.equal(C.capUnled("failure"), "failure");
});
test("degrees: no team crit unless PC-led", () => {
  assert.equal(C.degree(29, 19), "success"); assert.equal(C.degree(29, 19, { canCrit: true }), "criticalSuccess");
  assert.equal(C.degree(19, 19), "success"); assert.equal(C.degree(18, 19), "failure"); assert.equal(C.degree(9, 19), "criticalFailure");
});
test("weekly action budget", () => {
  const { s, a } = mk();
  C.assign(s, a, "forage"); assert.throws(() => C.assign(s, a, "travel"));
  s.teams[a].nearSecure = true; C.assign(s, a, "travel"); assert.equal(C.actionsSpent(s.teams[a]), 3);
  assert.throws(() => C.assign(s, a, "craft")); assert.throws(() => C.assign(s, a, "aid"));
  C.resetWeek(s); assert.equal(s.teams[a].assignments.length, 0); assert.equal(s.week, 1);
  s.teams[a].nearSecure = false; assert.throws(() => C.assign(s, a, "recover")); 
});
test("natural recovery", () => {
  const { s, a } = mk(); C.setInjuries(s, a, 3);
  assert.equal(C.applyRecovery(s, a, [14, 15, 3]), 1); assert.equal(s.teams[a].injuries, 2);
  assert.equal(C.applyRecovery(s, a, [20, 20]), 2); assert.equal(s.teams[a].injuries, 0);
});
test("toolkit in use: bonus equals Uses, each check spends one, switches off at zero", () => {
  const { s, a, b } = mk(); const id = C.stashAdd(s, a, { name: "BNA tools", toolkit: true, uses: 2 });
  assert.equal(C.spendToolkit(s, a), null);
  C.stashUpdate(s, a, id, { inUse: true });
  assert.deepEqual(C.spendToolkit(s, a), { bonus: 2, name: "BNA tools", left: 1 });
  assert.deepEqual(C.spendToolkit(s, a), { bonus: 1, name: "BNA tools", left: 0 });
  assert.equal(s.teams[a].stash[0].inUse, false); assert.equal(C.spendToolkit(s, a), null);
  C.stashUpdate(s, a, id, { inUse: true }); assert.equal(s.teams[a].stash[0].inUse, false);   // no Uses left
  C.stashMove(s, a, id, b); assert.equal(s.teams[a].stash.length, 0); assert.equal(s.teams[b].stash[0].name, "BNA tools");
});
test("validateState repairs bad data", () => {
  const { s, a, b } = mk(); C.moveMember(s, "m1", a);
  s.teams[b].memberIds.push("m1", "ghost"); s.teams[a].injuries = 99; s.teams[a].assignments.push({ activity: "claim" });
  s.teams[a].leaderId = "m2";
  const v = C.validateState(JSON.parse(JSON.stringify(s)));
  assert.deepEqual(v.teams[b].memberIds, []); assert.equal(v.teams[a].injuries, 4);
  assert.equal(v.teams[a].assignments.length, 0); assert.equal(v.teams[a].leaderId, "");
  assert.deepEqual(C.validateState(null).teams, {});
});

test("apply: one reducer for every change, with player permissions", () => {
  const s = C.validateState({});
  const id = C.apply(s, "addTeam", { name: "Scouts" });
  C.apply(s, "upsertMembers", { members: [{ id: "m1", actorUuid: "Actor.m1", name: "Ilo", level: 1, skills: {} }], teamId: id });
  assert.deepEqual(s.teams[id].memberIds, ["m1"]);
  const player = allowed => ({ isGM: false, allows: k => allowed.includes(k) });
  assert.throws(() => C.apply(s, "setInjuries", { teamId: id, injuries: 1 }, player(["playersCanManage", "playersCanEditStash"])), /Only the GM/);
  assert.throws(() => C.apply(s, "moveMember", { memberId: "m1", teamId: null }, player([])), /Only the GM/);
  C.apply(s, "moveMember", { memberId: "m1", teamId: null }, player(["playersCanManage"]));
  assert.deepEqual(s.teams[id].memberIds, []);
  C.apply(s, "setLocation", { teamId: id, sceneId: "s1", hexKey: "3,4" });
  assert.deepEqual(s.teams[id].location, { sceneId: "s1", hexKey: "3,4" });
  const fresh = C.validateState({});
  assert.equal(C.apply(fresh, "importState", { state: s }), 1);
  assert.equal(fresh.teams[id].name, "Scouts"); assert.ok(fresh.members.m1);
  assert.throws(() => C.apply(fresh, "importState", { state: s }, player(["playersCanManage"])), /Only the GM/);
  assert.throws(() => C.apply(s, "nonsense", {}));
});

test("teamSheet: best member modifier per skill, highest level, Leader left out", () => {
  const s = C.validateState({}); const id = C.apply(s, "addTeam", { name: "Scouts" });
  C.apply(s, "upsertMembers", { teamId: id, members: [
    { id: "m1", actorUuid: "Actor.m1", name: "Ilo", level: 1, skills: { survival: { label: "Survival", mod: 7 }, perception: { label: "Perception", mod: 4 } } },
    { id: "m2", actorUuid: "Actor.m2", name: "Ana", level: 2, skills: { survival: { label: "Survival", mod: 5 }, "farming-lore": { label: "Farming Lore", mod: 6 } } }] });
  const sheet = C.teamSheet(s, id);
  assert.equal(sheet.level, 2); assert.equal(sheet.skills.survival.mod, 7); assert.equal(sheet.skills.perception.mod, 4);
  assert.deepEqual(sheet.skills["farming-lore"], { label: "Farming Lore", mod: 6 });
});
