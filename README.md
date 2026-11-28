# Settlement Teams — v0.3.2

Teams and Leaders for a weekly settlement game on Foundry VTT (v14, built for PF2e NPCs but not tied to it). One of three planned modules: **Teams** (this one), **Tiles** (settlement-hex-manager) and **Settlement**.

> **Untested in Foundry.** The rules code and the window's HTML are covered by Node tests (`node --test tests/*.mjs`), but nothing here has run in a live world yet. Back up the world before enabling it and report console errors (F12).

## Install

Needs **Settlement Core 0.3.0 or later** (`settlement-core`), enabled in the same world.

Unzip into `Data/modules/settlement-teams/` (so that `module.json` is directly inside that folder), restart Foundry, enable **Settlement Teams**.

Permanent installation and automatic-update manifest:

`https://raw.githubusercontent.com/FVTT-Mods-Hawthorne/settlement-teams-module/main/module.json`

The manifest URL remains unchanged between releases. Each manifest points its `download` field to that version's release ZIP.

Open the window from the **Teams** button in the token scene controls, or with a macro: `game.modules.get("settlement-teams").api.open()`.

## What it does

- **Roster from real NPC actors, in the world or straight from a compendium.** The GM picks an Actor folder, a compendium or a folder inside one, or drags actors onto the window. Compendium NPCs are not imported; the roster reads them where they are.
- **Players never need access to the NPCs.** The GM's client publishes a summary of each person (name or alias, portrait, level, skill modifiers). An **alias** hides the real name; the portrait is always shown. **Double-click anyone to see their portrait** full size.
- **Players manage who is on which Team** by dragging or with the dropdown on each person. (Setting: *Players can manage Teams*.)
- **Leaders** are roster entries flagged as Leader and take a Team's leader slot.
- **Skill table per Team.** Click a person's modifier to roll for them alone. **Team roll** rolls the Team's best member; if a Leader is attached the Leader rolls too, the higher result counts, and two successes make a critical success. **Passive Score** (10 + best member + toolkit - Injuries) posts without a roll. Type a DC to get the degree of success. A Team with nobody leading cannot critically succeed.
- **Toolkits:** tick **Use** on a Stash item marked as a Toolkit. While ticked, every Team roll and Passive check adds its Uses as an item bonus and spends 1 Use. It switches off at 0.
- **Team tokens:** the pin button on a Team creates an actor for it (in an Actors folder called Teams, owned by all players) and drops its token at the centre of the GM's view. Players can move it.
- **Injuries:** four slots per Team, each -1. **Weekly Injury recovery** rolls a flat DC 15 check per Injury (natural 20 heals 2).
- **Weekly actions:** 2 per Team, +1 with **Near Secure**; the budget is enforced. **Start new week** clears assignments.
- **Stash per Team:** items with quantities, by typing a name or dragging an Item on; items can be handed to another Team.
- **GM tools stay visible; only the Actor roster table collapses.**

## Changes in v0.3.2

- A Team's actor and every token of it take the Team's name, and follow it when the Team is renamed (by the GM or a player).
- Changing a placed Team token's art, size or display settings saves them to the Team's actor, so a replacement token looks the same.
- On PF2e, the Team's actor sheet is filled from its members: each skill, Perception and Lore at the highest member's modifier, and the highest member's level. It updates when membership or members' skills change. Injuries and toolkits are not on the sheet; the Teams window applies those.

## Changes in v0.3.0

- **Runs on Settlement Core.** Team data now lives in Core's store (`modules["settlement-teams"].public.state`) and every change goes through Core's write pipeline as the action `settlement-teams.apply` (`{action, args}`). Other modules read it with `core.getModuleData("settlement-teams").public.state` or this module's own API, and hear about changes through `settlementCore.changed` or `settlementTeams.changed`.
- **One-time carry-over.** The first time the hosting GM loads a world with Core active, existing Teams data is copied into Core. The old world setting is left untouched as a backup.
- **A Team's location follows its token.** Moving a Team's token records the scene and hex key (`"row,col"`, the same key the tile modules use).
- **Tile information on the Team card.** If Core has a tile at that hex: terrain, Travel / Explore / Forage DCs and Security. One-click buttons put a tile DC or an activity's base DC (Work, Improve, Recover + Injuries) into the DC box.
- If Core is missing or older than 0.3.0, Teams warns the GM and falls back to its own storage, with no tile information.
- Near Secure is still a GM tick box (not worked out from the map yet).
- API additions: `usingCore()`, `getTileInfo(teamId)`.

## Changes in v0.2.0

- Roster can be filled from compendiums without importing.
- Team tokens on the map.
- Double-click a person for their portrait; aliases no longer hide portraits.
- Leader rule: both roll, higher counts, two successes make a critical. The Leader's modifier is no longer added to the Passive Score. The *Team skill modifier*, *Leader's contribution* and *Show portraits* settings are gone.
- Toolkits are marked "in use" and apply automatically to Team rolls and Passive checks.
- Skills refresh when an NPC's items change as well as the actor itself (Lores and many NPC skills are items).
- The roster table collapses on its own, separately from the GM tools.

## For the Tiles and Settlement modules

`game.modules.get("settlement-teams").api`:

| Call | Returns / does |
|---|---|
| `getTeams()`, `getTeam(id)`, `getMembers(teamId)`, `getState()` | Read-only copies |
| `getPassiveScore(teamId, skillSlug, toolkitBonus?)` | `{ total, parts }` (uses the toolkit in use when the third argument is left out) |
| `teamRoll(teamId, skillSlug, dc?)`, `rollDegree`, `combineDegrees` | Roll for a Team (and its Leader) to chat; the degree helpers |
| `placeToken(teamId)`, `getTeamActor(teamId)` | The Team's map token and actor |
| `degree(score, dc, { canCrit })` | PF2e degree of success |
| `actionBudget(teamId)` | `{ budget, spent }` |
| `assign(teamId, activityId, note?)` | Adds an activity, rejects if over budget |
| `setInjuries(teamId, n)`, `adjustInjuries(teamId, delta)` | For mishaps and events |
| `setNearSecure(teamId, bool)`, `setLocation(teamId, sceneId, hexKey)` | For the Tiles module to drive |
| `spendToolkit(teamId)`, `resetWeek()`, `refresh()` | |

The hook `settlementTeams.changed` fires with the new state after every change. State lives in one world setting (`settlement-teams.state`); only the hosting GM's client writes it.

## Known gaps

- PCs are not tracked as units (their 3 actions, Aid).
- Activities are assigned and budgeted but not resolved here (no resources, explores or progress are written back to Core yet).
- Tile information only appears for hexes that exist in Settlement Core. The Tile Manager does not write to Core yet.
- Near Secure is not worked out automatically.
- Leader Feats, Fortune rerolls and Team training are not modelled yet.
- Team members' skill numbers update when the GM is online (on sheet changes, or *Refresh from sheets*).
