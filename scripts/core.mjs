/** Settlement Teams: pure rules with no dependency on Foundry, so they can be tested in Node. */
export const MAX_INJURIES = 4;
export const BASE_TEAM_ACTIONS = 2;
export const ACTIVITIES = [
  { id: "travel", name: "Travel", cost: 1, teams: true },
  { id: "explore", name: "Explore", cost: 2, teams: true },
  { id: "forage", name: "Forage", cost: 2, teams: true },
  { id: "work", name: "Work", cost: 2, teams: true },
  { id: "improve", name: "Improve", cost: 2, teams: true },
  { id: "craft", name: "Craft", cost: 1, teams: true },
  { id: "research", name: "Research", cost: 1, teams: true },
  { id: "recover", name: "Recover", cost: 3, teams: true },
  { id: "aid", name: "Aid", cost: 1, teams: false }
];
export const DEGREES = ["criticalFailure", "failure", "success", "criticalSuccess"];

export const uid = () => globalThis.crypto?.randomUUID?.() || `id-${Date.now()}-${Math.random().toString(36).slice(2)}`;
export const clampInt = (value, min = 0, max = 999999) => Math.max(min, Math.min(max, Math.trunc(Number(value) || 0)));
const text = (value, max = 200) => String(value ?? "").slice(0, max);

export const blankState = () => ({ schema: 1, revision: 0, week: 0, teams: {}, order: [], members: {} });
export const blankTeam = (id, name = "New Team") => ({
  id, name: text(name, 80) || "New Team", memberIds: [], leaderId: "", injuries: 0,
  nearSecure: false, pcLed: false, actorId: "", location: { sceneId: "", hexKey: "" }, assignments: [], stash: [], notes: ""
});

/** Normalize anything read from storage so the rest of the code can trust its shape. */
export function validateState(raw) {
  const s = { ...blankState(), ...(raw && typeof raw === "object" ? raw : {}) };
  s.revision = clampInt(s.revision); s.week = clampInt(s.week);
  const members = {};
  for (const [id, m] of Object.entries(s.members || {})) {
    if (!m || typeof m !== "object") continue;
    const skills = {};
    for (const [slug, sk] of Object.entries(m.skills || {})) {
      skills[text(slug, 60)] = { label: text(sk?.label || slug, 60), mod: clampInt(sk?.mod, -99, 99) };
    }
    members[id] = {
      id, actorUuid: text(m.actorUuid, 200), name: text(m.name, 80) || "Unnamed", alias: text(m.alias, 80),
      img: text(m.img, 1000), level: clampInt(m.level, -5, 30), leader: !!m.leader, skills
    };
  }
  s.members = members;
  const teams = {};
  for (const [id, t] of Object.entries(s.teams || {})) {
    if (!t || typeof t !== "object") continue;
    const team = { ...blankTeam(id, t.name), ...t, id };
    team.name = text(team.name, 80) || "New Team";
    team.memberIds = [...new Set((team.memberIds || []).filter(m => members[m] && !members[m].leader))];
    team.leaderId = members[team.leaderId]?.leader ? team.leaderId : "";
    team.injuries = clampInt(team.injuries, 0, MAX_INJURIES);
    team.nearSecure = !!team.nearSecure; team.pcLed = !!team.pcLed; team.actorId = text(team.actorId, 40);
    team.location = { sceneId: text(team.location?.sceneId, 40), hexKey: text(team.location?.hexKey, 40) };
    team.assignments = (team.assignments || []).filter(a => ACTIVITIES.some(x => x.id === a?.activity))
      .map(a => ({ id: text(a.id || uid(), 60), activity: a.activity, note: text(a.note, 200) }));
    team.stash = (team.stash || []).filter(i => i && typeof i === "object").map(i => ({
      id: text(i.id || uid(), 60), name: text(i.name, 120) || "Item", qty: clampInt(i.qty, 0),
      toolkit: !!i.toolkit, uses: clampInt(i.uses, 0, 99), inUse: !!i.inUse && !!i.toolkit && clampInt(i.uses, 0, 99) > 0, img: text(i.img, 1000)
    }));
    team.notes = text(team.notes, 5000);
    teams[id] = team;
  }
  // A member can only be in one place.
  const seen = new Set();
  for (const t of Object.values(teams)) {
    t.memberIds = t.memberIds.filter(m => !seen.has(m) && seen.add(m));
    if (t.leaderId) { if (seen.has(t.leaderId)) t.leaderId = ""; else seen.add(t.leaderId); }
  }
  s.teams = teams;
  s.order = [...new Set([...(s.order || []).filter(id => teams[id]), ...Object.keys(teams)])];
  return s;
}

