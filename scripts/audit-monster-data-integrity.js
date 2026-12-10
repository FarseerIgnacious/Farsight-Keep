#!/usr/bin/env node
// Read-only deep-dive audit: compares every monster in the original source XML
// (Backup/GM5 Compendium.xml) against its corresponding record in the live
// compendium.json, field by field, plus a second pass of internal-consistency
// checks that don't need the XML at all. Never writes to compendium.json.
//
// This intentionally does NOT re-derive the fine-grained attack-damage-string
// parsing gaps (dmgType/altDice/additionalDice) - that's audit-damage-parsing.js's
// job. This script sticks to gaps not already covered by an existing script:
// whole-field drops, whole-block drops, attack bonus / raw damage string / charges
// mismatches, and a handful of internal sanity checks.
//
// Custom (_draft-bearing) monsters are skipped entirely for the XML-vs-storage
// pass (Tier 1a) - those were edited in Monster Builder after import, so a
// difference from the original XML is an intentional edit, not a bug. They ARE
// still included in the internal-consistency pass (Tier 1b), since "does this
// monster's current data make sense" doesn't depend on import history.
//
// Usage:
//   node scripts/audit-monster-data-integrity.js [--xml path] [--compendium path] [--json out.json]

const fs = require('fs')
const os = require('os')
const path = require('path')

// ── Paths ───────────────────────────────────────────────────────────────────
function resolveDefaultCompendiumPath() {
  const productName = 'Farsight Keep' // package.json build.productName
  const candidates = []
  if (process.platform === 'darwin') {
    candidates.push(path.join(os.homedir(), 'Library', 'Application Support', productName, 'compendium.json'))
  } else if (process.platform === 'win32') {
    candidates.push(path.join(process.env.APPDATA || '', productName, 'compendium.json'))
  } else {
    candidates.push(path.join(os.homedir(), '.config', productName, 'compendium.json'))
  }
  // Legacy pre-migration location (dead for this app since Farsight Keep's own
  // userData dir already has its own compendium.json - see storage.js
  // migrateLegacyData() - but kept as a last-resort fallback).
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

// ── Minimal XML field extraction (mirrors getText()/getBlocks() in renderer.js,
// for this specific known flat schema - no nested same-tag blocks, so a regex
// scan is safe; see Backup/initiative-backfill.js for the precedent) ─────────
function decodeEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)))
    .replace(/&amp;/g, '&')
}

function stripTags(str) {
  return String(str || '').replace(/<[^>]+>/g, '')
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

// Raw (undecoded-at-boundary, tags-stripped) inner content of every <tag>...</tag>
// occurrence - used for trait/action/etc. blocks, which may themselves contain
// nested <name>/<text>/<attack> children.
function getSubBlocks(xml, tag) {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'g')
  const out = []
  let m
  while ((m = re.exec(xml))) out.push(m[1])
  return out
}

// The <recharge> tag is overloaded with several unrelated conventions in this XML:
// a bare/digit-prefixed number ("5", "D5") for real dice-recharge, "N/DAY" for a
// per-day limit, and "LONG"/"SHORT" for rest-based recovery. getBlocks()'s plain
// `parseInt(text)` call only handles the first two correctly (parseInt stops at
// the first non-digit, so "D5" actually yields NaN, not 5 - "N/DAY" happens to
// parse fine since it starts with a digit). Classify instead of blindly parseInt-ing
// so the audit doesn't misreport "D5"/"LONG"/"SHORT" as numeric mismatches.
function classifyRecharge(raw) {
  if (!raw) return { kind: 'none', value: null }
  const dieMatch = raw.match(/^D?(\d+)(?:-\d+)?$/i)
  if (dieMatch) return { kind: 'dice', value: parseInt(dieMatch[1], 10) }
  const dayMatch = raw.match(/^(\d+)\s*\/\s*DAY$/i)
  if (dayMatch) return { kind: 'perDay', value: parseInt(dayMatch[1], 10) }
  if (/^(LONG|SHORT)$/i.test(raw)) return { kind: 'rest', value: raw.toUpperCase() }
  return { kind: 'unknown', value: raw }
}

