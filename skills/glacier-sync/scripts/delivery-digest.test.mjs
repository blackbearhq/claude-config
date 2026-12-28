// Run: node --test skills/glacier-sync/scripts/delivery-digest.test.mjs
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildDigest, loadBoard, parseProjects } from './delivery-digest.mjs'

const SCRIPT = fileURLToPath(new URL('./delivery-digest.mjs', import.meta.url))
const WORKSPACE = '11111111-1111-1111-1111-111111111111'
const PROJECT = '22222222-2222-2222-2222-222222222222'
const PROJECTS_MD = `| Repo | Workspace | Project | Slug |
|---|---|---|---|
| acme/widgets | ${WORKSPACE} (Acme) | ${PROJECT} | wid |
`

const NOW = Date.parse('2026-01-20T12:00:00Z')
const daysAgo = (n) => new Date(NOW - n * 86_400_000).toISOString()

const project = { repo: 'acme/widgets', workspaceId: WORKSPACE, projectId: PROJECT, slug: 'WID' }
const col = (name, columnType, wipLimit = null) => ({ id: name, name, columnType, wipLimit })
const card = (n, days = 0, extra = {}) => ({ cardId: `WID-${n}`, title: `Card ${n}`, updatedAt: daysAgo(days), ...extra })
const pr = (number, extra = {}) => ({
  repo: 'acme/widgets',
  number,
  title: `PR ${number}`,
  url: `https://example.com/${number}`,
  branch: '',
  draft: false,
  createdAt: daysAgo(1),
  updatedAt: daysAgo(0),
  mergedAt: null,
  mergeable: 'MERGEABLE',
  reviews: 0,
  checks: 'SUCCESS',
  ...extra,
})
const board = ({ active = [], review = [], ready = [], wipLimit = 5 } = {}) => ({
  ...project,
  watchedCards: [
    { column: col('In Progress', 'active', wipLimit), cards: active },
    { column: col('In Review', 'waiting', 3), cards: review },
  ],
  readyCards: [{ column: col('Ready', 'queue', 5), cards: ready }],
})
const digest = (extra = {}) =>
  buildDigest({
    projects: [project],
    boards: [],
    openPrs: [],
    mergedPrs: [],
    orca: { working: [], needsYou: [], error: null },
    since: new Date(NOW - 86_400_000),
    now: NOW,
    ...extra,
  })
/** Lines of one section, or [] when the digest leaves the section out. */
const section = (text, title) => {
  const part = text.split('\n\n').find((p) => p.startsWith(`## ${title}`))
  return part ? part.split('\n').slice(1) : []
}

// ── projects table ───────────────────────────────────────────────────────────

test('reads project rows, ignoring the header, notes after an id and other text', () => {
  assert.deepEqual(parseProjects(`# Projects\n\n${PROJECTS_MD}\n| acme/no-board | - | - | - |\n`), [project])
})

// ── board loading ────────────────────────────────────────────────────────────

test('loads every page of active and review cards, and only allowed cards from committed queues', async () => {
  const columns = [col('Backlog', 'queue'), col('Ready', 'queue'), col('In Progress', 'active'), col('In Review', 'waiting'), col('Done', 'done')]
  const listed = []
  const glacier = async (name, args) => {
    assert.equal(args.workspace_id, WORKSPACE)
    if (name === 'list_columns') return columns
    listed.push([args.column_id, args.offset, args.agent_allowed])
    return { cards: [card(args.offset + 1)], hasMore: args.column_id === 'In Progress' && args.offset === 0 }
  }
  const loaded = await loadBoard(glacier, project)
  assert.deepEqual(listed.sort(), [
    ['In Progress', 0, undefined],
    ['In Progress', 100, undefined],
    ['In Review', 0, undefined],
    ['Ready', 0, true],
  ])
  assert.deepEqual(loaded.watchedCards[0].cards.map((c) => c.cardId), ['WID-1', 'WID-101'])
})

// ── digest ───────────────────────────────────────────────────────────────────

