#!/usr/bin/env node
// ONE-TIME DATA REPAIR — NOT an app feature, never wired into autoLoad(). Applies
// the confirmed fixes from the monster data-integrity audit
// (scripts/audit-monster-data-integrity.js) regarding legendaryActionUses:
//
// 1. Backfills legendaryActionUses on monsters whose legendaryActions array has an
//    entry literally named "Legendary Actions (N/Turn)" - the count is read directly
//    from that name, no external source needed (confirmed recoverable in Tier 1).
// 2. Backfills legendaryActionUses=3 on 6 monsters confirmed via a Tier 2 cross-check
//    against official 5e source data (no legendaryHeader override found anywhere for
//    Ancient Deep Crow, Githyanki Supreme Commander, Graz'zt, Hutijin, Star Spawn
//    Larva Mage, Zuggtmoy - all use the universal 5e default of 3/turn).
// 3. Fixes Ancient Deep Crow's malformed legendaryActions array: removes the
//    empty-named block and the misplaced "Regional Effects" entry (regional effects
//    aren't a legendary action at all - this was an import artifact for this one
//    monster specifically).
//
// Skips _draft/_custom monsters throughout (user content, not an import concern).
//
// Usage:
//   node scripts/backfill-legendary-uses.js            dry run (default) - report only
//   node scripts/backfill-legendary-uses.js --apply     apply for real (snapshot first)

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
console.log(`Data dir: ${DATA_DIR}`)
console.log(`Mode: ${APPLY ? 'APPLY (will write real changes)' : 'DRY RUN (no writes)'}\n`)

const compendiumRaw = fs.readFileSync(COMPENDIUM_PATH, 'utf8')
const compendium = JSON.parse(compendiumRaw)
const monsters = compendium.monsters || []

// Tier 2-confirmed: no legendaryHeader override found for any of these in official
// 5e source data (checked both the monster entry and the shared legendary-group
// reference) - all use the standard default of 3 legendary actions per turn.
const CONFIRMED_DEFAULT_THREE = new Set([
  'Ancient Deep Crow', 'Githyanki Supreme Commander', "Graz'zt",
  'Hutijin', 'Star Spawn Larva Mage', 'Zuggtmoy',
])

const LEGENDARY_USES_NAME_RE = /legendary actions?\s*\((\d+)\s*\/\s*turn\)/i

const usesFixes = [] // { monster, uses, via: 'name-regex' | 'tier2-confirmed' }
let ancientDeepCrowFix = null

for (const m of monsters) {
  if (m._draft || m._custom) continue
  const legendaryActions = m.legendaryActions || []
  if (!legendaryActions.length) continue

  if (!m.legendaryActionUses) {
    const namedEntry = legendaryActions.find(b => LEGENDARY_USES_NAME_RE.test(b.name || ''))
    if (namedEntry) {
      const match = namedEntry.name.match(LEGENDARY_USES_NAME_RE)
      usesFixes.push({ monster: m.name, uses: parseInt(match[1], 10), via: 'name-regex', _ref: m })
    } else if (CONFIRMED_DEFAULT_THREE.has(m.name)) {
      usesFixes.push({ monster: m.name, uses: 3, via: 'tier2-confirmed', _ref: m })
    }
  }

  if (m.name === 'Ancient Deep Crow') {
    const before = legendaryActions.length
    const cleaned = legendaryActions.filter(b => {
      const name = (b.name || '').trim()
      if (!name) return false // empty-named block - import artifact
      if (name.toLowerCase() === 'regional effects') return false // not a legendary action
      return true
    })
    if (cleaned.length !== before) {
      ancientDeepCrowFix = { before: legendaryActions.map(b => b.name), after: cleaned.map(b => b.name), _ref: m, cleaned }
    }
  }
}

console.log(`Legendary-uses backfill candidates: ${usesFixes.length}`)
console.log(`  via entry-name regex ("Legendary Actions (N/Turn)"): ${usesFixes.filter(f => f.via === 'name-regex').length}`)
console.log(`  via Tier 2-confirmed default (3/turn): ${usesFixes.filter(f => f.via === 'tier2-confirmed').length}`)
console.log('\n--- Sample (name-regex) ---')
for (const f of usesFixes.filter(f => f.via === 'name-regex').slice(0, 8)) {
  console.log(`  ${f.monster} -> ${f.uses}`)
}
console.log('\n--- Tier 2-confirmed (all 6) ---')
for (const f of usesFixes.filter(f => f.via === 'tier2-confirmed')) {
  console.log(`  ${f.monster} -> ${f.uses}`)
}

console.log('\n--- Ancient Deep Crow legendaryActions cleanup ---')
if (ancientDeepCrowFix) {
  console.log(`  before: ${JSON.stringify(ancientDeepCrowFix.before)}`)
  console.log(`  after:  ${JSON.stringify(ancientDeepCrowFix.after)}`)
} else {
  console.log('  (no change detected - already clean, or monster not found)')
}

if (!APPLY) {
  console.log('\nDry run complete. No files were written. Re-run with --apply to write changes (snapshot will be taken first).')
  process.exit(0)
}

if (!fs.existsSync(path.join(DATA_DIR, 'snapshots'))) fs.mkdirSync(path.join(DATA_DIR, 'snapshots'), { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const snapshotPath = path.join(DATA_DIR, 'snapshots', `pre-legendary-uses-backfill-${stamp}.json`)
fs.writeFileSync(snapshotPath, compendiumRaw)
console.log(`\nSnapshot written: ${snapshotPath}`)

for (const f of usesFixes) {
  f._ref.legendaryActionUses = f.uses
}
if (ancientDeepCrowFix) {
  ancientDeepCrowFix._ref.legendaryActions = ancientDeepCrowFix.cleaned
}

fs.writeFileSync(COMPENDIUM_PATH, JSON.stringify(compendium, null, 2))
console.log(`Applied: ${usesFixes.length} monster(s) backfilled with legendaryActionUses, Ancient Deep Crow legendaryActions cleaned: ${!!ancientDeepCrowFix}`)
console.log(`Compendium written to ${COMPENDIUM_PATH}`)
