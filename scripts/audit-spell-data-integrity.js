#!/usr/bin/env node
// Read-only deep-dive audit: compares every spell in the original source XML
// (Backup/GM5 Compendium.xml) against its corresponding record in the live
// compendium.json, field by field, plus a second pass of internal-consistency
// checks that don't need the XML at all. Never writes to compendium.json.
// Mirrors scripts/audit-monster-data-integrity.js's structure/conventions.
//
// IMPORTANT: spell data has already been through several intentional one-time
// migrations (see scripts/replace-spell-versions.js, apply-orphan-spell-fixes.js,
// find-orphaned-spell-refs.js) - notably, classic (non-"[2024]") spells were
// DELETED when a "[2024]" counterpart exists (Counterspell excepted, which
// deliberately keeps both), and "*"/"Ritual Version" duplicate names were
// consolidated away. This means "every [2024] spell should have a classic
// counterpart" is NOT a valid check - the opposite is expected post-migration.
// This script does not re-litigate that; it only flags XML-vs-storage field
// drift and internal-consistency issues on whatever spells currently exist.
//
// Usage:
//   node scripts/audit-spell-data-integrity.js [--xml path] [--compendium path] [--json out.json]

const fs = require('fs')
const os = require('os')
const path = require('path')

function resolveDefaultCompendiumPath() {
  const productName = 'Farsight Keep'
  const candidates = []
  if (process.platform === 'darwin') {
    candidates.push(path.join(os.homedir(), 'Library', 'Application Support', productName, 'compendium.json'))
  } else if (process.platform === 'win32') {
    candidates.push(path.join(process.env.APPDATA || '', productName, 'compendium.json'))
  } else {
    candidates.push(path.join(os.homedir(), '.config', productName, 'compendium.json'))
  }
  candidates.push(path.join(os.homedir(), '.dm-companion', 'compendium.json'))
  return candidates.find(p => fs.existsSync(p)) || candidates[0]
}

function parseArgs() {
  const args = process.argv.slice(2)
  const get = (flag, def) => {
    const i = args.indexOf(flag)
    return i >= 0 ? args[i + 1] : def
  }
  return {
    xmlPath: get('--xml', path.join(__dirname, '..', 'Backup', 'GM5 Compendium.xml')),
    compendiumPath: get('--compendium', resolveDefaultCompendiumPath()),
    jsonOut: get('--json', null),
  }
}

// ── Minimal XML field extraction, mirroring parseSpellNode() in renderer.js ──
function decodeEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)))
    .replace(/&amp;/g, '&')
}