function parseBlock(innerXml) {
  const name = getTag(innerXml, 'name')
  const texts = getAllTags(innerXml, 'text')
  const text = texts.length ? texts.join('\n') : decodeEntities(stripTags(innerXml)).trim()
  const chargesRaw = getTag(innerXml, 'charges')
  const chargesCurrentRaw = getTag(innerXml, 'chargesCurrent')
  const rechargeRaw = getTag(innerXml, 'recharge')
  const attackRaw = getTag(innerXml, 'attack')
  let attack = null
  if (attackRaw) {
    const parts = attackRaw.split('|')
    attack = { atk: (parts[1] || '0').trim(), dmg: (parts[2] || '').trim() }
  }
  return {
    name,
    text,
    charges: chargesRaw ? parseInt(chargesRaw, 10) : null,
    chargesCurrent: chargesCurrentRaw ? parseInt(chargesCurrentRaw, 10) : null,
    rechargeClass: classifyRecharge(rechargeRaw),
    recharge: rechargeRaw ? parseInt(rechargeRaw, 10) : null,
    attack,
  }
}

const BLOCK_FIELD_MAP = {
  trait: 'traits',
  action: 'actions',
  bonus: 'bonusActions',
  reaction: 'reactions',
  legendary: 'legendaryActions',
  lair: 'lairActions',
}

function parseXmlMonster(monsterXml) {
  const blocks = {}
  for (const [xmlTag, storedField] of Object.entries(BLOCK_FIELD_MAP)) {
    blocks[storedField] = getSubBlocks(monsterXml, xmlTag).map(parseBlock)
  }
  return {
    name: getTag(monsterXml, 'name'),
    size: getTag(monsterXml, 'size'),
    type: getTag(monsterXml, 'type'),
    alignment: getTag(monsterXml, 'alignment'),
    ac: getTag(monsterXml, 'ac'),
    hp: getTag(monsterXml, 'hp'),
    speed: getTag(monsterXml, 'speed'),
    str: getTag(monsterXml, 'str'),
    dex: getTag(monsterXml, 'dex'),
    con: getTag(monsterXml, 'con'),
    int: getTag(monsterXml, 'int'),
    wis: getTag(monsterXml, 'wis'),
    cha: getTag(monsterXml, 'cha'),
    save: getAllTags(monsterXml, 'save').join(', '),
    skill: getAllTags(monsterXml, 'skill').join(', '),
    immune: getTag(monsterXml, 'immune'),
    resist: getTag(monsterXml, 'resist'),
    vulnerable: getTag(monsterXml, 'vulnerable'),
    conditionImmune: getTag(monsterXml, 'conditionImmune'),
    senses: getTag(monsterXml, 'senses'),
    passive: getTag(monsterXml, 'passive'),
    languages: getTag(monsterXml, 'languages'),
    cr: getTag(monsterXml, 'cr'),
    init: getTag(monsterXml, 'init'),
    spells: getTag(monsterXml, 'spells'),
    slots: getTag(monsterXml, 'slots'),
    environments: getAllTags(monsterXml, 'environment'),
    ...blocks,
  }
}

function readXmlMonsters(xmlText) {
  const re = /<monster>([\s\S]*?)<\/monster>/g
  const out = []
  let m
  while ((m = re.exec(xmlText))) out.push(parseXmlMonster(m[1]))
  return out
}

// ── Helpers ───────────────────────────────────────────────────────────────
function norm(v) {
  return String(v == null ? '' : v).trim()
}

function abilityMod(score) {
  return Math.floor(((parseInt(score, 10) || 10) - 10) / 2)
}

function profBonusForCR(cr) {
  const n = parseFloat(cr) || 0
  if (n <= 4) return 2
  if (n <= 8) return 3
  if (n <= 12) return 4
  if (n <= 16) return 5
  if (n <= 20) return 6
  if (n <= 24) return 7
  if (n <= 28) return 8
  return 9
}

function isSpellcastingName(name) {
  return /spellcast|innate/i.test(name || '')
}

// ── Tier 1a: XML vs stored, scalar fields ──────────────────────────────────
// 'type' and 'spells' are deliberately excluded from this plain-equality list:
// parseMonsterNode() title-cases 'type' on import (so "dragon" -> "Dragon" is
// expected, not a bug - checked separately, case-insensitively), and a later
// spell-version migration appends " [2024]"-style tags to names in the legacy
// 'spells' text field (so a raw string diff is mostly migration noise - checked
// separately, with tags stripped before comparing).
const SCALAR_FIELDS = [
  'size', 'alignment', 'ac', 'hp', 'speed',
  'str', 'dex', 'con', 'int', 'wis', 'cha',
  'save', 'skill', 'immune', 'resist', 'vulnerable', 'conditionImmune',
  'senses', 'passive', 'languages', 'cr', 'slots',
]

