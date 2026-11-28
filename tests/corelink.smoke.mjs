// Smoke test: Teams running on a stubbed settlement-core (data in core's store, writes through core's pipeline).
import assert from "node:assert/strict";
import { test } from "node:test";
const hooks = {}; const settings = new Map(); const reg = new Map(); const warnings = [];
let isGM = true;
globalThis.Hooks = { once: (n, f) => (hooks[n] = f), on: (n, f) => (hooks["on:" + n] = f), callAll() {} };
class AppV2 { rendered = false; render() { this.rendered = true; } }
const newer = (a, b) => { const x = String(a).split(".").map(Number), y = String(b).split(".").map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
globalThis.foundry = { applications: { api: { ApplicationV2: AppV2 } }, utils: { deepClone: o => structuredClone(o), isNewerVersion: newer } };
globalThis.fromUuidSync = () => null; globalThis.fromUuid = async () => null;
globalThis.ui = { notifications: { info(m) { warnings.push("info: " + m); }, warn(m) { warnings.push("warn: " + m); }, error(m) { throw Error(m); } } };
const user = { id: "u1", get isGM() { return isGM; }, active: true };
// --- a small stand-in for settlement-core
const coreState = { modules: {} }; const actions = {}; let coreVersion = "0.3.3";
const tile = { key: "3,4", terrain: "woodland", revealed: true };
const coreApi = {
  get version() { return coreVersion; },
  registerAction: (name, def) => { actions[name] = def; },
  getModuleData: id => structuredClone(coreState.modules[id] || { public: {}, gm: {} }),
  request: async (name, args) => { const s = structuredClone(coreState); const r = actions[name].run(s, structuredClone(args), { isGM, userId: "u1" }); Object.assign(coreState, s); return r; },
  getTile: (sc, key) => (sc === "s1" && key === "3,4" ? tile : null),
  tileDCs: () => ({ travel: 27, explore: 22, forage: 22, impassable: null }), tileSecurity: () => 3,
  get: () => ({ label: "Woodland" }), activityDC: id => ({ work: 25, improve: 30, recover: 20 })[id]
};
const mods = { "settlement-teams": {}, "settlement-core": { active: true, api: coreApi } };
globalThis.game = {
  user, users: { filter: f => [{ id: "u1", active: true, isGM: true }].filter(f), get: () => user },
  settings: { register: (m, k, d) => reg.set(k, d), get: (m, k) => settings.has(k) ? settings.get(k) : reg.get(k).default, set: async (m, k, v) => { settings.set(k, structuredClone(v)); } },
  modules: { get: id => mods[id] }, folders: { filter: () => [], get: () => null, find: () => null }, socket: { on() {}, emit() {} }, actors: { get: id => (id === "actorT" ? teamActor : null) }, system: { id: "pf2e" },
  scenes: Object.assign([{ id: "s1", name: "Liftland", tokens: [{ id: "tk1", actorId: "actorT", name: "Old name" }], updateEmbeddedDocuments: async (k, u) => tokenUpdates.push(...u) }], { get: id => (id === "s1" ? { id: "s1", name: "Liftland" } : null) }), packs: { filter: () => [], get: () => null }
};
const tokenUpdates = [], actorUpdates = [], created = [];
const teamActor = { id: "actorT", name: "Old name", type: "npc", prototypeToken: { name: "Old name" }, _source: { system: { skills: { stealth: { base: 3 } } } }, items: [], img: "icons/svg/mystery-man.svg",
  getFlag: (m, k) => (k === "teamId" ? "x" : undefined), update: async p => actorUpdates.push(p), createEmbeddedDocuments: async (k, d) => created.push(...d) };
const C = await import("../scripts/core.mjs");
await import("../scripts/module.mjs");
hooks.init();
// Data saved by the standalone version, waiting to be carried across.
const old = C.validateState({}); const oldTeam = C.addTeam(old, "Foragers");
old.members.a1 = { id: "a1", actorUuid: "Actor.a1", name: "Mara", level: 1, skills: { survival: { label: "Survival", mod: 7 } } }; old.teams[oldTeam].memberIds.push("a1");
settings.set("state", structuredClone(old));
hooks["settlementCore.register"](coreApi);
hooks.ready();
await hooks["settlementCore.ready"](coreApi);
const api = mods["settlement-teams"].api;

test("uses settlement-core for storage, carries old data across once", async () => {
  assert.equal(api.usingCore(), true);
  assert.ok(actions["settlement-teams.apply"]); assert.equal(actions["settlement-teams.apply"].permission, "player");
  assert.equal(api.getTeam(oldTeam).name, "Foragers");                           // migrated
  assert.ok(coreState.modules["settlement-teams"].public.state.members.a1);
  assert.ok(warnings.some(w => /moved 1 Team/.test(w)));
  await api.setInjuries(oldTeam, 2);
  assert.equal(coreState.modules["settlement-teams"].public.state.teams[oldTeam].injuries, 2);   // written through core
  assert.equal(settings.get("state").teams[oldTeam].injuries, 0);               // the old setting is left alone
  await api.assign(oldTeam, "forage"); await assert.rejects(api.assign(oldTeam, "travel"));
  assert.deepEqual(api.actionBudget(oldTeam), { budget: 2, spent: 2 });
});
test("a Team's location follows its token and shows the tile's DCs", async () => {
  const st = structuredClone(coreState.modules["settlement-teams"].public.state); st.teams[oldTeam].actorId = "actorT";
  coreState.modules["settlement-teams"].public.state = st;
  const token = { actorId: "actorT", x: 400, y: 300, width: 1, height: 1, parent: { id: "s1", grid: { size: 100, getOffset: p => ({ i: Math.floor(p.y / 100), j: Math.floor(p.x / 100) }) } } };
  hooks["on:updateToken"](token, { x: 400 });
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(api.getTeam(oldTeam).location, { sceneId: "s1", hexKey: "3,4" });
  const info = api.getTileInfo(oldTeam); assert.equal(info.dcs.travel, 27); assert.equal(info.security, 3);
  const app = api.open(); app.openKeys.add(`${oldTeam}:skills`);
  const html = await app._renderHTML();
  assert.ok(html.includes("Hex 3,4 on Liftland")); assert.ok(html.includes("Woodland")); assert.ok(html.includes("Travel 27"));
  assert.ok(html.includes('data-action="fillDC"')); assert.ok(html.includes("Recover 22"));       // 20 + 2 Injuries
});
test("players go through core with the same permission rules", async () => {
  isGM = false;
  await assert.rejects(api.setInjuries(oldTeam, 0), /Only the GM/);
  settings.set("playersCanManage", false); await assert.rejects(api.moveMember("a1", null), /Only the GM/);
  settings.set("playersCanManage", true);
  await api.moveMember("a1", null);
  assert.deepEqual(api.getTeam(oldTeam).memberIds, []);
  isGM = true;
});
test("the Team's actor and tokens follow the Team: name, skills, and a token's look", async () => {
  await hooks["on:updateToken"]({ actorId: "actorT", toObject: () => ({ texture: { src: "art.webp" }, width: 2 }) }, { texture: { src: "art.webp" } });
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(actorUpdates[0], { prototypeToken: { texture: { src: "art.webp" } } });
  assert.equal(actorUpdates[1].img, "art.webp");
  actorUpdates.length = 0;
  const st = structuredClone(coreState.modules["settlement-teams"].public.state);
  st.members.a1.skills["farming-lore"] = { label: "Farming Lore", mod: 6 }; st.teams[oldTeam].memberIds = ["a1"];
  coreState.modules["settlement-teams"].public.state = st;
  await api.renameTeam(oldTeam, "Foragers");
  assert.deepEqual(actorUpdates[0], { name: "Foragers", "prototypeToken.name": "Foragers" });
  assert.deepEqual(tokenUpdates, [{ _id: "tk1", name: "Foragers" }]);
  assert.deepEqual(actorUpdates[1], { "system.details.level.value": 1, "system.perception.mod": 0, "system.skills.stealth.base": 0, "system.skills.survival.base": 7 });
  assert.equal(created[0].name, "Farming Lore"); assert.equal(created[0].system.mod.value, 6);
});
