#!/usr/bin/env node
// ONE-TIME DATA REPAIR — NOT an app feature, never wired into autoLoad(). Applies
// the confirmed, signed-off fixes from the 5-part follow-up audit:
//
// 1. Backfills 5 real campaign NPCs (campaigns.json) that have the exact same
//    recoverable-data pattern already proven safe for monsters:
//    - 4 NPCs: proficiencyBonus is 0, but a stray "Proficiency Bonus" trait still
//      holds the real value (e.g. "+7") - extract it, set proficiencyBonus, strip
//      the now-redundant trait.
//    - 1 NPC (Draconic Abomination): legendaryActionUses is unset, but a legendary
//      action entry is literally named "Legendary Actions (3/Turn)" - extract the
//      count the same way the monster backfill did.
//    Explicitly NOT touched: Warrior Commander [2024] (no recoverable count),
//    Infernal Chancellor Lazivos (different "Villain Actions" mechanic), and the
//    2 spellcasting-no-spells NPCs (need a code fix, not a data backfill).
//
// 2. Removes 7 confirmed duplicate custom-monster saves from compendium.json,
//    caused by the mbSave() bug fixed elsewhere in this same change (originalName
//    never updated after creating a new monster, so a second Save in the same
//    session pushed a duplicate instead of updating in place):
//    - 6 names where both copies are byte-identical: keep the first occurrence,
//      delete the rest.
//    - Ebonbane [2024]: keep the copy with populated save/savingThrows, delete
//      the copy missing them.
//
// Usage:
//   node scripts/apply-followup-audit-fixes.js            dry run (default)
//   node scripts/apply-followup-audit-fixes.js --apply     apply for real (snapshot first)

const fs = require('fs')
const os = require('os')
const path = require('path')

const APPLY = process.argv.includes('--apply')

function resolveDataDir() {
  const productName = 'Farsight Keep'
  const candidates = []
  if (process.platform === 'darwin') {
    candidates.push(path.join(os.homedir(), 'Library', 'Application Support', productName))
  } else if (process.platform === 'win32') {
    candidates.push(path.join(process.env.APPDATA || '', productName))
  } else {
    candidates.push(path.join(os.homedir(), '.config', productName))
  }
  candidates.push(path.join(os.homedir(), '.dm-companion'))
  return candidates.find(p => fs.existsSync(path.join(p, 'compendium.json'))) || candidates[0]
}

const DATA_DIR = resolveDataDir()
const COMPENDIUM_PATH = path.join(DATA_DIR, 'compendium.json')
const CAMPAIGNS_PATH = path.join(DATA_DIR, 'campaigns.json')
console.log(`Data dir: ${DATA_DIR}`)
console.log(`Mode: ${APPLY ? 'APPLY (will write real changes)' : 'DRY RUN (no writes)'}\n`)

const compendiumRaw = fs.readFileSync(COMPENDIUM_PATH, 'utf8')
const compendium = JSON.parse(compendiumRaw)
const campaignsRaw = fs.readFileSync(CAMPAIGNS_PATH, 'utf8')
const campaigns = JSON.parse(campaignsRaw)

// ── Part 1: NPC backfill ────────────────────────────────────────────────────
const PROF_BONUS_NPCS = new Set([
  'Well-fed Shadow Mastiff', 'Githyanki Dracomancer [2024]',
  'Ancient Copper Dragon [2024]', 'Vampire Spawn [2024]',
])
const LEGENDARY_USES_NAME_RE = /legendary actions?\s*\((\d+)\s*\/\s*turn\)/i

const npcFixes = [] // { campaign, name, field, oldValue, newValue, _ref }

for (const cname of Object.keys(campaigns)) {
  const npcs = campaigns[cname].npcs || []
  for (const npc of npcs) {
    if (PROF_BONUS_NPCS.has(npc.name)) {
      const trait = (npc.traits || []).find(t => (t.name || '').trim().toLowerCase() === 'proficiency bonus')
      const match = trait && trait.text && trait.text.match(/\+?(\d+)/)
      if (match) {
        npcFixes.push({
          campaign: cname, name: npc.name, field: 'proficiencyBonus',
          oldValue: npc.proficiencyBonus ?? null, newValue: parseInt(match[1], 10),
          _ref: npc, _stripTraitName: 'proficiency bonus',
        })
      }
    }
    if (npc.name === 'Draconic Abomination') {
      const entry = (npc.legendaryActions || []).find(a => LEGENDARY_USES_NAME_RE.test(a.name || ''))
      const match = entry && entry.name.match(LEGENDARY_USES_NAME_RE)
      if (match) {
        npcFixes.push({
          campaign: cname, name: npc.name, field: 'legendaryActionUses',
          oldValue: npc.legendaryActionUses ?? null, newValue: parseInt(match[1], 10),
          _ref: npc,
        })
      }
    }
  }
}