const need = (state, teamId) => { const t = state.teams[teamId]; if (!t) throw Error("Unknown team"); return t; };

export function addTeam(state, name) {
  const id = uid(); state.teams[id] = blankTeam(id, name); state.order.push(id); return id;
}
export function removeTeam(state, teamId) {
  need(state, teamId); delete state.teams[teamId]; state.order = state.order.filter(id => id !== teamId);
}
export function renameTeam(state, teamId, name) { need(state, teamId).name = text(name, 80) || "New Team"; }

export function teamOf(state, memberId) {
  return Object.values(state.teams).find(t => t.leaderId === memberId || t.memberIds.includes(memberId)) || null;
}
export function unassigned(state) {
  return Object.values(state.members).filter(m => !teamOf(state, m.id));
}
/** Add or refresh a roster entry. Existing alias, leader flag and placement are kept. */
export function upsertMember(state, member) {
  const id = member.id || uid(); const old = state.members[id] || {};
  state.members[id] = { alias: "", leader: false, ...old, ...member, id };
  return id;
}
export function removeMember(state, memberId) {
  moveMember(state, memberId, null); delete state.members[memberId];
}
/** Move a member to a team, or to nobody (teamId null). Leaders take the team's leader slot. */
export function moveMember(state, memberId, teamId) {
  const m = state.members[memberId]; if (!m) throw Error("Unknown member");
  for (const t of Object.values(state.teams)) {
    t.memberIds = t.memberIds.filter(id => id !== memberId);
    if (t.leaderId === memberId) t.leaderId = "";
  }
  if (!teamId) return;
  const team = need(state, teamId);
  if (m.leader) team.leaderId = memberId; else team.memberIds.push(memberId);
}
export function setLeaderFlag(state, memberId, leader) {
  const m = state.members[memberId]; if (!m) throw Error("Unknown member");
  const team = teamOf(state, memberId);
  moveMember(state, memberId, null); m.leader = !!leader;
  if (team) moveMember(state, memberId, team.id);
}

/* ---------- skills and checks ---------- */
export function skillSlugs(state) {
  const all = new Map();
  for (const m of Object.values(state.members)) for (const [slug, sk] of Object.entries(m.skills || {})) all.set(slug, sk.label || slug);
  return [...all.entries()].sort((a, b) => a[1].localeCompare(b[1])).map(([slug, label]) => ({ slug, label }));
}
/** The team's own modifier in a skill, from its members (not the leader). */
export function teamSkillMod(state, teamId, slug, method = "highest") {
  const mods = need(state, teamId).memberIds.map(id => state.members[id]?.skills?.[slug]?.mod).filter(n => Number.isFinite(n));
  if (!mods.length) return 0;
  if (method === "average") return Math.floor(mods.reduce((a, b) => a + b, 0) / mods.length);
  if (method === "lowest") return Math.min(...mods);
  return Math.max(...mods);
}
/** What a Team's own sheet should show: for each skill the highest modifier among its members (the Leader rolls separately), and the highest level. */
export function teamSheet(state, teamId) {
  const team = need(state, teamId), skills = {}; let level = 0;
  for (const id of team.memberIds) {
    const m = state.members[id]; if (!m) continue;
    level = Math.max(level, clampInt(m.level, 0, 30));
    for (const [slug, sk] of Object.entries(m.skills || {})) {
      if (Number.isFinite(sk?.mod) && (!skills[slug] || sk.mod > skills[slug].mod)) skills[slug] = { label: sk.label || slug, mod: sk.mod };
    }
  }
  return { name: team.name, level, skills, members: team.memberIds.length };
}
export function leaderSkillMod(state, teamId, slug) {
  const leader = state.members[need(state, teamId).leaderId];
  const mod = leader?.skills?.[slug]?.mod;
  return Number.isFinite(mod) ? mod : null;
}
/** The toolkit a Team has marked "in use": its item bonus equals its Uses. Item bonuses do not stack, so the best one counts. */
export function activeToolkit(team) {
  const kits = (team?.stash || []).filter(i => i.toolkit && i.inUse && i.uses > 0).sort((a, b) => b.uses - a.uses);
  return kits[0] || null;
}
/** Passive Score = 10 + the Team's skill modifier (its highest member) + toolkit in use + other bonus - injuries. */
export function passiveScore(state, teamId, slug, { toolkit, bonus = 0 } = {}) {
  const team = need(state, teamId);
  const skill = teamSkillMod(state, teamId, slug, "highest");
  const kit = toolkit === undefined ? (activeToolkit(team)?.uses || 0) : clampInt(toolkit, 0, 99);
  const total = 10 + skill + kit + clampInt(bonus, -99, 99) - team.injuries;
  return { total, parts: { base: 10, skill, toolkit: kit, bonus: clampInt(bonus, -99, 99), injuries: -team.injuries } };
}
/** PF2e degree for a fixed score. */
export function degree(score, dc, { canCrit = false } = {}) {
  if (score >= dc + 10) return canCrit ? "criticalSuccess" : "success";
  if (score >= dc) return "success";
  if (score <= dc - 10) return "criticalFailure";
  return "failure";
}
/** PF2e degree for a d20 roll: by total, then one step better on a natural 20 and one step worse on a natural 1. */
export function rollDegree(total, die, dc) {
  let i = total >= dc + 10 ? 3 : total >= dc ? 2 : total <= dc - 10 ? 0 : 1;
  if (die === 20) i = Math.min(3, i + 1); else if (die === 1) i = Math.max(0, i - 1);
  return DEGREES[i];
}
/** Leading a Unit: both roll, the higher result counts, and two successes make a critical success. */
export function combineDegrees(a, b) {
  const ia = DEGREES.indexOf(a), ib = DEGREES.indexOf(b);
  if (ia >= 2 && ib >= 2) return "criticalSuccess";
  return DEGREES[Math.max(ia, ib)];
}
/** A Team on its own cannot critically succeed. */
export const capUnled = d => (d === "criticalSuccess" ? "success" : d);