function stripSpellTags(str) {
  return norm(str).split(',').map(s => s.replace(/\s*\[[^\]]*\]\s*/g, '').trim()).filter(Boolean).sort().join(',')
}

function auditScalarFields(xmlM, storedM, findings) {
  for (const field of SCALAR_FIELDS) {
    const xmlVal = norm(xmlM[field])
    const storedVal = norm(storedM[field])
    if (xmlVal && xmlVal !== storedVal) {
      findings.scalarMismatch.push({ monster: xmlM.name, field, xmlValue: xmlVal, storedValue: storedVal })
    }
  }
  // 'type': case-insensitive, and a later migration splits "humanoid (drow, elf)"
  // into type:"Humanoid" + tag:"Drow, Elf" - both expected/intentional, so compare
  // only the base type (before any parenthetical) against the stored type.
  const xmlBaseType = xmlM.type.split('(')[0].trim()
  if (xmlBaseType && xmlBaseType.toLowerCase() !== norm(storedM.type).toLowerCase()) {
    findings.scalarMismatch.push({ monster: xmlM.name, field: 'type', xmlValue: xmlM.type, storedValue: storedM.type })
  }
  // 'spells': ignore " [2024]"-style version tags and name ordering (later migration noise)
  if (xmlM.spells && stripSpellTags(xmlM.spells) !== stripSpellTags(storedM.spells)) {
    findings.scalarMismatch.push({ monster: xmlM.name, field: 'spells', xmlValue: xmlM.spells, storedValue: storedM.spells })
  }
  // initiativeBonus: XML <init> vs stored initiativeBonus (numeric field, not a legacy string)
  if (xmlM.init) {
    const xmlInit = parseInt(xmlM.init, 10)
    const storedInit = storedM.initiativeBonus
    if (storedInit === undefined || storedInit === null || parseInt(storedInit, 10) !== xmlInit) {
      findings.initiativeMismatch.push({ monster: xmlM.name, xmlValue: xmlInit, storedValue: storedInit ?? null })
    }
  }
  // environments: presence check only (derivation path isn't a direct tag->field copy)
  if (xmlM.environments.length && !(storedM.environments && storedM.environments.length)) {
    findings.environmentsMissing.push({ monster: xmlM.name, xmlEnvironments: xmlM.environments })
  }
}

// Trait names known to be deliberately relocated out of the traits[] array by
// existing, already-verified migrations - NOT a drop. "Source" -> monster.source[]
// (pre-existing migration); "Proficiency Bonus" -> monster.proficiencyBonus (the
// structured-fields migration from this project's Initiative/data-hardening pass).
const KNOWN_RELOCATED_TRAIT_NAMES = new Set(['source', 'proficiency bonus'])