console.log(`--- Part 1: NPC backfill (${npcFixes.length} fields across real campaign NPCs) ---`)
for (const f of npcFixes) {
  console.log(`  [${f.campaign}] ${f.name} :: ${f.field} ${f.oldValue} -> ${f.newValue}`)
}

// ── Part 2: Ravenloft duplicate monster removal ─────────────────────────────
const IDENTICAL_DUPLICATE_NAMES = [
  'Azalin Rex [2024]', 'Harkon Lukas [2024]', 'Ivana Boritsi [2024]',
  'Loup Garou [2024]', 'Strahd Von Zarovich [2024]', 'Strigoi [2024]',
]

const monsters = compendium.monsters || []
const indicesToRemove = new Set()

for (const name of IDENTICAL_DUPLICATE_NAMES) {
  const indices = monsters.map((m, i) => (m.name === name ? i : -1)).filter(i => i >= 0)
  if (indices.length < 2) {
    console.log(`  WARNING: expected 2+ copies of "${name}", found ${indices.length} - skipping`)
    continue
  }
  // Keep the first occurrence, mark the rest for removal.
  for (const i of indices.slice(1)) indicesToRemove.add(i)
}

// Ebonbane [2024]: keep the copy with populated save/savingThrows, remove the other.
const ebonbaneIndices = monsters.map((m, i) => (m.name === 'Ebonbane [2024]' ? i : -1)).filter(i => i >= 0)
if (ebonbaneIndices.length === 2) {
  const isPopulated = (m) => !!(m.save && m.save.trim()) || (Array.isArray(m._draft?.savingThrows) && m._draft.savingThrows.length)
  const populated = ebonbaneIndices.filter(i => isPopulated(monsters[i]))
  const empty = ebonbaneIndices.filter(i => !isPopulated(monsters[i]))
  if (populated.length === 1 && empty.length === 1) {
    indicesToRemove.add(empty[0])
  } else {
    console.log(`  WARNING: Ebonbane [2024] population check inconclusive (populated=${populated.length}, empty=${empty.length}) - skipping, needs manual review`)
  }
} else {
  console.log(`  WARNING: expected exactly 2 copies of "Ebonbane [2024]", found ${ebonbaneIndices.length} - skipping`)
}

console.log(`\n--- Part 2: Ravenloft duplicate removal (${indicesToRemove.size} monster records to delete) ---`)
for (const i of [...indicesToRemove].sort((a, b) => a - b)) {
  console.log(`  removing index ${i}: "${monsters[i].name}"`)
}

if (!APPLY) {
  console.log('\nDry run complete. No files were written. Re-run with --apply to write changes (snapshot will be taken first).')
  process.exit(0)
}

if (!fs.existsSync(path.join(DATA_DIR, 'snapshots'))) fs.mkdirSync(path.join(DATA_DIR, 'snapshots'), { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
fs.writeFileSync(path.join(DATA_DIR, 'snapshots', `pre-followup-audit-fixes-compendium-${stamp}.json`), compendiumRaw)
fs.writeFileSync(path.join(DATA_DIR, 'snapshots', `pre-followup-audit-fixes-campaigns-${stamp}.json`), campaignsRaw)
console.log(`\nSnapshots written (compendium + campaigns), stamp: ${stamp}`)

// Apply NPC fixes
for (const f of npcFixes) {
  f._ref[f.field] = f.newValue
  if (f._stripTraitName) {
    f._ref.traits = (f._ref.traits || []).filter(t => (t.name || '').trim().toLowerCase() !== f._stripTraitName)
  }
}

// Apply monster removals (remove from highest index to lowest to keep indices valid)
const sortedRemovals = [...indicesToRemove].sort((a, b) => b - a)
for (const i of sortedRemovals) monsters.splice(i, 1)
compendium.monsters = monsters

fs.writeFileSync(CAMPAIGNS_PATH, JSON.stringify(campaigns, null, 2))
fs.writeFileSync(COMPENDIUM_PATH, JSON.stringify(compendium, null, 2))

console.log(`\nApplied: ${npcFixes.length} NPC field(s) backfilled, ${sortedRemovals.length} duplicate monster record(s) removed.`)
console.log(`Written: ${CAMPAIGNS_PATH}`)
console.log(`Written: ${COMPENDIUM_PATH}`)
