// Run: node --test skills/glacier-sync/scripts/pull-precheck.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { eligibleCards, fullColumns, resolveColumns } from './pull-precheck.mjs'

const col = (name, columnType, position, wipLimit = null, cardCount = 0) => ({ id: name, name, columnType, position, wipLimit, cardCount })
const board = [
  col('Done', 'done', 4),
  col('Backlog', 'queue', 0),
  col('Ready', 'queue', 1, 5),
  col('In Progress', 'active', 2, 2, 1),
  col('In Review', 'waiting', 3, 2, 2),
]
const without = (...names) => board.filter((c) => !names.includes(c.name))

test('finds the committed queue, the active column and the review columns', () => {
  const { ready, inProgress, review } = resolveColumns(board)
  assert.deepEqual([ready.name, inProgress.name, review.map((c) => c.name)], ['Ready', 'In Progress', ['In Review']])
})

test('does not pull from a lone backlog, but accepts a lone committed queue', () => {
  assert.equal(resolveColumns(without('Ready')).ready, null)
  assert.equal(resolveColumns(without('Backlog')).ready.name, 'Ready')
})

test('ignores a queue after the active column, and refuses two active columns', () => {
  assert.equal(resolveColumns([...board, col('Later', 'queue', 9)]).ready.name, 'Ready')
  assert.equal(resolveColumns([...board, col('Testing', 'active', 9, 1)]).inProgress, null)
})

test('a full review column stops a pull even with room in progress', () => {
  const { inProgress, review } = resolveColumns(board)
  assert.deepEqual(fullColumns([inProgress, ...review]).map((c) => c.name), ['In Review'])
})

test('takes only cards that agents may pull and that are not waiting on a person', () => {
  const cards = [
    { cardId: 'A-1', agentAllowed: true, waitingOn: null },
    { cardId: 'A-2', agentAllowed: true, waitingOn: { userId: 'u', reason: 'Which plan?' } },
    { cardId: 'A-3', agentAllowed: false, waitingOn: null },
    { cardId: 'A-4', agentAllowed: true }, // server without waitingOn
    { cardId: 'A-5' },
  ]
  assert.deepEqual(eligibleCards(cards).map((c) => c.cardId), ['A-1', 'A-4'])
})
