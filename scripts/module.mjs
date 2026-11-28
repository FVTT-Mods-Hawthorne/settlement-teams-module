import * as C from "./core.mjs";

const ID = "settlement-teams", CHANNEL = `module.${ID}`;
const esc = s => String(s ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const sign = n => (n >= 0 ? `+${n}` : `${n}`);
const notify = (msg, type = "info") => ui.notifications?.[type]?.(String(msg));
const gm = () => !!game.user?.isGM;
const authority = () => game.users?.filter(u => u.active && u.isGM).sort((a, b) => a.id.localeCompare(b.id))[0]?.id;
const host = () => gm() && authority() === game.user.id;
const setting = key => game.settings.get(ID, key);
const CORE_ID = "settlement-core", CORE_MIN = "0.3.0", CORE_ACTION = `${ID}.apply`;
/** settlement-core's API when it is active, new enough and has what we use; otherwise null and Teams runs on its own store. */
let core = null;
function findCore() {
  const mod = game.modules.get(CORE_ID), api = mod?.active ? mod.api : null;
  const ok = api && ["request", "registerAction", "getModuleData", "tileDCs", "tileSecurity", "getTile"].every(k => typeof api[k] === "function")
    && !foundry.utils.isNewerVersion(CORE_MIN, String(api.version || "0"));
  return ok ? api : null;
}
const getState = () => C.validateState(foundry.utils.deepClone(core ? (core.getModuleData(ID)?.public?.state ?? {}) : setting("state")));
const DEGREE_LABEL = { criticalSuccess: "Critical Success", success: "Success", failure: "Failure", criticalFailure: "Critical Failure" };

/* ------------------------------------------------------------------ */
/* Permissions: which actions a player may request, and under which setting (the table lives in core.mjs) */
const PLAYER_ACTIONS = C.PLAYER_ACTIONS;
const can = action => gm() || (PLAYER_ACTIONS[action] ? !!setting(PLAYER_ACTIONS[action]) : false);

/* ------------------------------------------------------------------ */
/* Actor snapshots. Only the GM's client reads the NPC actors; players only ever see this summary. */
function snapshotActor(actor, old = {}) {
  const skills = {};
  const add = (slug, label, mod) => { if (mod !== undefined && mod !== null && Number.isFinite(Number(mod))) skills[slug] = { label: String(label || slug), mod: Number(mod) }; };
  add("perception", "Perception", actor.perception?.mod ?? actor.system?.perception?.mod);
  const stats = actor.skills;
  if (stats && typeof stats === "object" && Object.keys(stats).length) {
    for (const [slug, st] of Object.entries(stats)) add(slug, st?.label ?? slug, st?.mod ?? st?.check?.mod ?? st?.base);
  } else {
    for (const [slug, sk] of Object.entries(actor.system?.skills || {})) add(slug, sk?.label ?? slug, sk?.mod ?? sk?.total ?? sk?.value ?? sk?.base);
  }
  const alias = old.alias || "";
  return {
    id: actor.id, actorUuid: actor.uuid, alias,
    name: alias ? "" : actor.name,                       // an alias keeps the real name off players' clients
    img: actor.img || "",                                // portraits are always shown; an alias hides only the name
    level: Number(actor.system?.details?.level?.value ?? actor.level ?? 0) || 0, skills
  };
}
// Sync lookup: a full actor for world actors, only a name/img index entry for compendium actors.
const actorOf = member => { try { return member?.actorUuid ? fromUuidSync(member.actorUuid) : null; } catch { return null; } };
// Async lookup: always the full actor, loaded from its compendium when needed.
const loadActor = async member => { try { return member?.actorUuid ? await fromUuid(member.actorUuid) : null; } catch { return null; } };
const displayName = member => {
  if (!member) return "—";
  if (gm()) { const a = actorOf(member); const real = a?.name || member.name; return member.alias ? `${real} (${member.alias})` : real; }
  return member.alias || member.name;
};

/* ------------------------------------------------------------------ */
/* State changes. Only the hosting GM writes; everyone else asks over the socket. */
let queue = Promise.resolve();
const pending = new Map();
const who = sender => ({ isGM: !!sender?.isGM, allows: key => !!setting(key) });

/** Standalone store: the hosting GM applies the change to the world setting. */
function mutate(action, args, sender) {
  const job = queue.then(async () => {
    if (!host()) throw Error("An active GM must be online to change teams");
    const state = getState();
    const result = C.apply(state, action, args, who(sender));
    state.revision++;
    await game.settings.set(ID, "state", C.validateState(state));
    return result;
  });
  queue = job.catch(() => {});
  return job;
}
/** Send one pure change to whichever store is in use. */
function dispatch(action, args = {}) {
  if (core) return core.request(CORE_ACTION, { action, args });
  if (host()) return mutate(action, args, game.user);
  return new Promise((resolve, reject) => {
    const target = authority();
    if (!target) return reject(Error("A GM must be online to change teams"));
    const requestId = C.uid();
    const timer = setTimeout(() => { pending.delete(requestId); reject(Error("The GM's client did not answer")); }, 15000);
    pending.set(requestId, { resolve, reject, timer });
    game.socket.emit(CHANNEL, { type: "request", action, args, requestId, target, sender: game.user.id });
  });
}
function onSocket(m) {
  if (m?.type === "request" && host() && m.target === game.user.id && !core) {
    const sender = game.users.get(m.sender); if (!sender) return;
    Promise.resolve().then(() => mutate(m.action, m.args || {}, sender)).then(
      value => game.socket.emit(CHANNEL, { type: "reply", to: sender.id, requestId: m.requestId, ok: true, value }),
      e => game.socket.emit(CHANNEL, { type: "reply", to: sender.id, requestId: m.requestId, ok: false, error: e.message }));
  } else if (m?.type === "reply" && m.to === game.user.id) {
    const p = pending.get(m.requestId); if (!p) return;
    clearTimeout(p.timer); pending.delete(m.requestId);
    m.ok ? p.resolve(m.value) : p.reject(Error(m.error));
  }
}
/**
 * Every change goes through here. A few GM-only actions need Foundry work first (loading actors, creating a Team's
 * actor); that happens on this client, then one pure change is dispatched.
 */
async function request(action, a = {}) {
  switch (action) {
    case "addActors": {
      if (!gm()) throw Error("Only the GM can do that");
      const state = getState(), members = [];
      for (const uuid of a.uuids || []) {
        const actor = await fromUuid(uuid).catch(() => null); if (!actor || actor.documentName !== "Actor") continue;
        members.push(snapshotActor(actor, state.members[actor.id]));
      }
      return dispatch("upsertMembers", { members, teamId: a.teamId });
    }
    case "refresh": {
      if (!gm()) throw Error("Only the GM can do that");
      const members = [];
      for (const m of Object.values(getState().members)) { const actor = await loadActor(m); if (actor) members.push(snapshotActor(actor, m)); }
      return dispatch("upsertMembers", { members });
    }
    case "setAlias": {
      if (!gm()) throw Error("Only the GM can do that");
      const m = getState().members[a.memberId]; if (!m) throw Error("Unknown member");
      const alias = String(a.alias || "").slice(0, 80), actor = await loadActor(m);
      return dispatch("setAliasData", { memberId: m.id, alias, snapshot: actor ? snapshotActor(actor, { ...m, alias }) : null });
    }
    case "renameTeam": {
      await dispatch("renameTeam", a);
      const team = getState().teams[a.teamId], actor = game.actors.get(team?.actorId);
      if (actor && gm()) await syncTeamActor(team, getState());
      return;
    }
    case "ensureTeamActor": {
      if (!gm()) throw Error("Only the GM can do that");
      const team = getState().teams[a.teamId]; if (!team) throw Error("Unknown team");
      if (team.actorId && game.actors.get(team.actorId)) return team.actorId;
      const types = Object.keys(CONFIG.Actor?.dataModels ?? {}).concat(game.documentTypes?.Actor ?? []).filter(x => x !== "base");
      const type = types.includes("npc") ? "npc" : types[0];
      const folder = game.folders.find(f => f.type === "Actor" && f.getFlag(ID, "teams")) ?? await Folder.create({ name: "Teams", type: "Actor", flags: { [ID]: { teams: true } } });
      const img = "icons/svg/mystery-man.svg";
      const actor = await Actor.create({
        name: team.name, type, img, folder: folder.id, ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER }, flags: { [ID]: { teamId: team.id } },
        prototypeToken: { name: team.name, actorLink: true, disposition: 1, displayName: CONST.TOKEN_DISPLAY_MODES.HOVER, texture: { src: img } }
      });
      await dispatch("setTeamActor", { teamId: team.id, actorId: actor.id });
      await syncTeamActor(getState().teams[team.id], getState());
      return actor.id;
    }
    default: return dispatch(action, a);
  }
}
const act = (action, args) => request(action, args).catch(e => { notify(e.message, "warn"); });

