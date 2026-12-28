#!/usr/bin/env node
// Delivery digest — a read-only report across Glacier boards, GitHub and Orca. No model involved.
//
// Usage:
//   node delivery-digest.mjs --projects <projects.md> --env <.env.local> [--out <dir>]
//                            [--notify] [--as-precheck] [--bot <orca bot name>]
//
//   --projects     Markdown table of followed repos, one row per board:
//                  | owner/repo | <workspace uuid> | <project uuid> | SLUG |
//                  Every org that appears in it is scanned for pull requests.
//   --env          File holding GLACIER_API_KEY (and optionally GLACIER_MCP_URL). The environment wins.
//   --out          Where digests are written (default ~/delivery-digest): <timestamp>.md, latest.md, state.json.
//   --notify       Show a macOS notification with the headline counts.
//   --as-precheck  Exit 1 after a successful digest, so an Orca automation that uses this script as its
//                  precheck is skipped and never starts an agent. Without it a successful run exits 0.
//   --bot          Also list that Orca bot's "Needs you" items.
//
// Exit 2 = could not build the digest (nothing written, state untouched).
// If Glacier cannot be read (no key, or the key is rejected) the digest is still written from GitHub and
// Orca, with a warning at the top.
//
// It reads only: Glacier list_columns / list_cards / get_card, `gh api graphql` searches, `orca … --json`.
// Card and pull request text is printed as data and never interpreted.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DEFAULT_URL = 'https://www.getglacier.ai/api/mcp'
const DAY = 86_400_000
const QUIET_DAYS = 2
const STALE_DAYS = 14
const LIST_CAP = 8
const EXTRA_PATH = ['/opt/homebrew/bin', '/usr/local/bin', '/Applications/Orca.app/Contents/Resources/bin']

// ── args ─────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = { flags: new Set() }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    if (['notify', 'as-precheck'].includes(key)) out.flags.add(key)
    else out[key] = argv[++i]
  }
  return out
}

