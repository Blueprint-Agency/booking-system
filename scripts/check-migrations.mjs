#!/usr/bin/env node
/**
 * Refuses a new migration that takes something away from the build still
 * running, unless someone wrote down why it is safe.
 *
 * A deploy migrates before it swaps the server, and a rollback moves the code
 * and never the data, so for a minute on every deploy, and for as long as a
 * rollback lasts, the previous build runs on the new schema. Migrations
 * therefore only add (rule 0, be/src/db/migrations/README.md). This finds what
 * does not: a drop, a rename, a changed type, a column made or added required,
 * a permission revoked, rows deleted. It reads words, so a new rule the build's
 * writes would break (a UNIQUE, a CHECK) is left to the run of that build's own
 * tests before a production deploy.
 *
 * To take something away once no running build uses it, say so above the
 * statement, in the migration:
 *
 *     -- approved-breaking: nothing has read this column since 0170, live since May
 *     ALTER TABLE "clients" DROP COLUMN "nickname";
 *
 * Reads files and nothing else, so it needs no database, base branch or
 * install. Migrations numbered below `FIRST_CHECKED` were deployed before the
 * check existed.
 *
 *     node scripts/check-migrations.mjs
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'be', 'src', 'db', 'migrations')
export const FIRST_CHECKED = 163

const APPROVAL = /--[ \t]*approved-breaking:[ \t]*(.*)/i
/** Shorter than this is a word, not a reason. */
const SHORTEST_REASON = 15

/** `%` for the `%I` of a statement `format` builds. */
const NAME = String.raw`(?:"[^"]+"|[\w$%]+)(?:\s*\.\s*(?:"[^"]+"|[\w$%]+))?`

const NAMES = String.raw`${NAME}(?:\s*,\s*${NAME})*`

/** What the previous build may still need. A pattern's group is the tables, so ones made in the same migration are let be. */
const RULES = [
  { breaks: 'drops a table', pattern: new RegExp(String.raw`\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(${NAMES})`, 'gi') },
  { breaks: 'drops a view, type, function or schema', pattern: /\bDROP\s+(?:MATERIALIZED\s+)?(?:VIEW|TYPE|FUNCTION|SCHEMA)\b/gi },
  // A unique index is a rule the build relies on, and its name does not say whether it was one.
  { breaks: 'drops an index', pattern: /\bDROP\s+INDEX\b/gi },
  { breaks: 'drops a policy or trigger', pattern: new RegExp(String.raw`\bDROP\s+(?:POLICY|TRIGGER)\s+(?:IF\s+EXISTS\s+)?${NAME}\s+ON\s+(${NAME})`, 'gi') },
  // Not a function's from PUBLIC, which every new one is given: the app has a grant of its own.
  { breaks: 'takes a permission away', pattern: /\bREVOKE\b(?![^;]*\bON\s+FUNCTION\b[^;]*\bFROM\s+PUBLIC\b)/gi },
  { breaks: 'empties a table', pattern: new RegExp(String.raw`\bTRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?(${NAMES})`, 'gi') },
  { breaks: 'deletes rows', pattern: new RegExp(String.raw`\bDELETE\s+FROM\s+(?:ONLY\s+)?(${NAME})`, 'gi') },
  { breaks: 'renames a type', pattern: /\bALTER\s+TYPE\s+[^;]*?\bRENAME\b/gi },
]