/* ------------------------------------------------------------------ */
/* Rolls */
async function rollSkill(memberId, slug, event) {
  const state = getState(), m = state.members[memberId], sk = m?.skills?.[slug];
  if (!sk) return;
  if (gm()) {
    const actor = await loadActor(m), stat = slug === "perception" ? actor?.perception : actor?.skills?.[slug];
    if (typeof stat?.roll === "function") { try { await stat.roll({ event }); return; } catch (e) { console.warn(`${ID} system roll failed, using a plain roll`, e); } }
  }
  const roll = await new Roll("1d20 + @mod", { mod: sk.mod }).evaluate();
  await roll.toMessage({ speaker: { alias: displayName(m) }, flavor: `${esc(sk.label)} check (${sign(sk.mod)})` });
}
const passiveFor = (state, teamId, slug) => C.passiveScore(state, teamId, slug);
const skillLabel = (state, slug) => C.skillSlugs(state).find(s => s.slug === slug)?.label || slug;
/** Spend 1 Use of the Team's toolkit in use, if it has one. Returns { bonus, name, left } or null. Never blocks a check. */
async function spendKit(team) {
  if (!C.activeToolkit(team)) return null;
  try { return await request("spendToolkit", { teamId: team.id }); } catch (e) { notify(`Toolkit not applied: ${e.message}`, "warn"); return null; }
}
const kitLine = kit => (kit ? `<p><small>${esc(kit.name)}: ${sign(kit.bonus)} item bonus, ${kit.left} Use(s) left.</small></p>` : "");
async function postPassive(teamId, slug, dc) {
  const state = getState(), team = state.teams[teamId]; if (!team) return;
  const kit = await spendKit(team);
  const p = C.passiveScore(state, teamId, slug, { toolkit: kit?.bonus || 0 });
  const parts = [`10`, `skill ${sign(p.parts.skill)}`];
  if (p.parts.toolkit) parts.push(`toolkit ${sign(p.parts.toolkit)}`);
  if (p.parts.injuries) parts.push(`injuries ${p.parts.injuries}`);
  let result = "";
  if (Number.isFinite(dc) && dc > 0) {
    const d = C.degree(p.total, dc, { canCrit: team.pcLed });
    result = `<p>vs DC ${dc}: <strong>${DEGREE_LABEL[d]}</strong>${!team.pcLed && p.total >= dc + 10 ? " (no critical success without someone leading)" : ""}</p>`;
  }
  await ChatMessage.create({ speaker: { alias: team.name }, content: `<p><strong>${esc(team.name)}</strong> Passive ${esc(skillLabel(state, slug))}: <strong>${p.total}</strong> <small>(${parts.join(", ")})</small></p>${result}${kitLine(kit)}` });
}
/** The Team rolls its best member's modifier. With a Leader attached, the Leader rolls too: higher counts, two successes make a critical. */
async function teamRoll(teamId, slug, dc) {
  const state = getState(), team = state.teams[teamId]; if (!team) return;
  const label = skillLabel(state, slug), hasDC = Number.isFinite(dc) && dc > 0;
  const kit = await spendKit(team);
  const mod = C.teamSkillMod(state, teamId, slug) - team.injuries + (kit?.bonus || 0);
  const one = async m => { const r = await new Roll("1d20").evaluate(); const die = r.total; return { die, total: die + m, mod: m, degree: hasDC ? C.rollDegree(die + m, die, dc) : null }; };
  const t = await one(mod);
  const leader = state.members[team.leaderId], lmod = C.leaderSkillMod(state, teamId, slug);
  const l = leader && lmod !== null ? await one(lmod) : null;
  const line = (who, r) => `<p>${esc(who)}: d20 (${r.die}) ${sign(r.mod)} = <strong>${r.total}</strong>${r.degree ? ` — ${DEGREE_LABEL[r.degree]}` : ""}</p>`;
  let result = "";
  if (hasDC) {
    const final = l ? C.combineDegrees(t.degree, l.degree) : (team.pcLed ? t.degree : C.capUnled(t.degree));
    const why = l ? (final === "criticalSuccess" && t.degree !== "criticalSuccess" && l.degree !== "criticalSuccess" ? " (two successes)" : " (higher of the two)")
      : (!team.pcLed && t.degree === "criticalSuccess" ? " (no critical success without someone leading)" : "");
    result = `<p>vs DC ${dc}: <strong>${DEGREE_LABEL[final]}</strong>${why}</p>`;
  } else if (l) result = `<p>Higher result: <strong>${Math.max(t.total, l.total)}</strong></p>`;
  const parts = [`best member ${sign(C.teamSkillMod(state, teamId, slug))}`]; if (team.injuries) parts.push(`injuries -${team.injuries}`); if (kit) parts.push(`toolkit ${sign(kit.bonus)}`);
  await ChatMessage.create({ speaker: { alias: team.name }, content: `<p><strong>${esc(team.name)}</strong> rolls ${esc(label)} <small>(${parts.join(", ")})</small></p>${line("Team", t)}${l ? line(displayName(leader), l) : ""}${result}${kitLine(kit)}` });
}
function showPortrait(memberId) {
  const m = getState().members[memberId]; if (!m?.img) return notify("No portrait for this person.");
  const title = displayName(m);
  try { new foundry.applications.apps.ImagePopout({ src: m.img, window: { title } }).render(true); }
  catch { try { new ImagePopout(m.img, { title }).render(true); } catch (e) { notify(`Could not open the portrait: ${e.message}`, "warn"); } }
}
/* A Team's actor and tokens mirror the Team: its name everywhere, and (PF2e NPC sheets) its members' best skills. */
const PF2E_SKILLS = ["acrobatics", "arcana", "athletics", "crafting", "deception", "diplomacy", "intimidation", "medicine", "nature", "occultism", "performance", "religion", "society", "stealth", "survival", "thievery"];
async function syncTeamActor(team, state) {
  const actor = game.actors.get(team?.actorId); if (!actor) return;
  try {
    const patch = {};
    if (actor.name !== team.name) patch.name = team.name;
    if (actor.prototypeToken?.name !== team.name) patch["prototypeToken.name"] = team.name;
    if (Object.keys(patch).length) await actor.update(patch);
    for (const scene of game.scenes) {
      const fix = scene.tokens.filter(tk => tk.actorId === actor.id && tk.name !== team.name).map(tk => ({ _id: tk.id, name: team.name }));
      if (fix.length) await scene.updateEmbeddedDocuments("Token", fix);
    }
  } catch (e) { console.warn(`${ID} | could not update the Team's actor or token names`, e); }
  if (game.system?.id !== "pf2e" || actor.type !== "npc") return;
  try {
    const sheet = C.teamSheet(state, team.id), patch = {}, src = actor._source?.system ?? {};
    if (Number(src.details?.level?.value) !== sheet.level) patch["system.details.level.value"] = sheet.level;
    const per = sheet.skills.perception?.mod ?? 0;
    if (Number(src.perception?.mod) !== per) patch["system.perception.mod"] = per;
    for (const slug of PF2E_SKILLS) {
      const want = sheet.skills[slug]?.mod, have = src.skills?.[slug]?.base;
      if (want !== undefined && Number(have) !== want) patch[`system.skills.${slug}.base`] = want;
      else if (want === undefined && have !== undefined && Number(have) !== 0) patch[`system.skills.${slug}.base`] = 0;
    }
    if (Object.keys(patch).length) await actor.update(patch);
    // Anything that is not a standard skill (Lores) is an item on a PF2e NPC.
    const lores = Object.entries(sheet.skills).filter(([slug]) => slug !== "perception" && !PF2E_SKILLS.includes(slug));
    const mine = actor.items.filter(i => i.type === "lore" && i.getFlag(ID, "slug"));
    const create = [], update = [], keep = new Set();
    for (const [slug, sk] of lores) {
      const item = mine.find(i => i.getFlag(ID, "slug") === slug);
      if (!item) create.push({ name: sk.label, type: "lore", system: { mod: { value: sk.mod } }, flags: { [ID]: { slug } } });
      else { keep.add(item.id); if (Number(item._source?.system?.mod?.value) !== sk.mod || item.name !== sk.label) update.push({ _id: item.id, name: sk.label, "system.mod.value": sk.mod }); }
    }
    const remove = mine.filter(i => !keep.has(i.id)).map(i => i.id);
    if (create.length) await actor.createEmbeddedDocuments("Item", create);
    if (update.length) await actor.updateEmbeddedDocuments("Item", update);
    if (remove.length) await actor.deleteEmbeddedDocuments("Item", remove);
  } catch (e) { console.warn(`${ID} | could not copy the Team's skills onto its sheet`, e); }
}
let syncTimer = null;
/** Hosting GM only: bring every Team's actor and tokens into line shortly after any change. */
function queueSync() {
  if (!host()) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(async () => { const state = getState(); for (const team of Object.values(state.teams)) if (team.actorId) await syncTeamActor(team, state); }, 800);
}
/** A change made on a placed Team token (art, size, name display...) is saved to the Team's actor, so new tokens match. */
const TOKEN_LOOK = ["texture", "width", "height", "displayName", "displayBars", "disposition", "ring", "alpha", "light", "sight"];
async function saveTokenLook(token, change) {
  if (!host() || !token?.actorId || !TOKEN_LOOK.some(k => k in change)) return;
  const actor = game.actors.get(token.actorId); if (!actor?.getFlag(ID, "teamId")) return;
  try {
    const src = token.toObject(), patch = {};
    for (const k of TOKEN_LOOK) if (k in change && k in src) patch[k] = src[k];
    await actor.update({ prototypeToken: patch });
    const art = change.texture?.src;
    if (art && (!actor.img || actor.img === "icons/svg/mystery-man.svg" || actor.img === actor.getFlag(ID, "tokenArt"))) await actor.update({ img: art, [`flags.${ID}.tokenArt`]: art });
  } catch (e) { console.warn(`${ID} | could not save the token's look to the Team's actor`, e); }
}
async function placeTeamToken(teamId) {
  if (!gm()) return;
  if (!canvas?.scene) return notify("Open the scene you want the token on first.", "warn");
  const actorId = await request("ensureTeamActor", { teamId }); const actor = game.actors.get(actorId);
  if (!actor) return notify("Could not create the Team's actor.", "warn");
  const existing = canvas.scene.tokens.find(tk => tk.actorId === actorId);
  if (existing) { canvas.animatePan?.({ x: existing.x, y: existing.y }); return notify("This Team already has a token on this scene."); }
  let pos = { x: canvas.stage?.pivot?.x ?? canvas.dimensions.width / 2, y: canvas.stage?.pivot?.y ?? canvas.dimensions.height / 2 };
  try { pos = canvas.grid.getTopLeftPoint(pos); } catch { /* older grid API: use the raw point */ }
  const td = await actor.getTokenDocument({ x: pos.x, y: pos.y });
  await canvas.scene.createEmbeddedDocuments("Token", [td.toObject()]);
  notify(`Placed a token for ${actor.name} at the centre of your view. Players can move it.`);
}
async function weeklyRecovery() {
  const state = getState();
  const hurt = Object.values(state.teams).filter(t => t.injuries > 0);
  if (!hurt.length) return notify("No Team has Injuries.");
  const lines = [];
  for (const team of hurt) {
    const roll = await new Roll(`${team.injuries}d20`).evaluate();
    const rolls = roll.dice[0].results.map(r => r.result);
    const healed = await request("applyRecovery", { teamId: team.id, rolls });
    lines.push(`<li><strong>${esc(team.name)}</strong>: rolled ${rolls.join(", ")} vs DC 15. Healed ${healed}, ${team.injuries - healed} left.</li>`);
  }
  await ChatMessage.create({ whisper: [game.user.id], content: `<p><strong>Weekly Injury recovery</strong> (flat DC 15 per Injury; a natural 20 heals 2)</p><ul>${lines.join("")}</ul>` });
}
async function confirm(title, text) {
  try { return !!(await foundry.applications.api.DialogV2.confirm({ window: { title }, content: `<p>${esc(text)}</p>` })); }
  catch { return globalThis.confirm ? globalThis.confirm(text) : true; }
}