test('says so when there is nothing to report', () => {
  const { text } = digest()
  assert.match(text, /Nothing to report\./)
  assert.doesNotMatch(text, /^## /m)
})

test('waiting on you: only green, mergeable, unreviewed, recent PRs, oldest first', () => {
  const { text, counts } = digest({
    openPrs: [
      pr(1, { createdAt: daysAgo(1) }),
      pr(2, { createdAt: daysAgo(3), title: 'fix: thing (WID-7)' }),
      pr(3, { draft: true }),
      pr(4, { reviews: 1 }),
      pr(5, { checks: 'PENDING' }),
      pr(6, { mergeable: 'UNKNOWN' }),
      pr(7, { updatedAt: daysAgo(14) }),
    ],
    orca: { working: [], needsYou: ['Pick a name'], error: null },
  })
  assert.deepEqual(section(text, 'Waiting on you'), [
    '- widgets, WID-7: [#2](https://example.com/2) fix: thing (WID-7) — open 3 days',
    '- widgets: [#1](https://example.com/1) PR 1 — open 1 day',
    '- Orca, needs you: Pick a name',
  ])
  assert.equal(counts.waiting, 3)
})

test('needs attention: conflicts and failed checks, one line per PR, no drafts', () => {
  const { text } = digest({
    openPrs: [
      pr(1, { mergeable: 'CONFLICTING', checks: 'FAILURE' }),
      pr(2, { checks: 'ERROR' }),
      pr(3, { checks: 'FAILURE', draft: true }),
    ],
  })
  assert.deepEqual(section(text, 'Needs attention'), [
    '- widgets: [#1](https://example.com/1) PR 1 — merge conflict',
    '- widgets: [#2](https://example.com/2) PR 2 — checks failed',
  ])
})

test('needs attention: PRs and cards that disagree, matching the card by title or branch', () => {
  const { text } = digest({
    boards: [board({ active: [card(1)], review: [card(2), card(3)] })],
    openPrs: [pr(1, { title: 'feat (WID-1)' }), pr(2, { branch: 'feat/wid-2-thing' }), pr(4, { title: 'feat (WID-4)' })],
  })
  assert.deepEqual(section(text, 'Needs attention'), [
    '- widgets, WID-1: PR [#1](https://example.com/1) is open but the card is in In Progress',
    '- widgets, WID-4: PR [#4](https://example.com/4) is open but the card is not in an active or review column',
    '- widgets, WID-3: in review with no open PR — Card 3',
  ])
})

test('needs attention: a column over its WIP limit, and active cards with no change for 2 days', () => {
  const { text } = digest({ boards: [board({ wipLimit: 2, active: [card(1, 1), card(2, 2), card(3, 5)] })] })
  assert.deepEqual(section(text, 'Needs attention'), [
    '- widgets: In Progress holds 3 cards against a WIP limit of 2',
    '- widgets, WID-3: in In Progress, no change for 5 days — Card 3',
    '- widgets, WID-2: in In Progress, no change for 2 days — Card 2',
  ])
})

test('long lists are cut to 8 lines and say how many are left out', () => {
  const lines = section(digest({ boards: [board({ wipLimit: null, active: Array.from({ length: 11 }, (_, i) => card(i + 1, 3)) })] }).text, 'Needs attention')
  assert.equal(lines.length, 9)
  assert.equal(lines[8], '  - …and 3 more')
})

test('ready for agents: only cards whose agentAllowed is exactly true, with the WIP room', () => {
  const ready = [card(1, 0, { agentAllowed: true }), card(2, 0, { agentAllowed: false }), card(3)]
  assert.deepEqual(section(digest({ boards: [board({ active: [card(9)], ready })] }).text, 'Ready for agents'), [
    '- widgets: WID-1 (Ready). WIP: In Progress 1/5',
  ])
})

test('stale PRs and review cards are counted per project and not listed', () => {
  const { text } = digest({
    boards: [board({ review: [card(1, 20)] })],
    openPrs: [pr(1, { updatedAt: daysAgo(14) }), pr(2, { updatedAt: daysAgo(30), checks: 'FAILURE' })],
  })
  assert.deepEqual(section(text, 'Stale'), ['- widgets: 2 PRs, 1 review card'])
  assert.deepEqual(section(text, 'Needs attention'), [])
})

test('shipped PRs are listed in merge order', () => {
  const { text } = digest({ mergedPrs: [pr(2, { mergedAt: daysAgo(0) }), pr(1, { mergedAt: daysAgo(1) })] })
  assert.deepEqual(section(text, 'Shipped').map((l) => l.match(/#\d+/)[0]), ['#1', '#2'])
})

test('says which source could not be read', () => {
  const { text } = digest({ boardError: 'HTTP 401', orca: { working: [], needsYou: [], error: 'orca failed' } })
  assert.match(text, /Glacier boards could not be read \(HTTP 401\)/)
  assert.match(text, /Orca could not be read \(orca failed\)/)
})

// ── whole script, with stand-ins for gh, orca and Glacier ────────────────────

/** Runs the script in a temporary folder. `gh` is the stand-in's body; it logs its arguments. */
async function runScript(t, { flags = ['--as-precheck'], status = 200, projects = PROJECTS_MD, gh, state } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'digest-'))
  const bin = join(dir, 'bin')
  const out = join(dir, 'out')
  mkdirSync(bin)
  mkdirSync(out)
  const ghLog = join(dir, 'gh.log')
  const empty = JSON.stringify({ data: { search: { pageInfo: { hasNextPage: false }, nodes: [] } } })
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$@" >> '${ghLog}'\n${gh ?? `echo '${empty}'`}\n`, { mode: 0o755 })
  writeFileSync(join(bin, 'orca'), `#!/bin/sh\necho '{"result":{"worktrees":[],"items":[]}}'\n`, { mode: 0o755 })
  writeFileSync(join(dir, 'projects.md'), projects)
  if (state) writeFileSync(join(out, 'state.json'), state)

  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      const { name } = JSON.parse(body).params
      const data = name === 'list_columns' ? [col('Ready', 'queue', 5), col('In Progress', 'active', 5)] : { cards: [card(1, 0, { agentAllowed: true })], hasMore: false }
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ result: { content: [{ text: JSON.stringify(data) }] } }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  // The key comes from the env file, as in the real automation.
  writeFileSync(join(dir, '.env'), `GLACIER_API_KEY="test-key"\nGLACIER_MCP_URL=http://127.0.0.1:${server.address().port}\n`)

  const { GLACIER_API_KEY: _key, GLACIER_MCP_URL: _url, ...inherited } = process.env
  const child = spawn(process.execPath, [SCRIPT, '--projects', join(dir, 'projects.md'), '--env', join(dir, '.env'), '--out', out, ...flags], {
    env: { ...inherited, HOME: dir, PATH: [bin, process.env.PATH].join(delimiter) },
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => (stdout += chunk))
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const code = await new Promise((resolve) => child.on('close', resolve))
  const read = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null)
  return { code, stdout, stderr, latest: read(join(out, 'latest.md')), state: read(join(out, 'state.json')), ghArgs: read(ghLog) }
}

test('as a precheck, a good digest is saved and exits 1 so that no model starts', async (t) => {
  const r = await runScript(t)
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.latest, /WID-1 \(Ready\)/)
  assert.equal(r.stdout, r.latest)
  assert.ok(Date.parse(JSON.parse(r.state).lastRunAt))
})