function loadEnvFile(path) {
  if (!path || !existsSync(path)) return {}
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

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

export function parseProjects(markdown) {
  const rows = []
  const re = new RegExp(`^\\|\\s*([\\w.-]+/[\\w.-]+)\\s*\\|\\s*(${UUID})[^|]*\\|\\s*(${UUID})[^|]*\\|\\s*([A-Za-z0-9]+)\\s*\\|`, 'i')
  for (const line of markdown.split('\n')) {
    const m = line.match(re)
    if (m) rows.push({ repo: m[1], workspaceId: m[2], projectId: m[3], slug: m[4].toUpperCase() })
  }
  return rows
}

// ── helpers ──────────────────────────────────────────────────────────────────

function run(cmd, args, { timeout = 60_000 } = {}) {
  const env = { ...process.env, PATH: [process.env.PATH, ...EXTRA_PATH].filter(Boolean).join(':') }
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env, timeout, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} failed: ${(stderr || err.message).trim().split('\n')[0]}`))
      else resolve(stdout)
    })
  })
}

function makeGlacier(url, apiKey) {
  let id = 0
  return async function call(name, args) {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) throw new Error(`Glacier ${name}: HTTP ${res.status}`)
    const body = await res.json()
    if (body.error) throw new Error(`Glacier ${name}: ${body.error.message}`)
    const text = body.result?.content?.[0]?.text ?? ''
    if (body.result?.isError) throw new Error(`Glacier ${name}: ${text.slice(0, 200)}`)
    return JSON.parse(text)
  }
}

const daysSince = (iso, now) => Math.floor((now - new Date(iso).getTime()) / DAY)
const ago = (iso, now) => {
  const d = daysSince(iso, now)
  return d <= 0 ? 'today' : d === 1 ? '1 day' : `${d} days`
}
const clip = (s, n = 70) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const isReview = (c) => c.columnType === 'waiting' || /review/i.test(c.name)
const capped = (lines) =>
  lines.length > LIST_CAP ? [...lines.slice(0, LIST_CAP), `  - …and ${lines.length - LIST_CAP} more`] : lines

// ── GitHub ───────────────────────────────────────────────────────────────────

const PR_FIELDS = `
  number title url isDraft createdAt updatedAt mergedAt mergeable headRefName
  repository { nameWithOwner }
  reviews(first: 1) { totalCount }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`

export async function searchPrs(query) {
  const gql = `query($q: String!, $after: String) {
    search(query: $q, type: ISSUE, first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { ... on PullRequest { ${PR_FIELDS} } }
    }
  }`
  const out = []
  let after = null
  for (let page = 0; page < 10; page++) {
    const args = ['api', 'graphql', '-f', `query=${gql}`, '-f', `q=${query}`]
    if (after) args.push('-f', `after=${after}`)
    const data = JSON.parse(await run('gh', args)).data.search
    for (const n of data.nodes) {
      if (!n?.url) continue
      out.push({
        repo: n.repository.nameWithOwner,
        number: n.number,
        title: n.title,
        url: n.url,
        branch: n.headRefName ?? '',
        draft: n.isDraft,
        createdAt: n.createdAt,
        updatedAt: n.updatedAt,
        mergedAt: n.mergedAt,
        mergeable: n.mergeable,
        reviews: n.reviews?.totalCount ?? 0,
        checks: n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null,
      })
    }
    if (!data.pageInfo.hasNextPage) break
    after = data.pageInfo.endCursor
  }
  return out
}

// ── Glacier boards ───────────────────────────────────────────────────────────

export async function loadBoard(glacier, project) {
  const base = { workspace_id: project.workspaceId, project_id: project.projectId }
  const columns = await glacier('list_columns', base)
  const watched = columns.filter((c) => c.columnType === 'active' || c.columnType === 'waiting')
  const commit = columns.filter((c) => c.columnType === 'queue' && !/backlog/i.test(c.name))

  async function cardsIn(column, extra = {}) {
    const cards = []
    for (let offset = 0; offset < 1000; offset += 100) {
      const page = await glacier('list_cards', { ...base, column_id: column.id, limit: 100, offset, ...extra })
      cards.push(...(page.cards ?? []))
      if (!page.hasMore) break
    }
    return cards
  }

  const [watchedCards, readyCards] = await Promise.all([
    Promise.all(watched.map(async (c) => ({ column: c, cards: await cardsIn(c) }))),
    Promise.all(commit.map(async (c) => ({ column: c, cards: await cardsIn(c, { agent_allowed: true }) }))),
  ])
  return { ...project, columns, watchedCards, readyCards }
}

// ── Orca ─────────────────────────────────────────────────────────────────────

export async function loadOrca(botName) {
  const out = { working: [], needsYou: [], error: null }
  try {
    const ps = JSON.parse(await run('orca', ['worktree', 'ps', '--json'], { timeout: 20_000 }))
    for (const w of ps.result?.worktrees ?? []) {
      for (const a of w.agents ?? []) {
        if (a.state !== 'working') continue
        const what = a.taskTitle || a.conversationName || a.prompt || ''
        out.working.push(`${w.repo} (${w.displayName})${what ? `: ${clip(String(what).split('\n')[0], 80)}` : ''}`)
      }
    }
    if (botName) {
      const items = JSON.parse(await run('orca', ['bot', 'item', 'list', '--bot', botName, '--json'], { timeout: 20_000 }))
      for (const it of items.result?.items ?? []) {
        const state = String(it.status ?? it.state ?? it.column ?? '')
        if (/need/i.test(state)) out.needsYou.push(clip(String(it.title ?? it.name ?? it.id), 80))
      }
    }
  } catch (e) {
    out.error = e.message
  }
  return out
}

// ── digest ───────────────────────────────────────────────────────────────────

export function buildDigest({ projects, boards, openPrs, mergedPrs, orca, since, now, boardError = null }) {
  const bySlug = new Map(projects.map((p) => [p.slug, p]))
  const slugRe = projects.length ? new RegExp(`\\b(${projects.map((p) => p.slug).join('|')})-(\\d+)\\b`, 'i') : null
  const cardOf = (pr) => {
    const m = slugRe && (pr.title.match(slugRe) ?? pr.branch.match(slugRe))
    return m ? `${m[1].toUpperCase()}-${m[2]}` : null
  }
  const name = (repo) => repo.split('/')[1]
  const prLine = (pr, note) => {
    const card = cardOf(pr)
    return `- ${name(pr.repo)}${card ? `, ${card}` : ''}: [#${pr.number}](${pr.url}) ${clip(pr.title)}${note ? ` — ${note}` : ''}`
  }

  const live = openPrs.filter((p) => !p.draft)
  const failing = (p) => p.checks === 'FAILURE' || p.checks === 'ERROR'
  const stalePr = (p) => daysSince(p.updatedAt, now) >= STALE_DAYS

  // 1. Waiting on you
  const waiting = live
    .filter((p) => p.checks === 'SUCCESS' && p.mergeable === 'MERGEABLE' && p.reviews === 0 && !stalePr(p))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((p) => prLine(p, `open ${ago(p.createdAt, now)}`))
  for (const item of orca.needsYou) waiting.push(`- Orca, needs you: ${item}`)

  // 3. Needs attention
  const attention = []
  for (const p of live.filter((p) => !stalePr(p))) {
    if (p.mergeable === 'CONFLICTING') attention.push(prLine(p, 'merge conflict'))
    else if (failing(p)) attention.push(prLine(p, 'checks failed'))
  }

  const openCardRefs = new Map()
  for (const p of openPrs) {
    const c = cardOf(p)
    if (c) openCardRefs.set(c, p)
  }

  const ready = []
  const stale = []
  for (const board of boards) {
    const label = name(board.repo)
    const reviewCards = board.watchedCards.filter((w) => isReview(w.column)).flatMap((w) => w.cards)
    const reviewIds = new Set(reviewCards.map((c) => c.cardId))
    const colOf = new Map(board.watchedCards.flatMap((w) => w.cards.map((c) => [c.cardId, w.column.name])))

    // open PR whose card is not in a review column
    for (const [card, pr] of openCardRefs) {
      if (!card.startsWith(`${board.slug}-`) || pr.draft || reviewIds.has(card)) continue
      const where = colOf.get(card)
      attention.push(`- ${label}, ${card}: PR [#${pr.number}](${pr.url}) is open but the card is ${where ? `in ${where}` : 'not in an active or review column'}`)
    }
    // review card with no open PR
    const orphans = reviewCards.filter((c) => !openCardRefs.has(c.cardId) && daysSince(c.updatedAt, now) < STALE_DAYS)
    attention.push(...capped(orphans.map((c) => `- ${label}, ${c.cardId}: in review with no open PR — ${clip(c.title, 50)}`)))

    for (const { column, cards } of board.watchedCards) {
      if (column.wipLimit != null && cards.length > column.wipLimit) {
        attention.push(`- ${label}: ${column.name} holds ${cards.length} cards against a WIP limit of ${column.wipLimit}`)
      }
      if (isReview(column)) continue
      const quiet = cards
        .filter((c) => daysSince(c.updatedAt, now) >= QUIET_DAYS)
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
      attention.push(...capped(quiet.map((c) => `- ${label}, ${c.cardId}: in ${column.name}, no change for ${ago(c.updatedAt, now)} — ${clip(c.title, 50)}`)))
    }

    // 5. Ready for agents
    const allowed = board.readyCards.flatMap((r) => r.cards.filter((c) => c.agentAllowed === true).map((c) => ({ ...c, col: r.column.name })))
    if (allowed.length) {
      const room = board.watchedCards
        .filter((w) => !isReview(w.column) && w.column.wipLimit != null)
        .map((w) => `${w.column.name} ${w.cards.length}/${w.column.wipLimit}`)
      ready.push(`- ${label}: ${allowed.map((c) => `${c.cardId} (${c.col})`).join(', ')}. WIP: ${room.join(', ') || 'no limit set'}`)
    }

    const staleReview = reviewCards.filter((c) => daysSince(c.updatedAt, now) >= STALE_DAYS).length
    if (staleReview) stale.push([label, 'review card', staleReview])
  }

  // 4. Shipped
  const shipped = mergedPrs
    .sort((a, b) => (a.mergedAt ?? '').localeCompare(b.mergedAt ?? ''))
    .map((p) => prLine(p))

  // 6. Stale
  const stalePrCounts = new Map()
  for (const p of openPrs.filter(stalePr)) stalePrCounts.set(name(p.repo), (stalePrCounts.get(name(p.repo)) ?? 0) + 1)
  const staleByProject = new Map()
  for (const [label, n] of stalePrCounts) staleByProject.set(label, [`${n} PR${n > 1 ? 's' : ''}`])
  for (const [label, kind, n] of stale) {
    staleByProject.set(label, [...(staleByProject.get(label) ?? []), `${n} ${kind}${n > 1 ? 's' : ''}`])
  }
  const staleLines = [...staleByProject].sort().map(([label, parts]) => `- ${label}: ${parts.join(', ')}`)

  const sections = [
    ['Waiting on you', waiting],
    ['Agents working now', orca.working.map((w) => `- ${w}`)],
    ['Needs attention', attention],
    [`Shipped since ${since.toISOString().slice(0, 16).replace('T', ' ')} UTC`, shipped],
    ['Ready for agents', ready],
    [`Stale (no change in ${STALE_DAYS}+ days)`, staleLines],
  ].filter(([, lines]) => lines.length)

  const stamp = new Date(now).toISOString().slice(0, 16).replace('T', ' ')
  const body = sections.length
    ? sections.map(([title, lines]) => `## ${title}\n${lines.join('\n')}`).join('\n\n')
    : 'Nothing to report.'
  const notes = []
  const warning = boardError
    ? `> Glacier boards could not be read (${boardError}). This digest covers GitHub and Orca only: card checks, WIP and "Ready for agents" are missing.\n\n`
    : ''
  if (orca.error) notes.push(`Orca could not be read (${orca.error}), so agent activity is missing.`)
  notes.push(`"No change" is the card's last update, which is not always the day it entered the column.`)
  const text = `# Delivery digest — ${stamp} UTC\n\n${warning}${body}\n\n---\n${notes.join(' ')}\n`

  return {
    text,
    counts: { waiting: waiting.length, attention: attention.length, shipped: shipped.length, ready: ready.length },
    unknownSlugs: [...openCardRefs.keys()].filter((c) => !bySlug.has(c.split('-')[0])),
  }
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv.slice(2))
  // As a precheck this must never end in exit 0 or hang into Orca's own timeout: either could start an agent.
  if (args.flags.has('as-precheck')) {
    setTimeout(() => {
      console.error('delivery digest failed: gave up after 90s')
      process.exit(2)
    }, 90_000).unref()
  }
  if (!args.projects || !existsSync(args.projects)) throw new Error('--projects <file> is required and must exist')
  const env = { ...loadEnvFile(args.env), ...process.env }

  const projects = parseProjects(readFileSync(args.projects, 'utf8'))
  if (!projects.length) throw new Error(`no project rows found in ${args.projects}`)
  const orgs = [...new Set(projects.map((p) => p.repo.split('/')[0]))]

  const outDir = args.out ?? join(homedir(), 'delivery-digest')
  mkdirSync(outDir, { recursive: true })
  const statePath = join(outDir, 'state.json')
  const now = Date.now()
  let since = new Date(now - DAY)
  if (existsSync(statePath)) {
    const last = Date.parse(JSON.parse(readFileSync(statePath, 'utf8')).lastRunAt)
    if (!Number.isNaN(last)) since = new Date(last)
  }

  const orgQ = orgs.map((o) => `org:${o}`).join(' ')
  // A missing or rejected key costs the board half only: the GitHub and Orca half is still worth having.
  let boardError = env.GLACIER_API_KEY ? null : 'GLACIER_API_KEY not found'
  const glacier = makeGlacier(env.GLACIER_MCP_URL || DEFAULT_URL, env.GLACIER_API_KEY)
  const loadBoards = boardError
    ? Promise.resolve([])
    : Promise.all(projects.map((p) => loadBoard(glacier, p))).catch((e) => {
        boardError = e.message
        return []
      })
  const [openPrs, mergedPrs, boards, orca] = await Promise.all([
    searchPrs(`is:pr is:open archived:false ${orgQ}`),
    searchPrs(`is:pr is:merged ${orgQ} merged:>=${since.toISOString().slice(0, 19)}Z`),
    loadBoards,
    loadOrca(args.bot),
  ])

  const { text, counts } = buildDigest({ projects, boards, openPrs, mergedPrs, orca, since, now, boardError })

  const stamp = new Date(now).toISOString().slice(0, 16).replace(/[:T]/g, '-')
  writeFileSync(join(outDir, `${stamp}.md`), text)
  writeFileSync(join(outDir, 'latest.md'), text)
  writeFileSync(statePath, JSON.stringify({ lastRunAt: new Date(now).toISOString() }, null, 2))
  process.stdout.write(text)

  if (args.flags.has('notify')) {
    const summary = `${counts.waiting} waiting on you, ${counts.attention} need attention, ${counts.shipped} shipped${boardError ? ' (boards not read)' : ''}`
    const script = `display notification ${JSON.stringify(`${summary}. See ${join(outDir, 'latest.md')}`)} with title "Delivery digest"`
    await run('osascript', ['-e', script], { timeout: 10_000 }).catch(() => {})
  }
  process.exit(args.flags.has('as-precheck') ? 1 : 0)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(`delivery digest failed: ${e.message}`)
    process.exit(2)
  })
}