/* ------------------------------------------------------------------ */
/* Where a Team is, and what settlement-core knows about that tile */
function tileInfo(team) {
  const loc = team.location; if (!loc?.hexKey) return null;
  const scene = game.scenes.get(loc.sceneId);
  const info = { key: loc.hexKey, scene: scene?.name || "", tile: null, dcs: null, security: null, terrain: "" };
  if (!core) return info;
  try {
    info.tile = core.getTile(loc.sceneId, loc.hexKey);
    if (info.tile) {
      info.dcs = core.tileDCs(loc.sceneId, loc.hexKey);
      info.security = core.tileSecurity(loc.sceneId, loc.hexKey);
      info.terrain = core.get("terrains", info.tile.terrain)?.label || info.tile.terrain || "";
    }
  } catch (e) { console.warn(`${ID} | could not read the tile from settlement-core`, e); }
  return info;
}
/** Hex key ("row,col") under a token's centre, the same key the tile modules use. */
function tokenHexKey(token) {
  const scene = token.parent, grid = scene?.grid; if (!grid?.getOffset) return "";
  const size = grid.size || scene.dimensions?.size || 100;
  const o = grid.getOffset({ x: token.x + (token.width || 1) * size / 2, y: token.y + (token.height || 1) * size / 2 });
  return Number.isFinite(o?.i) && Number.isFinite(o?.j) ? `${o.i},${o.j}` : "";
}
function trackToken(token) {
  if (!host() || !token?.actorId) return;
  const team = Object.values(getState().teams).find(x => x.actorId && x.actorId === token.actorId); if (!team) return;
  let key = ""; try { key = tokenHexKey(token); } catch (e) { console.warn(`${ID} | could not work out the token's hex`, e); }
  if (!key || (team.location.hexKey === key && team.location.sceneId === token.parent.id)) return;
  request("setLocation", { teamId: team.id, sceneId: token.parent.id, hexKey: key }).catch(e => console.warn(`${ID} | location not saved`, e));
}