/* ---------- weekly actions ---------- */
export const actionBudget = team => BASE_TEAM_ACTIONS + (team.nearSecure ? 1 : 0);
export const actionsSpent = team => team.assignments.reduce((n, a) => n + (ACTIVITIES.find(x => x.id === a.activity)?.cost || 0), 0);
export function assign(state, teamId, activityId, note = "") {
  const team = need(state, teamId); const act = ACTIVITIES.find(a => a.id === activityId);
  if (!act) throw Error("Unknown activity");
  if (!act.teams) throw Error(`${act.name} is for PCs only`);
  if (actionsSpent(team) + act.cost > actionBudget(team)) throw Error(`${team.name} does not have ${act.cost} action(s) left this week`);
  const id = uid(); team.assignments.push({ id, activity: act.id, note: text(note, 200) }); return id;
}
export function unassign(state, teamId, assignmentId) {
  const team = need(state, teamId); team.assignments = team.assignments.filter(a => a.id !== assignmentId);
}
export function resetWeek(state) {
  for (const t of Object.values(state.teams)) { t.assignments = []; t.pcLed = false; }
  state.week++;
}

/* ---------- injuries ---------- */
export function setInjuries(state, teamId, n) { need(state, teamId).injuries = clampInt(n, 0, MAX_INJURIES); }
/** Weekly natural recovery: one d20 per Injury. 15+ heals 1, a natural 20 heals 2. */
export function applyRecovery(state, teamId, rolls) {
  const team = need(state, teamId);
  const healed = Math.min(team.injuries, rolls.slice(0, team.injuries).reduce((n, r) => n + (r >= 20 ? 2 : r >= 15 ? 1 : 0), 0));
  team.injuries -= healed; return healed;
}

/* ---------- stash and toolkits ---------- */
export function stashAdd(state, teamId, item) {
  const team = need(state, teamId); const id = uid();
  team.stash.push({ id, name: text(item?.name, 120) || "Item", qty: clampInt(item?.qty ?? 1, 0), toolkit: !!item?.toolkit, uses: clampInt(item?.uses, 0, 99), inUse: false, img: text(item?.img, 1000) });
  return id;
}
export function stashUpdate(state, teamId, itemId, patch) {
  const item = need(state, teamId).stash.find(i => i.id === itemId); if (!item) throw Error("Unknown stash item");
  if ("name" in patch) item.name = text(patch.name, 120) || item.name;
  if ("qty" in patch) item.qty = clampInt(patch.qty, 0);
  if ("uses" in patch) item.uses = clampInt(patch.uses, 0, 99);
  if ("toolkit" in patch) item.toolkit = !!patch.toolkit;
  if ("inUse" in patch) item.inUse = !!patch.inUse;
  if (!item.toolkit || item.uses <= 0) item.inUse = false;
}
export function stashRemove(state, teamId, itemId) {
  const team = need(state, teamId); team.stash = team.stash.filter(i => i.id !== itemId);
}
export function stashMove(state, fromTeamId, itemId, toTeamId) {
  const from = need(state, fromTeamId), to = need(state, toTeamId);
  const item = from.stash.find(i => i.id === itemId); if (!item) throw Error("Unknown stash item");
  from.stash = from.stash.filter(i => i.id !== itemId); to.stash.push(item);
}
/** Spend 1 Use from the Team's toolkit in use, for one check. Returns { bonus, name, left } or null when none is in use. */
export function spendToolkit(state, teamId) {
  const kit = activeToolkit(need(state, teamId)); if (!kit) return null;
  const bonus = kit.uses; kit.uses -= 1; if (kit.uses <= 0) kit.inUse = false;
  return { bonus, name: kit.name, left: kit.uses };
}