// ── Tier 1a: XML vs stored, block fields (traits/actions/etc.) ─────────────
function auditBlockFields(xmlM, storedM, findings) {
  for (const field of Object.values(BLOCK_FIELD_MAP)) {
    const isTraits = field === 'traits'
    const xmlBlocksAll = xmlM[field] || []
    const xmlBlocks = isTraits
      ? xmlBlocksAll.filter(b => !KNOWN_RELOCATED_TRAIT_NAMES.has(norm(b.name).toLowerCase()))
      : xmlBlocksAll
    const storedBlocks = storedM[field] || []
    if (xmlBlocks.length !== storedBlocks.length) {
      findings.blockCountMismatch.push({
        monster: xmlM.name, blockType: field, xmlCount: xmlBlocks.length, storedCount: storedBlocks.length,
      })
    }
    const storedByName = new Map(storedBlocks.map(b => [norm(b.name).toLowerCase(), b]))
    for (const xb of xmlBlocks) {
      const key = norm(xb.name).toLowerCase()
      if (!key) continue
      const sb = storedByName.get(key)
      if (!sb) {
        findings.blockMissingInStorage.push({ monster: xmlM.name, blockType: field, name: xb.name })
        continue
      }
      if (xb.text && !norm(sb.text)) {
        findings.blockEmptyTextInStorage.push({ monster: xmlM.name, blockType: field, name: xb.name })
      }
      if (xb.attack) {
        const sAtk = sb.attack ? norm(sb.attack.atk) : ''
        if (norm(xb.attack.atk) !== sAtk) {
          findings.attackBonusMismatch.push({
            monster: xmlM.name, blockType: field, name: xb.name, xmlAtk: xb.attack.atk, storedAtk: sAtk || null,
          })
        }
        const sDmg = sb.attack ? norm(sb.attack.dmg) : ''
        if (xb.attack.dmg && xb.attack.dmg !== sDmg) {
          findings.attackDamageMismatch.push({
            monster: xmlM.name, blockType: field, name: xb.name, xmlDmg: xb.attack.dmg, storedDmg: sDmg || null,
          })
        }
      }
      for (const chargeField of ['charges', 'chargesCurrent']) {
        if (xb[chargeField] != null && xb[chargeField] !== sb[chargeField]) {
          findings.chargeMismatch.push({
            monster: xmlM.name, blockType: field, name: xb.name, field: chargeField,
            xmlValue: xb[chargeField], storedValue: sb[chargeField] ?? null,
          })
        }
      }
      // recharge: only directly comparable for the "dice" kind (plain/D-prefixed
      // digit) - getBlocks()'s parseInt() genuinely mishandles "D5" into NaN (which
      // then serializes to null on save), so that's a real, separately-reported gap.
      // "perDay"/"rest"/"unknown" kinds aren't stored in this field the same way
      // (they map to charges/limitedUsage instead) - just note their presence.
      const rc = xb.rechargeClass
      if (rc && rc.kind === 'dice') {
        if (sb.recharge !== rc.value) {
          findings.chargeMismatch.push({
            monster: xmlM.name, blockType: field, name: xb.name, field: 'recharge',
            xmlValue: rc.value, storedValue: sb.recharge ?? null,
          })
        }
      } else if (rc && rc.kind !== 'none') {
        findings.rechargeNonDice.push({
          monster: xmlM.name, blockType: field, name: xb.name, kind: rc.kind, xmlValue: rc.value, storedRecharge: sb.recharge ?? null,
        })
      }
    }
  }
  // "Source" stray trait vs stored monster.source[]
  const sourceTrait = (xmlM.traits || []).find(t => norm(t.name).toLowerCase() === 'source')
  if (sourceTrait && sourceTrait.text) {
    const storedSource = Array.isArray(storedM.source) ? storedM.source.join(', ') : norm(storedM.source)
    if (!storedSource) {
      findings.sourceMissing.push({ monster: xmlM.name, xmlSource: sourceTrait.text })
    }
  }
}

// Matches a legendary-action entry whose own name states its per-turn use count,
// e.g. "Legendary Actions (3/Turn)" - the same text pattern already relied on
// elsewhere in this app (and confirmed present for e.g. Abigor, Mummy Lord [2024]).
const LEGENDARY_USES_NAME_RE = /legendary actions?\s*\((\d+)\s*\/\s*turn\)/i

function isAttackRollText(text) {
  return /\bto hit\b|attack roll/i.test(text || '')
}