/* ------------------------------------------------------------------ */
/* The Teams window */
const { ApplicationV2 } = foundry.applications.api;
class TeamsApp extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: `${ID}-app`, classes: ["settlement-teams"], tag: "section",
    window: { title: "Teams", icon: "fa-solid fa-people-group", resizable: true },
    position: { width: 980, height: 720 },
    actions: {
      addTeam() { const i = this.element.querySelector('[name="new-team"]'); act("addTeam", { name: i?.value || "New Team" }); },
      addFolder() {
        const value = this.element.querySelector('[name="folder"]')?.value || "";
        if (!value) return notify("Pick a folder or compendium first.", "warn");
        let uuids = [];
        if (value.startsWith("pack|")) {
          const [, packId, folderId] = value.split("|"); const pack = game.packs.get(packId);
          if (!pack) return notify("That compendium is no longer available.", "warn");
          uuids = [...pack.index].filter(e => !folderId || e.folder === folderId).map(e => e.uuid ?? `Compendium.${packId}.Actor.${e._id}`);
        } else {
          const folder = game.folders.get(value.slice(7)); if (!folder) return notify("That folder is no longer available.", "warn");
          uuids = (folder.contents ?? game.actors.filter(a => a.folder?.id === folder.id)).map(a => a.uuid);
        }
        if (!uuids.length) return notify("Nothing in there to add.", "warn");
        request("addActors", { uuids }).then(n => notify(`Added or refreshed ${n} roster entries.`), e => notify(e.message, "warn"));
      },
      placeToken(_e, t) { placeTeamToken(t.dataset.team).catch(err => notify(err.message, "warn")); },
      teamRoll(_e, t) { const dc = Number(this.element.querySelector(`[name="dc-${t.dataset.team}"]`)?.value); teamRoll(t.dataset.team, t.dataset.skill, dc).catch(err => notify(err.message, "warn")); },
      portrait(_e, t) { showPortrait(t.dataset.member); },
      fillDC(_e, t) { const i = this.element.querySelector(`[name="dc-${t.dataset.team}"]`); if (i) i.value = t.dataset.dc; },
      refresh() { request("refresh").then(() => notify("Roster refreshed from the actor sheets."), e => notify(e.message, "warn")); },
      recovery() { weeklyRecovery().catch(e => notify(e.message, "warn")); },
      async resetWeek() { if (await confirm("New week", "Clear every Team's assigned activities and PC-led flags for a new week?")) act("resetWeek"); },
      async removeTeam(_e, t) { if (await confirm("Delete Team", "Delete this Team? Its people go back to Unassigned and its Stash is lost.")) act("removeTeam", { teamId: t.dataset.team }); },
      async removeMember(_e, t) { if (await confirm("Remove from roster", "Remove this person from the roster? The actor itself is not touched.")) act("removeMember", { memberId: t.dataset.member }); },
      injuries(_e, t) { const team = getState().teams[t.dataset.team]; const n = Number(t.dataset.n); act("setInjuries", { teamId: t.dataset.team, injuries: team?.injuries === n ? n - 1 : n }); },
      unassign(_e, t) { act("unassign", { teamId: t.dataset.team, assignmentId: t.dataset.id }); },
      roll(e, t) { rollSkill(t.dataset.member, t.dataset.skill, e).catch(err => notify(err.message, "warn")); },
      passive(_e, t) { const dc = Number(this.element.querySelector(`[name="dc-${t.dataset.team}"]`)?.value); postPassive(t.dataset.team, t.dataset.skill, dc).catch(err => notify(err.message, "warn")); },
      async openSheet(_e, t) { if (gm()) (await loadActor(getState().members[t.dataset.member]))?.sheet?.render(true); },
      stashAdd(_e, t) { const i = this.element.querySelector(`[name="stash-new-${t.dataset.team}"]`); if (i?.value) act("stashAdd", { teamId: t.dataset.team, item: { name: i.value, qty: 1 } }); },
      stashRemove(_e, t) { act("stashRemove", { teamId: t.dataset.team, itemId: t.dataset.id }); },
      noop() {}
    }
  };
  openKeys = new Set();

  async _renderHTML() { return renderApp(this); }
  _replaceHTML(result, content) {
    const body = content.querySelector(".st-body"), top = body?.scrollTop || 0;
    content.innerHTML = result;
    const next = content.querySelector(".st-body"); if (next) next.scrollTop = top;
  }
  _onFirstRender(context, options) {
    super._onFirstRender?.(context, options);
    const el = this.element;
    el.addEventListener("change", e => this.#onChange(e));
    el.addEventListener("toggle", e => { const k = e.target?.dataset?.open; if (!k) return; e.target.open ? this.openKeys.add(k) : this.openKeys.delete(k); }, true);
    el.addEventListener("dragstart", e => {
      const chip = e.target.closest?.("[data-drag-member]"); if (!chip) return;
      e.dataTransfer.setData("text/plain", JSON.stringify({ type: "st-member", id: chip.dataset.dragMember }));
    });
    el.addEventListener("dragover", e => { if (e.target.closest?.("[data-drop-team]")) e.preventDefault(); });
    el.addEventListener("dblclick", e => {
      if (e.target.closest?.("select, input, button, a")) return;
      const chip = e.target.closest?.("[data-member-chip]"); if (chip) showPortrait(chip.dataset.memberChip);
    });
    el.addEventListener("drop", e => this.#onDrop(e));
  }
  #onChange(e) {
    const t = e.target, d = t.dataset, kind = d.change; if (!kind) return;
    const teamId = d.team;
    switch (kind) {
      case "move": return act("moveMember", { memberId: d.member, teamId: t.value });
      case "rename": return act("renameTeam", { teamId, name: t.value });
      case "assign": if (t.value) act("assign", { teamId, activity: t.value }); return;
      case "nearSecure": return act("setNearSecure", { teamId, value: t.checked });
      case "pcLed": return act("setPcLed", { teamId, value: t.checked });
      case "notes": return act("setNotes", { teamId, notes: t.value });
      case "alias": return act("setAlias", { memberId: d.member, alias: t.value });
      case "leader": return act("setLeader", { memberId: d.member, leader: t.checked });
      case "stashQty": return act("stashUpdate", { teamId, itemId: d.id, patch: { qty: Number(t.value) } });
      case "stashUses": return act("stashUpdate", { teamId, itemId: d.id, patch: { uses: Number(t.value) } });
      case "stashToolkit": return act("stashUpdate", { teamId, itemId: d.id, patch: { toolkit: t.checked } });
      case "stashInUse": return act("stashUpdate", { teamId, itemId: d.id, patch: { inUse: t.checked } });
      case "stashMove": if (t.value) act("stashMove", { teamId, itemId: d.id, toTeamId: t.value }); return;
    }
  }
  async #onDrop(e) {
    const zone = e.target.closest?.("[data-drop-team]"); if (!zone) return;
    e.preventDefault();
    let data; try { data = JSON.parse(e.dataTransfer.getData("text/plain")); } catch { return; }
    const teamId = zone.dataset.dropTeam || "";
    if (data?.type === "st-member") return act("moveMember", { memberId: data.id, teamId });
    if (data?.type === "Actor" && data.uuid) {
      if (!gm()) return notify("Only the GM can add people to the roster.", "warn");
      return act("addActors", { uuids: [data.uuid], teamId });
    }
    if (data?.type === "Item" && data.uuid && teamId) {
      let item = null; try { item = await fromUuid(data.uuid); } catch { /* not visible to this user */ }
      return act("stashAdd", { teamId, item: { name: item?.name || "Item", img: item?.img || "", qty: Number(item?.system?.quantity) || 1 } });
    }
  }
}