/* ---------- one entry point for every change ---------- */
/** Actions a player may request, and the setting that allows each. Everything else is GM-only. */
export const PLAYER_ACTIONS = {
  moveMember: "playersCanManage", assign: "playersCanManage", unassign: "playersCanManage", setPcLed: "playersCanManage",
  stashAdd: "playersCanEditStash", stashUpdate: "playersCanEditStash", stashRemove: "playersCanEditStash",
  stashMove: "playersCanEditStash", spendToolkit: "playersCanEditStash"
};
/**
 * Apply one change to a Teams state. Pure: no Foundry calls, so it runs the same in the standalone store and inside
 * a settlement-core action. `who` = { isGM, allows(settingKey) }. Throws on a permission or rule failure.
 */
export function apply(state, action, a = {}, who = { isGM: true, allows: () => true }) {
  if (!who.isGM) {
    const key = PLAYER_ACTIONS[action];
    if (!key || !who.allows(key)) throw Error("Only the GM can do that");
  }
  const team = () => need(state, a.teamId);
  switch (action) {
    case "addTeam": return addTeam(state, a.name);
    case "removeTeam": return removeTeam(state, a.teamId);
    case "renameTeam": return renameTeam(state, a.teamId, a.name);
    case "moveMember": return moveMember(state, a.memberId, a.teamId || null);
    case "removeMember": return removeMember(state, a.memberId);
    case "setLeader": return setLeaderFlag(state, a.memberId, a.leader);
    case "upsertMembers": {
      let n = 0;
      for (const m of a.members || []) {
        if (!m?.id) continue;
        upsertMember(state, m); n++;
        if (a.teamId && state.teams[a.teamId] && !teamOf(state, m.id)) moveMember(state, m.id, a.teamId);
      }
      return n;
    }
    case "setAliasData": {
      const m = state.members[a.memberId]; if (!m) throw Error("Unknown member");
      if (a.snapshot) Object.assign(m, a.snapshot, { id: m.id });
      m.alias = text(a.alias, 80); if (m.alias && !a.snapshot) m.name = "";
      return;
    }
    case "setInjuries": return setInjuries(state, a.teamId, a.injuries);
    case "adjustInjuries": return setInjuries(state, a.teamId, team().injuries + Number(a.delta || 0));
    case "setNearSecure": team().nearSecure = !!a.value; return;
    case "setPcLed": team().pcLed = !!a.value; return;
    case "setLocation": team().location = { sceneId: text(a.sceneId, 40), hexKey: text(a.hexKey, 40) }; return;
    case "setTeamActor": team().actorId = text(a.actorId, 40); return;
    case "setNotes": team().notes = text(a.notes, 5000); return;
    case "assign": return assign(state, a.teamId, a.activity, a.note);
    case "unassign": return unassign(state, a.teamId, a.assignmentId);
    case "resetWeek": return resetWeek(state);
    case "applyRecovery": return applyRecovery(state, a.teamId, a.rolls || []);
    case "stashAdd": return stashAdd(state, a.teamId, a.item);
    case "stashUpdate": return stashUpdate(state, a.teamId, a.itemId, a.patch || {});
    case "stashRemove": return stashRemove(state, a.teamId, a.itemId);
    case "stashMove": return stashMove(state, a.teamId, a.itemId, a.toTeamId);
    case "spendToolkit": return spendToolkit(state, a.teamId);
    case "importState": {
      const v = validateState(a.state);
      state.teams = v.teams; state.order = v.order; state.members = v.members; state.week = v.week;
      return Object.keys(v.teams).length;
    }
    default: throw Error(`Unknown action ${action}`);
  }
}