const ALTER_TABLE = new RegExp(String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(${NAME})([^;]*)`, 'gi')

/** Within one `ALTER TABLE`. */
const ALTER_RULES = [
  { breaks: 'drops a column', pattern: /\bDROP\s+COLUMN\b/i },
  { breaks: 'drops a column', pattern: /\bDROP\s+(?!COLUMN\b|CONSTRAINT\b|DEFAULT\b|NOT\b|IDENTITY\b|EXPRESSION\b)(?:IF\s+EXISTS\s+)?(?:"[^"]+"|[\w$]+)/i },
  { breaks: 'drops a constraint', pattern: /\bDROP\s+CONSTRAINT\b/i },
  { breaks: 'moves a table to another schema', pattern: /\bSET\s+SCHEMA\b/i },
  { breaks: 'renames a table or column', pattern: /\bRENAME\s+(?!CONSTRAINT\b)/i },
  { breaks: 'changes a column’s type', pattern: /\bALTER\s+(?:COLUMN\s+)?(?:"[^"]+"|[\w$]+)\s+(?:SET\s+DATA\s+)?TYPE\b/i },
  { breaks: 'makes a column required', pattern: /\bSET\s+NOT\s+NULL\b/i },
  { breaks: 'takes a column’s default away', pattern: /\bDROP\s+DEFAULT\b/i },
]
const ADD_COLUMN = /\bADD\s+(?!CONSTRAINT\b|PRIMARY\b|FOREIGN\b|UNIQUE\b|CHECK\b|EXCLUDE\b)(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:"[^"]+"|[\w$]+)/i

const bare = name => name.replaceAll('"', '').replace(/\s/g, '').replace(/^public\./i, '').toLowerCase()

/**
 * `sql` with its comments and quoted text blanked, so neither a comment about a
 * drop nor a string holding one reads as one. Same length, so positions hold.
 * A `$$ … $$` body is kept, as a `DO` block runs what is in it, and so is the
 * string an `EXECUTE` runs.
 */
export function withoutText(sql) {
  const blank = text => text.replace(/[^\n]/g, ' ')
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g, (text, at) =>
    text[0] === "'" && /\bEXECUTE\s+(?:format\s*\(\s*)?$/i.test(sql.slice(0, at)) ? ` ${text.slice(1, -1)} ` : blank(text),
  )
}

/** The pieces of an `ALTER TABLE`, split at the commas between them and not at those inside brackets. */
function clauses(text) {
  const parts = ['']
  let depth = 0
  for (const char of text) {
    if (char === '(') depth++
    if (char === ')') depth--
    if (char === ',' && depth === 0) parts.push('')
    else parts[parts.length - 1] += char
  }
  return parts
}

/** Every statement of one migration that breaks the previous build and is not approved: `{ line, breaks }`. */
export function problems(sql) {
  const text = withoutText(sql)
  const made = new Set([...text.matchAll(new RegExp(String.raw`\bCREATE\s+(?:TEMP(?:ORARY)?\s+|UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(${NAME})`, 'gi'))].map(m => bare(m[1])))
  const found = []
  const report = (index, breaks) => {
    const start = text.lastIndexOf(';', index - 1) + 1
    const reason = APPROVAL.exec(sql.slice(start, index))?.[1].trim()
    const line = sql.slice(0, index).split('\n').length
    if (reason === undefined) found.push({ line, breaks })
    else if (reason.length < SHORTEST_REASON) found.push({ line, breaks: `${breaks}, and its approved-breaking comment gives no reason` })
  }

  for (const { breaks, pattern } of RULES) {
    for (const match of text.matchAll(pattern)) {
      if (!match[1] || match[1].split(',').some(name => !made.has(bare(name)))) report(match.index, breaks)
    }
  }
  for (const match of text.matchAll(ALTER_TABLE)) {
    if (made.has(bare(match[1]))) continue
    const seen = new Set()
    for (const clause of clauses(match[2])) {
      for (const { breaks, pattern } of ALTER_RULES) if (pattern.test(clause)) seen.add(breaks)
      if (ADD_COLUMN.test(clause) && /\bNOT\s+NULL\b/i.test(clause) && !/\b(DEFAULT|GENERATED)\b/i.test(clause)) {
        seen.add('adds a required column with no default')
      }
    }
    for (const breaks of seen) report(match.index, breaks)
  }
  return found.sort((a, b) => a.line - b.line)
}

/** The migrations to check, by file name: numbered `first` or later. */
export const toCheck = (files, first = FIRST_CHECKED) =>
  files.filter(f => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0, 4)) >= first).sort()

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const files = toCheck(readdirSync(MIGRATIONS))
  let count = 0
  for (const file of files) {
    for (const { line, breaks } of problems(readFileSync(join(MIGRATIONS, file), 'utf8'))) {
      count++
      const message = `${file}:${line} ${breaks}. The build still running, and a rollback, may need it.`
      console.error(process.env.GITHUB_ACTIONS ? `::error file=be/src/db/migrations/${file},line=${line}::${message}` : message)
    }
  }
  if (count) {
    console.error(
      '\nAdd the new shape beside the old one, and take the old one away in a later deploy (rule 0,\n' +
        'be/src/db/migrations/README.md). If nothing running uses it any more, write why above the statement:\n' +
        '    -- approved-breaking: <reason>',
    )
    process.exit(1)
  }
  console.log(`check-migrations: ${files.length} migrations checked, none takes anything away unapproved`)
}