function topSkills(member, n = 3) {
  return Object.values(member.skills || {}).sort((a, b) => b.mod - a.mod).slice(0, n).map(s => `${esc(s.label)} ${sign(s.mod)}`).join(" · ");
}
function chip(state, member, teamId) {
  const manage = can("moveMember");
  const options = [`<option value="">Unassigned</option>`, ...state.order.map(id => `<option value="${esc(id)}" ${id === teamId ? "selected" : ""}>${esc(state.teams[id].name)}</option>`)].join("");
  const img = member.img ? `<img src="${esc(member.img)}" alt="">` : `<span class="st-noimg"><i class="fa-solid fa-user"></i></span>`;
  return `<div class="st-chip ${member.leader ? "st-leader" : ""}" data-member-chip="${esc(member.id)}" title="Double-click to see the portrait" ${manage ? `draggable="true" data-drag-member="${esc(member.id)}"` : ""}>
    ${img}
    <div class="st-chip-text"><strong>${member.leader ? `<i class="fa-solid fa-star" title="Leader"></i> ` : ""}${esc(displayName(member))}</strong>
      <small>Lvl ${member.level}${topSkills(member) ? ` · ${topSkills(member)}` : ""}</small></div>
    ${gm() ? `<a data-action="openSheet" data-member="${esc(member.id)}" title="Open sheet"><i class="fa-solid fa-id-card"></i></a>` : ""}
    ${manage ? `<select data-change="move" data-member="${esc(member.id)}" title="Move to a Team">${options}</select>` : ""}
  </div>`;
}
function skillTable(state, team) {
  const people = [team.leaderId, ...team.memberIds].map(id => state.members[id]).filter(Boolean);
  if (!people.length) return `<p class="st-muted">Nobody on this Team yet.</p>`;
  const slugs = C.skillSlugs({ members: Object.fromEntries(people.map(p => [p.id, p])) });
  const best = Object.fromEntries(slugs.map(s => [s.slug, Math.max(...people.map(p => p.skills?.[s.slug]?.mod ?? -Infinity))]));
  const head = slugs.map(s => `<th title="${esc(s.label)}">${esc(s.label.slice(0, 4))}</th>`).join("");
  const rows = people.map(p => `<tr><th>${p.leader ? `<i class="fa-solid fa-star"></i> ` : ""}${esc(displayName(p))}</th>${slugs.map(s => {
    const sk = p.skills?.[s.slug];
    return sk ? `<td class="st-roll ${sk.mod === best[s.slug] ? "st-best" : ""}" data-action="roll" data-member="${esc(p.id)}" data-skill="${esc(s.slug)}" title="Roll ${esc(s.label)}">${sign(sk.mod)}</td>` : `<td class="st-muted">—</td>`;
  }).join("")}</tr>`).join("");
  const passive = slugs.map(s => `<td class="st-roll st-passive" data-action="passive" data-team="${esc(team.id)}" data-skill="${esc(s.slug)}" title="Post Passive ${esc(s.label)} to chat">${passiveFor(state, team.id, s.slug).total}</td>`).join("");
  const kit = C.activeToolkit(team);
  const rollRow = slugs.map(s => `<td class="st-roll st-passive" data-action="teamRoll" data-team="${esc(team.id)}" data-skill="${esc(s.slug)}" title="Roll ${esc(s.label)} for the Team${team.leaderId ? " and its Leader" : ""}">${sign(C.teamSkillMod(state, team.id, s.slug) - team.injuries + (kit?.uses || 0))}</td>`).join("");
  const info = tileInfo(team), quick = [];
  if (info?.dcs) for (const [k, label] of [["travel", "Travel"], ["explore", "Explore"], ["forage", "Forage"]]) if (info.dcs[k] !== null && info.dcs[k] !== undefined) quick.push([label, info.dcs[k]]);
  if (core?.activityDC) for (const [k, label] of [["work", "Work"], ["improve", "Improve"], ["recover", "Recover"]]) quick.push([label, core.activityDC(k) + (k === "recover" ? team.injuries : 0)]);
  const fills = quick.map(([label, dc]) => `<button type="button" data-action="fillDC" data-team="${esc(team.id)}" data-dc="${dc}" title="Use this DC">${label} ${dc}</button>`).join("");
  return `<div class="st-row"><label>DC to compare against <input type="number" name="dc-${esc(team.id)}" min="0" max="60" placeholder="e.g. 25"></label>${fills}</div><div class="st-row"><span class="st-muted">Click a person's modifier to roll for them alone. <strong>Team roll</strong> rolls the best member${team.leaderId ? " and the Leader (higher counts; two successes make a critical)" : ""}. <strong>Passive Score</strong> posts without a roll. ${kit ? `Toolkit in use: ${esc(kit.name)} ${sign(kit.uses)}, 1 Use per Team roll or Passive check.` : ""}</span></div>
    <div class="st-scroll"><table class="st-skills"><thead><tr><th></th>${head}</tr></thead><tbody>${rows}</tbody><tfoot><tr><th>Team roll</th>${rollRow}</tr><tr><th>Passive Score</th>${passive}</tr></tfoot></table></div>`;
}
function stashBlock(state, team) {
  const edit = can("stashUpdate"), dis = edit ? "" : "disabled";
  const others = state.order.filter(id => id !== team.id).map(id => `<option value="${esc(id)}">${esc(state.teams[id].name)}</option>`).join("");
  const rows = team.stash.map(i => `<tr>
    <td>${i.img ? `<img src="${esc(i.img)}" alt="">` : ""}${esc(i.name)}</td>
    <td><input type="number" min="0" value="${i.qty}" data-change="stashQty" data-team="${esc(team.id)}" data-id="${esc(i.id)}" ${dis}></td>
    <td><input type="checkbox" ${i.toolkit ? "checked" : ""} data-change="stashToolkit" data-team="${esc(team.id)}" data-id="${esc(i.id)}" ${dis} title="Toolkit: item bonus equals its Uses"></td>
    <td>${i.toolkit ? `<input type="number" min="0" max="99" value="${i.uses}" data-change="stashUses" data-team="${esc(team.id)}" data-id="${esc(i.id)}" ${dis}>` : ""}</td>
    <td>${i.toolkit ? `<label title="While ticked, Team rolls and Passive checks add its Uses as an item bonus and spend 1 Use each"><input type="checkbox" ${i.inUse ? "checked" : ""} ${i.uses > 0 ? "" : "disabled"} data-change="stashInUse" data-team="${esc(team.id)}" data-id="${esc(i.id)}" ${dis}> Use (${sign(i.uses)})</label>` : ""}</td>
    <td>${edit && others ? `<select data-change="stashMove" data-team="${esc(team.id)}" data-id="${esc(i.id)}"><option value="">Give to…</option>${others}</select>` : ""}</td>
    <td>${edit ? `<button type="button" class="st-x" data-action="stashRemove" data-team="${esc(team.id)}" data-id="${esc(i.id)}" title="Remove"><i class="fa-solid fa-xmark"></i></button>` : ""}</td></tr>`).join("");
  return `${team.stash.length ? `<table class="st-stash"><thead><tr><th>Item</th><th>Qty</th><th>Toolkit</th><th>Uses</th><th></th><th></th><th></th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="st-muted">Empty.</p>`}
    ${edit ? `<div class="st-row"><input type="text" name="stash-new-${esc(team.id)}" placeholder="Item name"><button type="button" data-action="stashAdd" data-team="${esc(team.id)}">Add item</button><span class="st-muted">or drag an Item onto this Team</span></div>` : ""}`;
}
function teamCard(app, state, team) {
  const leader = state.members[team.leaderId];
  const budget = C.actionBudget(team), spent = C.actionsSpent(team), manage = can("assign");
  const pips = Array.from({ length: C.MAX_INJURIES }, (_, i) => `<span class="st-pip ${i < team.injuries ? "on" : ""}" ${gm() ? `data-action="injuries" data-team="${esc(team.id)}" data-n="${i + 1}"` : ""} title="Injury ${i + 1}"></span>`).join("");
  const assignments = team.assignments.map(a => { const x = C.ACTIVITIES.find(y => y.id === a.activity); return `<span class="st-tag">${esc(x.name)} (${x.cost})${manage ? ` <a data-action="unassign" data-team="${esc(team.id)}" data-id="${esc(a.id)}" title="Remove"><i class="fa-solid fa-xmark"></i></a>` : ""}</span>`; }).join("");
  const choices = C.ACTIVITIES.filter(a => a.teams).map(a => `<option value="${a.id}" ${spent + a.cost > budget ? "disabled" : ""}>${a.name} (${a.cost})</option>`).join("");
  const det = (key, label, body) => `<details data-open="${esc(team.id)}:${key}" ${app.openKeys.has(`${team.id}:${key}`) ? "open" : ""}><summary>${label}</summary>${body}</details>`;
  return `<article class="st-team" data-drop-team="${esc(team.id)}">
    <header>${gm() ? `<input class="st-name" type="text" value="${esc(team.name)}" data-change="rename" data-team="${esc(team.id)}">` : `<h3>${esc(team.name)}</h3>`}
      <span class="st-pips" title="Injuries: each is -1 to every Passive Score">${pips}</span>
      ${gm() ? `<button type="button" class="st-x" data-action="placeToken" data-team="${esc(team.id)}" title="Place this Team's token on the current scene"><i class="fa-solid fa-location-dot"></i></button>` : ""}
      ${gm() ? `<button type="button" class="st-x" data-action="removeTeam" data-team="${esc(team.id)}" title="Delete Team"><i class="fa-solid fa-trash"></i></button>` : ""}</header>
    <div class="st-row st-actions"><strong>Actions ${spent}/${budget}</strong>
      <label title="Starts the week on or next to a Secure tile: +1 free action"><input type="checkbox" ${team.nearSecure ? "checked" : ""} data-change="nearSecure" data-team="${esc(team.id)}" ${gm() ? "" : "disabled"}> Near Secure</label>
      <label title="A PC is leading this Team this week: it can critically succeed"><input type="checkbox" ${team.pcLed ? "checked" : ""} data-change="pcLed" data-team="${esc(team.id)}" ${can("setPcLed") ? "" : "disabled"}> PC-led</label></div>
    <div class="st-row">${assignments || `<span class="st-muted">No activity assigned.</span>`}
      ${manage ? `<select data-change="assign" data-team="${esc(team.id)}"><option value="">Assign activity…</option>${choices}</select>` : ""}</div>
    ${(() => { const i = tileInfo(team); if (!i) return ""; const d = i.dcs;
      return `<div class="st-row st-muted"><i class="fa-solid fa-location-dot"></i> Hex ${esc(i.key)}${i.scene ? ` on ${esc(i.scene)}` : ""}${i.terrain ? ` · ${esc(i.terrain)}` : ""}${d ? (d.impassable ? ` · impassable without ${esc(d.impassable)}` : ` · Travel ${d.travel} · Explore ${d.explore} · Forage ${d.forage}`) : (core ? " · no tile data in Settlement Core yet" : "")}${i.security !== null && i.tile ? ` · Security ${i.security}` : ""}</div>`; })()}
    <div class="st-leaderslot">${leader ? chip(state, leader, team.id) : `<span class="st-muted"><i class="fa-regular fa-star"></i> No Leader. Move a Leader here.</span>`}</div>
    <div class="st-members">${team.memberIds.map(id => chip(state, state.members[id], team.id)).join("") || `<span class="st-muted">Drag people here.</span>`}</div>
    ${det("skills", `Skills and Passive Scores`, skillTable(state, team))}
    ${det("stash", `Stash (${team.stash.length})`, stashBlock(state, team))}
    ${det("notes", `Notes`, `<textarea data-change="notes" data-team="${esc(team.id)}" ${gm() ? "" : "disabled"} rows="3">${esc(team.notes)}</textarea>`)}
  </article>`;
}
function rosterAdmin(app, state) {
  const rows = Object.values(state.members).sort((a, b) => displayName(a).localeCompare(displayName(b))).map(m => `<tr>
    <td>${esc(actorOf(m)?.name || m.name)}${m.actorUuid.startsWith("Compendium.") ? ` <i class="fa-solid fa-book" title="From a compendium"></i>` : ""}</td>
    <td><input type="text" value="${esc(m.alias)}" placeholder="shown to players instead of the name" data-change="alias" data-member="${esc(m.id)}"></td>
    <td><input type="checkbox" ${m.leader ? "checked" : ""} data-change="leader" data-member="${esc(m.id)}"></td>
    <td>${esc(C.teamOf(state, m.id)?.name || "—")}</td>
    <td><button type="button" class="st-x" data-action="removeMember" data-member="${esc(m.id)}" title="Remove from roster"><i class="fa-solid fa-xmark"></i></button></td></tr>`).join("");
  const folders = game.folders.filter(f => f.type === "Actor").map(f => `<option value="folder|${f.id}">${esc(f.name)}</option>`).join("");
  const packs = game.packs.filter(p => p.documentName === "Actor").map(p => {
    const label = p.metadata?.label || p.title || p.collection;
    const inner = [...(p.folders ?? [])].map(f => `<option value="pack|${esc(p.collection)}|${f.id}">${esc(label)} / ${esc(f.name)}</option>`).join("");
    return `<option value="pack|${esc(p.collection)}|">${esc(label)} (whole compendium)</option>${inner}`;
  }).join("");
  const count = Object.keys(state.members).length;
  return `<section class="st-admin">
    <div class="st-row"><strong>GM tools</strong><input type="text" name="new-team" placeholder="Team name"><button type="button" data-action="addTeam">Add Team</button>
      <select name="folder"><option value="">Add people from…</option>${folders ? `<optgroup label="Actor folders">${folders}</optgroup>` : ""}${packs ? `<optgroup label="Compendiums (not imported)">${packs}</optgroup>` : ""}</select><button type="button" data-action="addFolder">Add to roster</button></div>
    <div class="st-row"><button type="button" data-action="refresh" title="Re-read names, levels, portraits and skills from the actor sheets">Refresh from sheets</button>
      <button type="button" data-action="recovery">Weekly Injury recovery</button><button type="button" data-action="resetWeek">Start new week</button>
      <span class="st-muted">Week ${state.week}. You can also drag actors from the sidebar or a compendium onto a Team or the Unassigned list.</span></div>
    <details data-open="roster" ${app.openKeys.has("roster") ? "open" : ""}><summary>Actor roster (${count})</summary>
      ${rows ? `<table class="st-roster"><thead><tr><th>Actor</th><th>Alias</th><th>Leader</th><th>Team</th><th></th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="st-muted">Nobody yet.</p>`}
    </details>
  </section>`;
}
function renderApp(app) {
  const state = getState();
  const pool = C.unassigned(state).sort((a, b) => Number(b.leader) - Number(a.leader) || displayName(a).localeCompare(displayName(b)));
  const offline = authority() ? "" : `<p class="st-warn">No GM is online. Teams can be viewed but not changed.</p>`;
  return `<div class="st-body">${offline}${gm() ? rosterAdmin(app, state) : ""}
    <div class="st-layout">
      <aside class="st-pool" data-drop-team=""><h3>Unassigned (${pool.length})</h3>${pool.map(m => chip(state, m, "")).join("") || `<span class="st-muted">Everyone has a Team.</span>`}</aside>
      <div class="st-teams">${state.order.map(id => teamCard(app, state, state.teams[id])).join("") || `<p class="st-muted">No Teams yet.${gm() ? " Open the GM tools above to add one." : ""}</p>`}</div>
    </div></div>`;
}