function getTag(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`))
  return m ? decodeEntities(m[1]).trim() : ''
}

function getAllTags(xml, tag) {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'g')
  const out = []
  let m
  while ((m = re.exec(xml))) out.push(decodeEntities(m[1]).trim())
  return out
}

const SCHOOL_NAMES = {
  '0': 'None',
  '1': 'Abjuration', 'A': 'Abjuration',
  '2': 'Conjuration', 'C': 'Conjuration',
  '3': 'Divination', 'D': 'Divination',
  '4': 'Enchantment', 'EN': 'Enchantment',
  '5': 'Evocation', 'EV': 'Evocation',
  '6': 'Illusion', 'I': 'Illusion',
  '7': 'Necromancy', 'N': 'Necromancy',
  '8': 'Transmutation', 'T': 'Transmutation',
}

function parseXmlSpell(xml) {
  const ritualText = getTag(xml, 'ritual')
  const schoolNum = getTag(xml, 'school')
  const name = getTag(xml, 'name')

  let verbal, somatic, material, materials, components
  const vTag = getTag(xml, 'v')
  if (vTag) {
    verbal = vTag === '1'
    somatic = getTag(xml, 's') === '1'
    material = getTag(xml, 'm') === '1'
    materials = getTag(xml, 'materials')
    const compParts = []
    if (verbal) compParts.push('V')
    if (somatic) compParts.push('S')
    if (material) compParts.push(materials ? `M (${materials})` : 'M')
    components = compParts.join(', ')
  } else {
    components = getTag(xml, 'components') || ''
    verbal = components.includes('V')
    somatic = components.includes('S')
    material = components.includes('M')
    materials = ''
    if (material) {
      const m = components.match(/M \(([^)]+)\)/)
      if (m) materials = m[1]
    }
  }

  let classes
  const sclassTags = getAllTags(xml, 'sclass')
  if (sclassTags.length) classes = sclassTags.join(', ')
  else classes = getTag(xml, 'classes') || ''

  const rawLevel = getTag(xml, 'level')
  const level = (!rawLevel || rawLevel === '') ? '0' : rawLevel

  const duration = getTag(xml, 'duration')
  const concentration = duration.toLowerCase().includes('concentration')

  return {
    name, level,
    school: SCHOOL_NAMES[schoolNum] || schoolNum,
    ritual: ritualText === '1' || ritualText.toUpperCase() === 'YES',
    time: getTag(xml, 'time'),
    range: getTag(xml, 'range'),
    components, verbal, somatic, material, materials,
    duration, concentration, classes,
    text: getAllTags(xml, 'text').join('\n'),
  }
}

function readXmlSpells(xmlText) {
  const re = /<spell>([\s\S]*?)<\/spell>/g
  const out = []
  let m
  while ((m = re.exec(xmlText))) out.push(parseXmlSpell(m[1]))
  return out
}

function norm(v) {
  return String(v == null ? '' : v).trim()
}

// Mirrors cleanSpellName()/stripVersionSuffix() conventions already established
// in scripts/replace-spell-versions.js - strip a trailing "[tag]" annotation so
// a spell's current (possibly renamed-with-tag) name still matches its XML entry.
function stripVersionTag(name) {
  return norm(name).replace(/\s*\[[^\]]*\]\s*$/, '').trim()
}

// ── Tier 1a: XML vs stored, scalar fields ──────────────────────────────────
const SCALAR_FIELDS = ['level', 'school', 'time', 'range', 'duration', 'components', 'classes']

function auditScalarFields(xmlS, storedS, findings) {
  for (const field of SCALAR_FIELDS) {
    const xmlVal = norm(xmlS[field])
    const storedVal = norm(storedS[field])
    if (xmlVal && xmlVal !== storedVal) {
      findings.scalarMismatch.push({ spell: xmlS.name, field, xmlValue: xmlVal, storedValue: storedVal })
    }
  }
  if (xmlS.ritual !== !!storedS.ritual) {
    findings.ritualFlagMismatch.push({ spell: xmlS.name, xmlValue: xmlS.ritual, storedValue: !!storedS.ritual })
  }
  if (xmlS.concentration !== !!storedS.concentration) {
    findings.concentrationFlagMismatch.push({ spell: xmlS.name, xmlValue: xmlS.concentration, storedValue: !!storedS.concentration })
  }
  for (const f of ['verbal', 'somatic', 'material']) {
    if (xmlS[f] !== !!storedS[f]) {
      findings.componentFlagMismatch.push({ spell: xmlS.name, field: f, xmlValue: xmlS[f], storedValue: !!storedS[f] })
    }
  }
  if (xmlS.text && !norm(storedS.text)) {
    findings.descriptionMissingInStorage.push({ spell: xmlS.name })
  }
}

// ── Tier 1b: internal consistency (no XML needed) ──────────────────────────
function auditInternalConsistency(s, findings) {
  if (s._custom) return // user-authored content, not an import concern

  const text = norm(s.text).toLowerCase()
  const isCantrip = norm(s.level) === '0'

  if (s.ritual && !text.includes('ritual')) {
    findings.ritualTextMismatch.push({ spell: s.name, note: 'flagged ritual, description never says "ritual"' })
  }
  if (!s.ritual && /\bcast .* as a ritual\b|\bas a ritual\b/i.test(s.text || '')) {
    findings.ritualTextMismatch.push({ spell: s.name, note: 'description implies ritual casting, flag is false' })
  }

  if (s.concentration && !norm(s.duration).toLowerCase().includes('concentration')) {
    findings.concentrationTextMismatch.push({ spell: s.name, note: 'flagged concentration, duration field does not say so', duration: s.duration })
  }

  if (isCantrip && s.material && /\b(\d+)\s*(gp|sp|cp|gold|silver|copper)\b/i.test(s.materials || '')) {
    findings.cantripWithCostlyMaterial.push({ spell: s.name, materials: s.materials })
  }

  if (!norm(s.classes)) {
    findings.emptyClasses.push({ spell: s.name })
  }
}

function main() {
  const { xmlPath, compendiumPath, jsonOut } = parseArgs()
  console.log(`Reading XML:        ${xmlPath}`)
  console.log(`Reading compendium: ${compendiumPath}\n`)

  const xmlText = fs.readFileSync(xmlPath, 'utf8')
  const xmlSpells = readXmlSpells(xmlText)

  const compendium = JSON.parse(fs.readFileSync(compendiumPath, 'utf8'))
  const storedSpells = compendium.spells || []
  const byExactName = new Map(storedSpells.map(s => [s.name, s]))
  // Secondary index for version-tag-renamed matches (e.g. XML "Fireball" -> stored "Fireball [2024]")
  const byStrippedName = new Map()
  for (const s of storedSpells) {
    const key = stripVersionTag(s.name).toLowerCase()
    if (!byStrippedName.has(key)) byStrippedName.set(key, [])
    byStrippedName.get(key).push(s)
  }

  const findings = {
    unmatchedXmlSpell: [],
    deletedByKnownMigration: [],
    scalarMismatch: [],
    ritualFlagMismatch: [],
    concentrationFlagMismatch: [],
    componentFlagMismatch: [],
    descriptionMissingInStorage: [],
    ritualTextMismatch: [],
    concentrationTextMismatch: [],
    cantripWithCostlyMaterial: [],
    emptyClasses: [],
  }

  let tier1aChecked = 0
  for (const xmlS of xmlSpells) {
    let stored = byExactName.get(xmlS.name)
    if (!stored) {
      const candidates = byStrippedName.get(xmlS.name.toLowerCase()) || []
      if (candidates.length === 1) stored = candidates[0]
      else if (candidates.length > 1) stored = candidates[0] // ambiguous - still check one, flagged implicitly by name mismatch risk
    }
    if (!stored) {
      // Known-intentional: classic version deleted because a [2024] (or similar
      // tagged) counterpart replaced it, per replace-spell-versions.js Category A/B.
      // Confirm deletion is "expected" by checking a tagged variant now exists.
      const strippedKey = stripVersionTag(xmlS.name).toLowerCase()
      const hasTaggedReplacement = [...byStrippedName.keys()].includes(strippedKey) &&
        (byStrippedName.get(strippedKey) || []).some(s => s.name !== xmlS.name && /\[[^\]]+\]/.test(s.name))
      if (hasTaggedReplacement) {
        findings.deletedByKnownMigration.push({ spell: xmlS.name })
      } else {
        findings.unmatchedXmlSpell.push({ spell: xmlS.name })
      }
      continue
    }
    tier1aChecked++
    auditScalarFields(xmlS, stored, findings)
  }

  for (const s of storedSpells) {
    auditInternalConsistency(s, findings)
  }

  const flagged = new Set()
  for (const [, list] of Object.entries(findings)) for (const f of list) if (f.spell) flagged.add(f.spell)

  console.log(`XML spells: ${xmlSpells.length}  |  Stored spells: ${storedSpells.length}`)
  console.log(`Tier 1a (XML vs storage) checked: ${tier1aChecked}`)
  console.log(`  Unmatched (no stored record, NOT explained by known version-migration): ${findings.unmatchedXmlSpell.length}`)
  console.log(`  Unmatched but explained (classic deleted in favor of a tagged [2024]-style replacement): ${findings.deletedByKnownMigration.length}`)
  console.log(`Tier 1b (internal consistency) checked: ${storedSpells.length}\n`)

  console.log('--- Tier 1a: XML vs. storage ---')
  console.log(`Scalar field mismatches (level/school/time/range/duration/components/classes): ${findings.scalarMismatch.length}`)
  console.log(`Ritual flag mismatches:                                   ${findings.ritualFlagMismatch.length}`)
  console.log(`Concentration flag mismatches:                            ${findings.concentrationFlagMismatch.length}`)
  console.log(`Component (V/S/M) flag mismatches:                        ${findings.componentFlagMismatch.length}`)
  console.log(`Description present in XML, missing in storage:           ${findings.descriptionMissingInStorage.length}`)

  console.log('\n--- Tier 1b: internal consistency (no XML needed; skips _custom spells) ---')
  console.log(`Ritual flag vs. own description text mismatch:            ${findings.ritualTextMismatch.length}`)
  console.log(`Concentration flag vs. own duration text mismatch:        ${findings.concentrationTextMismatch.length}`)
  console.log(`Cantrip with a costly/consumed material component:       ${findings.cantripWithCostlyMaterial.length}`)
  console.log(`Empty classes list:                                       ${findings.emptyClasses.length}`)

  console.log(`\nTotal distinct spells with at least one flag: ${flagged.size}`)

  if (jsonOut) {
    fs.writeFileSync(jsonOut, JSON.stringify({ ...findings, flaggedSpells: [...flagged].sort() }, null, 2), 'utf8')
    console.log(`\nFull findings written to ${jsonOut}`)
  }
}

main()