test('on its own, a good digest exits 0', async (t) => {
  assert.equal((await runScript(t, { flags: [] })).code, 0)
})

test('looks for merged PRs since the last digest', async (t) => {
  const r = await runScript(t, { state: '{"lastRunAt":"2026-01-02T03:04:05.000Z"}' })
  assert.match(r.ghArgs, /is:merged org:acme merged:>=2026-01-02T03:04:05Z/)
})

test('a rejected key costs only the boards, and still exits 1', async (t) => {
  const r = await runScript(t, { status: 401 })
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.latest, /Glacier boards could not be read \(Glacier list_columns: HTTP 401\)/)
})

test('a failed GitHub read exits 2 and leaves the last run date alone', async (t) => {
  const state = '{"lastRunAt":"2026-01-02T03:04:05.000Z"}'
  const r = await runScript(t, { gh: 'echo "no network" >&2; exit 1', state })
  assert.equal(r.code, 2)
  assert.match(r.stderr, /delivery digest failed: gh failed: no network/)
  assert.equal(r.state, state)
  assert.equal(r.latest, null)
})

test('a projects file with no boards exits 2', async (t) => {
  const r = await runScript(t, { projects: '# Projects\n' })
  assert.equal(r.code, 2)
  assert.match(r.stderr, /no project rows found/)
})