let app = null;
function openApp() { app ??= new TeamsApp(); app.render(true); return app; }
const rerender = () => { if (app?.rendered) app.render(); Hooks.callAll("settlementTeams.changed", getState()); if (game.ready) queueSync(); };

/* ------------------------------------------------------------------ */
/* settlement-core link: Teams keeps its data in core's store and writes through core's pipeline. */
Hooks.once("settlementCore.register", api => {
  try {
    api.registerAction(CORE_ACTION, { permission: "player", run(s, a, ctx) {
      const state = C.validateState(s.modules[ID]?.public?.state ?? {});
      const result = C.apply(state, a.action, a.args || {}, { isGM: !!ctx.isGM, allows: key => !!setting(key) });
      state.revision++;
      s.modules[ID] = { public: { state: C.validateState(state) }, gm: s.modules[ID]?.gm || {} };
      return result;
    } });
  } catch (e) { console.error(`${ID} | could not register with settlement-core`, e); }
});
Hooks.on("settlementCore.changed", () => { if (core) rerender(); });
/** Runs once core has loaded its data: switch to it, and carry any standalone data across the first time. */
Hooks.once("settlementCore.ready", async () => {
  core = findCore(); if (!core) return;
  if (host()) {
    const old = C.validateState(foundry.utils.deepClone(setting("state"))), now = getState();
    const empty = s => !Object.keys(s.teams).length && !Object.keys(s.members).length;
    if (empty(now) && !empty(old)) {
      try { const n = await dispatch("importState", { state: old }); notify(`Settlement Teams: moved ${n} Team(s) and the roster into Settlement Core.`); }
      catch (e) { console.error(e); notify(`Settlement Teams could not move its data into Settlement Core: ${e.message}`, "error"); }
    }
  }
  rerender();
});