// ── Tier 1b: internal consistency (no XML needed) ──────────────────────────
function auditInternalConsistency(m, findings) {
  // Custom/user-authored monsters (_draft/_custom) are the user's own content,
  // not a parsing bug - their data quality is out of scope for an import audit.
  const isUserContent = !!(m._draft || m._custom)

  if (!isUserContent) {
    const cr = m.cr
    if (cr !== undefined && cr !== null && cr !== '') {
      const expected = profBonusForCR(cr)
      const stored = m.proficiencyBonus
      if (stored != null && Math.abs(stored - expected) >= 1) {
        findings.profBonusSuspicious.push({ monster: m.name, cr, expectedProfBonus: expected, storedProfBonus: stored })
      }
    }
  }

  if (norm(m.save) && !(Array.isArray(m.savingThrows) && m.savingThrows.length)) {
    findings.missingSavingThrowsArray.push({ monster: m.name, legacySave: m.save })
  }
  if (norm(m.skill) && !(Array.isArray(m.skills) && m.skills.length)) {
    findings.missingSkillsArray.push({ monster: m.name, legacySkill: m.skill })
  }

  const allBlocks = [
    ...(m.traits || []), ...(m.actions || []), ...(m.bonusActions || []),
    ...(m.reactions || []), ...(m.legendaryActions || []), ...(m.lairActions || []),
  ]
  const hasSpellcastingBlock = allBlocks.some(b => isSpellcastingName(b.name))
  const hasSpells = (Array.isArray(m.selectedSpells) && m.selectedSpells.length) || norm(m.spells)
  if (hasSpellcastingBlock && !hasSpells) {
    findings.spellcastingNoSpells.push({ monster: m.name })
  }

  if (!isUserContent && (m.legendaryActions || []).length && !m.legendaryActionUses) {
    // Distinguish "recoverable from the entry's own name" (high-confidence, fixable
    // the same way Proficiency Bonus was) from "genuinely unknown" (needs a source
    // lookup or manual entry).
    const namedEntry = m.legendaryActions.find(b => LEGENDARY_USES_NAME_RE.test(b.name || ''))
    if (namedEntry) {
      const match = namedEntry.name.match(LEGENDARY_USES_NAME_RE)
      findings.legendaryUsesRecoverable.push({ monster: m.name, recoverableUses: parseInt(match[1], 10), fromEntryName: namedEntry.name })
    } else {
      findings.legendaryNoUses.push({ monster: m.name, legendaryActionCount: m.legendaryActions.length })
    }
  }

  // Soft check: attack bonus should usually equal proficiencyBonus + (str or dex mod).
  // Flag-only (not a confirmed bug) - monsters can legitimately use CHA/CON-based
  // attacks, multiattack riders, or hand-tuned bonuses, so this is reported
  // separately as "worth a look", not "wrong". Restricted to entries whose own
  // text actually reads as an attack roll ("to hit"/"Attack Roll") - breath
  // weapons and other save-based abilities sometimes carry a degenerate
  // attack:{atk:'0'} structure that isn't a real attack bonus at all.
  if (!isUserContent) {
    const prof = m.proficiencyBonus
    if (prof != null) {
      const strMod = abilityMod(m.str)
      const dexMod = abilityMod(m.dex)
      const expectedOptions = new Set([prof + strMod, prof + dexMod])
      for (const field of ['actions', 'bonusActions', 'reactions', 'legendaryActions']) {
        for (const b of (m[field] || [])) {
          if (isSpellcastingName(b.name) || !b.attack || b.attack.atk == null) continue
          if (!isAttackRollText(b.text)) continue
          const atk = parseInt(b.attack.atk, 10)
          if (!atk) continue // 0/falsy atk on a non-attack-roll-worded entry already filtered; treat remaining 0s as non-attacks too
          if (!expectedOptions.has(atk)) {
            findings.attackBonusMathSuspicious.push({
              monster: m.name, action: b.name, storedAtk: atk,
              expectedOptions: [...expectedOptions], proficiencyBonus: prof, strMod, dexMod,
            })
          }
        }
      }
    }
  }
}

