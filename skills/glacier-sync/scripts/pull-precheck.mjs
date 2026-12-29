#!/usr/bin/env node
// Glacier pull precheck — decides whether an unattended /pull run is worth starting.
//
// Usage:  node pull-precheck.mjs <repo-path> [--json]
//
// Exit 0  → there is work an agent may pull AND room under the In Progress and In Review WIP limits.
// Exit 1  → nothing to do (no eligible cards, or a column is full). The run should be skipped.
// Exit 2  → not configured or the board could not be read. The run should be skipped.
//
// This only avoids pointless runs. The decision itself is made by the pull_next_card tool.
//
// "Eligible" = a card in the committed queue column whose `agentAllowed` flag is true.
// The flag is checked on each returned card, never inferred from the filter alone:
// a Glacier server that predates the flag ignores the filter and returns every card.
// A card waiting on a person is not eligible: pull_next_card skips it until someone resolves it.
//
// Reads from <repo-path>/.env.local (or the environment):
//   GLACIER_ENABLED=true, GLACIER_WORKSPACE_ID, GLACIER_PROJECT_ID, GLACIER_API_KEY
//   GLACIER_MCP_URL (optional, default https://www.getglacier.ai/api/mcp)

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const DEFAULT_URL = 'https://www.getglacier.ai/api/mcp'
const READY_ALIASES = ['ready', 'committed', 'to do', 'todo', 'selected']

function loadEnvFile(path) {
  if (!existsSync(path)) return {}
  const out = {}
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq === -1) continue
    const key = line.slice(0, eq).trim().replace(/^export\s+/, '')
    let value = line.slice(eq + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }
  return out
}

const norm = (s) => String(s ?? '').trim().toLowerCase()

/**
 * Same columns as Glacier's pull_next_card: the only active column, the last queue column before
 * it, and every waiting column. One rule is stricter: a single queue column is a backlog, not a
 * commitment point, unless its name says otherwise.
 */
export function resolveColumns(columns) {
  const ofType = (type) => columns.filter((c) => c.columnType === type).sort((a, b) => a.position - b.position)
  const active = ofType('active')
  const inProgress = active.length === 1 ? active[0] : null
  const queues = ofType('queue')
  const last = inProgress ? queues.filter((c) => c.position < inProgress.position).at(-1) : null
  const ready = last && (queues.length > 1 || READY_ALIASES.includes(norm(last.name))) ? last : null
  return { ready, inProgress, review: ofType('waiting') }
}

/** Columns that stop a pull because they are at or over their WIP limit. */
export function fullColumns(columns) {
  return columns.filter((c) => c.wipLimit != null && Number(c.cardCount ?? 0) >= c.wipLimit)
}

/** Cards pull_next_card could take. */
export function eligibleCards(cards) {
  return cards.filter((c) => c.agentAllowed === true && !c.waitingOn)
}

async function callTool(url, apiKey, name, args) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`)
  const body = await res.json()
  if (body.error) throw new Error(`${name}: ${body.error.message ?? 'JSON-RPC error'}`)
  const text = body.result?.content?.[0]?.text ?? ''
  if (body.result?.isError) throw new Error(`${name}: ${text}`)
  return JSON.parse(text)
}

async function main() {
  const args = process.argv.slice(2)
  const asJson = args.includes('--json')
  const repoPath = args.find((a) => !a.startsWith('--')) ?? process.cwd()

  const env = { ...loadEnvFile(join(repoPath, '.env.local')), ...process.env }
  const say = (result) => {
    if (asJson) console.log(JSON.stringify(result))
    else console.log(`glacier pull precheck: ${result.reason}`)
  }

  if (env.GLACIER_ENABLED !== 'true' || !env.GLACIER_WORKSPACE_ID || !env.GLACIER_PROJECT_ID) {
    say({ run: false, reason: 'Glacier is not enabled for this repo (GLACIER_ENABLED / GLACIER_WORKSPACE_ID / GLACIER_PROJECT_ID)' })
    return 2
  }
  if (!env.GLACIER_API_KEY) {
    say({ run: false, reason: 'GLACIER_API_KEY is not set in .env.local' })
    return 2
  }

  const url = env.GLACIER_MCP_URL || DEFAULT_URL
  const base = { project_id: env.GLACIER_PROJECT_ID, workspace_id: env.GLACIER_WORKSPACE_ID }

  const columns = await callTool(url, env.GLACIER_API_KEY, 'list_columns', base)
  const { ready, inProgress, review } = resolveColumns(columns)
  const missing = !inProgress ? 'single active' : !ready ? 'committed queue' : review.length === 0 ? 'review (type "waiting")' : null
  if (missing) {
    say({ run: false, reason: `could not resolve the ${missing} column on this board` })
    return 2
  }

  // No WIP limit means no bound on how much agents could start — refuse to run unattended.
  const unlimited = [inProgress, ...review].filter((c) => c.wipLimit == null)
  if (unlimited.length > 0) {
    say({ run: false, reason: `no WIP limit on ${unlimited.map((c) => `"${c.name}"`).join(', ')}; set one before letting agents pull` })
    return 2
  }
  const room = inProgress.wipLimit - Number(inProgress.cardCount ?? 0)
  const full = fullColumns([inProgress, ...review])

  const listed = await callTool(url, env.GLACIER_API_KEY, 'list_cards', {
    ...base,
    column_id: ready.id,
    agent_allowed: true,
    limit: 100,
  })
  const eligible = eligibleCards(listed.cards ?? [])

  const result = {
    run: eligible.length > 0 && full.length === 0,
    eligible: eligible.map((c) => c.cardId),
    committedColumn: ready.name,
    inProgressColumn: inProgress.name,
    wipRoom: room,
    fullColumns: full.map((c) => c.name),
    reason: '',
  }
  if (eligible.length === 0) result.reason = `no cards agents can take now in "${ready.name}"`
  else if (full.length > 0) result.reason = `${eligible.length} agent-allowed card(s) waiting, but at the WIP limit: ${full.map((c) => `"${c.name}"`).join(', ')}`
  else result.reason = `${eligible.length} agent-allowed card(s) in "${ready.name}", room for ${room} in "${inProgress.name}"`

  say(result)
  return result.run ? 0 : 1
}

// Only run when executed directly, so the role resolution can be imported and tested.
if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`glacier pull precheck: ${err.message}`)
      process.exit(2)
    },
  )
}