/* ------------------------------------------------------------------ */
Hooks.once("init", () => {
  game.settings.register(ID, "state", { scope: "world", config: false, type: Object, default: C.blankState(), onChange: rerender });
  game.settings.register(ID, "playersCanManage", { name: "Players can manage Teams", hint: "Players may move people between Teams and assign weekly activities.", scope: "world", config: true, type: Boolean, default: true, onChange: rerender });
  game.settings.register(ID, "playersCanEditStash", { name: "Players can edit Stashes", scope: "world", config: true, type: Boolean, default: true, onChange: rerender });
  game.modules.get(ID).api = {
    open: openApp, getState, usingCore: () => !!core,
    getTileInfo: teamId => { const tm = getState().teams[teamId]; return tm ? tileInfo(tm) : null; },
    getTeams: () => { const s = getState(); return s.order.map(id => s.teams[id]); },
    getTeam: id => getState().teams[id] || null,
    getMembers: teamId => { const s = getState(), t = s.teams[teamId]; return t ? [t.leaderId, ...t.memberIds].map(id => s.members[id]).filter(Boolean) : []; },
    getPassiveScore: (teamId, slug, toolkit) => C.passiveScore(getState(), teamId, slug, { toolkit }),
    degree: C.degree, rollDegree: C.rollDegree, combineDegrees: C.combineDegrees, ACTIVITIES: C.ACTIVITIES,
    teamRoll, placeToken: placeTeamToken, getTeamActor: teamId => game.actors.get(getState().teams[teamId]?.actorId) || null,
    actionBudget: teamId => { const t = getState().teams[teamId]; return t ? { budget: C.actionBudget(t), spent: C.actionsSpent(t) } : null; },
    moveMember: (memberId, teamId) => request("moveMember", { memberId, teamId }),
    renameTeam: (teamId, name) => request("renameTeam", { teamId, name }), syncTeamActors: queueSync,
    assign: (teamId, activity, note) => request("assign", { teamId, activity, note }),
    setInjuries: (teamId, injuries) => request("setInjuries", { teamId, injuries }),
    adjustInjuries: (teamId, delta) => request("adjustInjuries", { teamId, delta }),
    setNearSecure: (teamId, value) => request("setNearSecure", { teamId, value }),
    setLocation: (teamId, sceneId, hexKey) => request("setLocation", { teamId, sceneId, hexKey }),
    spendToolkit: teamId => request("spendToolkit", { teamId }),
    resetWeek: () => request("resetWeek"), refresh: () => request("refresh")
  };
});
Hooks.once("ready", () => {
  game.socket.on(CHANNEL, onSocket);
  core = findCore();
  if (!core && gm()) notify("Settlement Teams: Settlement Core 0.3.0 or later is not active, so Teams is using its own storage and has no tile information.", "warn");
  if (!gm()) return;
  // A Team's location follows its token.
  Hooks.on("createToken", token => trackToken(token));
  Hooks.on("updateToken", (token, change) => { if ("x" in change || "y" in change) trackToken(token); saveTokenLook(token, change); });
  queueSync();
  // Keep the published summaries in step with the actor sheets.
  // A skill change can arrive as an actor update or as a change to one of its items (PF2e Lores and many NPC skills are items).
  let timer = null;
  const touched = actor => {
    if (!actor || !host() || !getState().members[actor.id]) return;
    clearTimeout(timer); timer = setTimeout(() => request("refresh").catch(e => console.warn(`${ID} | refresh failed`, e)), 1000);
  };
  Hooks.on("updateActor", actor => touched(actor));
  for (const hook of ["createItem", "updateItem", "deleteItem"]) Hooks.on(hook, item => touched(item?.parent));
});
Hooks.on("getSceneControlButtons", controls => {
  const control = controls.tokens || controls.token || Object.values(controls).find(c => c?.tools);
  if (!control?.tools) return;
  const tool = { name: "settlementTeams", title: "Teams", icon: "fa-solid fa-people-group", button: true, visible: true, onChange: () => openApp(), onClick: () => openApp() };
  if (Array.isArray(control.tools)) control.tools.push(tool);
  else { tool.order = Object.keys(control.tools).length; control.tools.settlementTeams = tool; }
});