// ── Main ────────────────────────────────────────────────────────────────────
function main() {
  const { xmlPath, compendiumPath, jsonOut } = parseArgs()

  console.log(`Reading XML:        ${xmlPath}`)
  console.log(`Reading compendium: ${compendiumPath}\n`)

  const xmlText = fs.readFileSync(xmlPath, 'utf8')
  const xmlMonsters = readXmlMonsters(xmlText)

  const compendium = JSON.parse(fs.readFileSync(compendiumPath, 'utf8'))
  const storedMonsters = compendium.monsters || []
  const byName = new Map(storedMonsters.map(m => [m.name, m]))

  const findings = {
    unmatchedXmlMonster: [],
    scalarMismatch: [],
    initiativeMismatch: [],
    environmentsMissing: [],
    sourceMissing: [],
    blockCountMismatch: [],
    blockMissingInStorage: [],
    blockEmptyTextInStorage: [],
    attackBonusMismatch: [],
    attackDamageMismatch: [],
    chargeMismatch: [],
    rechargeNonDice: [],
    profBonusSuspicious: [],
    missingSavingThrowsArray: [],
    missingSkillsArray: [],
    spellcastingNoSpells: [],
    legendaryUsesRecoverable: [],
    legendaryNoUses: [],
    attackBonusMathSuspicious: [],
  }

  let draftSkipped = 0
  let tier1aChecked = 0
  for (const xmlM of xmlMonsters) {
    const stored = byName.get(xmlM.name)
    if (!stored) {
      findings.unmatchedXmlMonster.push({ monster: xmlM.name })
      continue
    }
    if (stored._draft) { draftSkipped++; continue }
    tier1aChecked++
    auditScalarFields(xmlM, stored, findings)
    auditBlockFields(xmlM, stored, findings)
  }

  // Tier 1b runs over every stored monster (not just XML-matched ones - a custom
  // monster's internal consistency is just as worth checking).
  for (const m of storedMonsters) {
    auditInternalConsistency(m, findings)
  }

  // ── Console summary ───────────────────────────────────────────────────────
  const flaggedMonsterNames = new Set()
  for (const [key, list] of Object.entries(findings)) {
    for (const f of list) if (f.monster) flaggedMonsterNames.add(f.monster)
  }

  console.log(`XML monsters: ${xmlMonsters.length}  |  Stored monsters: ${storedMonsters.length}`)
  console.log(`Tier 1a (XML vs storage) checked: ${tier1aChecked}  |  skipped (custom/_draft): ${draftSkipped}  |  unmatched by name: ${findings.unmatchedXmlMonster.length}`)
  console.log(`Tier 1b (internal consistency) checked: ${storedMonsters.length}\n`)

  console.log('--- Tier 1a: XML vs. storage ---')
  console.log(`Unmatched XML monster names (no compendium.json record):     ${findings.unmatchedXmlMonster.length}`)
  console.log(`Scalar field mismatches (value present in XML, differs):     ${findings.scalarMismatch.length}`)
  console.log(`Initiative bonus mismatches:                                 ${findings.initiativeMismatch.length}`)
  console.log(`Environments present in XML, missing in storage:             ${findings.environmentsMissing.length}`)
  console.log(`Source trait present in XML, missing in storage:             ${findings.sourceMissing.length}`)
  console.log(`Block count mismatches (trait/action/etc. count differs):   ${findings.blockCountMismatch.length}`)
  console.log(`Blocks present in XML, missing entirely in storage:          ${findings.blockMissingInStorage.length}`)
  console.log(`Blocks with XML text but empty stored text:                  ${findings.blockEmptyTextInStorage.length}`)
  console.log(`Attack bonus mismatches (vs XML <attack> bonus):             ${findings.attackBonusMismatch.length}`)
  console.log(`Attack raw damage-string mismatches (vs XML <attack> dmg):   ${findings.attackDamageMismatch.length}`)
  console.log(`Charges/chargesCurrent/recharge(dice) mismatches:            ${findings.chargeMismatch.length}`)
  console.log(`Recharge tag uses a non-dice convention (perDay/rest/other,`)
  console.log(`  informational only, not compared numerically):             ${findings.rechargeNonDice.length}`)

  console.log('\n--- Tier 1b: internal consistency (no XML needed; skips _draft/_custom monsters where noted) ---')
  console.log(`Proficiency bonus suspicious vs. CR table (>=1 off):         ${findings.profBonusSuspicious.length}`)
  console.log(`Has legacy "save" text but savingThrows[] empty:             ${findings.missingSavingThrowsArray.length}`)
  console.log(`Has legacy "skill" text but skills[] empty:                  ${findings.missingSkillsArray.length}`)
  console.log(`Has a Spellcasting block but no spell list at all:          ${findings.spellcastingNoSpells.length}`)
  console.log(`Legendary actions present, uses unset, RECOVERABLE from`)
  console.log(`  the entry's own name (e.g. "Legendary Actions (3/Turn)"):   ${findings.legendaryUsesRecoverable.length}`)
  console.log(`Legendary actions present, uses unset, NOT recoverable`)
  console.log(`  this way:                                                  ${findings.legendaryNoUses.length}`)
  console.log(`Attack bonus doesn't match prof+STR/DEX math (soft flag):    ${findings.attackBonusMathSuspicious.length}`)

  console.log(`\nTotal distinct monsters with at least one flag: ${flaggedMonsterNames.size}`)

  if (jsonOut) {
    fs.writeFileSync(jsonOut, JSON.stringify({ ...findings, flaggedMonsters: [...flaggedMonsterNames].sort() }, null, 2), 'utf8')
    console.log(`\nFull findings written to ${jsonOut}`)
  }
}

main()
