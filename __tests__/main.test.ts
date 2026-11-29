import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import nock from 'nock'

const getInput = vi.fn<typeof import('@actions/core').getInput>()
const setFailed = vi.fn<typeof import('@actions/core').setFailed>()
const setOutput = vi.fn<typeof import('@actions/core').setOutput>()
const getBooleanInput = vi.fn<typeof import('@actions/core').getBooleanInput>()

const context = {
  repo: {
    owner: 'owner',
    repo: 'repo'
  },
  payload: {
    pull_request: {
      number: 1,
      head: { sha: 'head' }
    }
  } as { pull_request?: { number: number; head?: { sha: string } } }
}

// `@actions/github` sends requests with undici's own `fetch`, which nock does
// not intercept. Use the global `fetch` so that nock can mock the API.
const { getOctokit } = await import('@actions/github')
// Write the job summary to a temporary file with the real implementation.
const { summary } = await import('@actions/core')

vi.doMock('@actions/core', () => ({
  getInput,
  getBooleanInput,
  setFailed,
  setOutput,
  summary
}))
vi.doMock('@actions/github', () => ({
  context,
  getOctokit: (token: string) => getOctokit(token, { request: { fetch } })
}))

const { run, getApprovers, parseConditions } = await import('../src/main.js')

const NOT_APPROVED =
  'The pull request is not approved based on the specified conditions.'

// The commit of a review is the head of the pull request unless it is given.
type ReviewFixture = [state: string, login: string, commitId?: string]

function mockReviews(reviews: ReviewFixture[]): void {
  nock('https://api.github.com')
    .get('/repos/owner/repo/pulls/1/reviews')
    .query({ per_page: 100 })
    .reply(
      200,
      reviews.map(([state, login, commitId = 'head'], index) => ({
        id: index + 1,
        state,
        commit_id: commitId,
        user: { login }
      }))
    )
}

function mockTeam(team: string, logins: string[]): void {
  nock('https://api.github.com')
    .get(`/orgs/owner/teams/${team}/members`)
    .query({ per_page: 100 })
    .reply(
      200,
      logins.map(login => ({ login }))
    )
}

function mockInputs(conditions: string, ignoreStaleApprovals = false): void {
  getInput.mockImplementation(name =>
    name === 'conditions' ? conditions : 'GITHUB_TOKEN'
  )
  getBooleanInput.mockImplementation(
    name => name === 'ignore-stale-approvals' && ignoreStaleApprovals
  )
}

function outputs(): Record<string, unknown> {
  return Object.fromEntries(setOutput.mock.calls)
}

let summaryDir: string
let summaryFile: string

function readSummary(): string {
  return fs.readFileSync(summaryFile, 'utf-8')
}

beforeAll(() => {
  nock.disableNetConnect()
  summaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-'))
  summaryFile = path.join(summaryDir, 'step-summary.md')
  vi.stubEnv('GITHUB_STEP_SUMMARY', summaryFile)
})

beforeEach(() => {
  fs.writeFileSync(summaryFile, '')
})

afterEach(() => {
  nock.cleanAll()
  context.payload = { pull_request: { number: 1, head: { sha: 'head' } } }
})

afterAll(() => {
  nock.enableNetConnect()
  vi.unstubAllEnvs()
  fs.rmSync(summaryDir, { recursive: true, force: true })
})

describe('run function', () => {
  it('should not pass all conditions if there are not enough approved reviews', async () => {
    mockReviews([
      ['PENDING', 'user1'],
      ['PENDING', 'user2']
    ])
    mockTeam('team1', ['user1', 'user2'])
    mockTeam('team2', ['user3', 'user4'])
    mockInputs(
      '[{"team": "team1", "minimumCount": 1}, {"team": "team2", "minimumCount": 3}]'
    )

    await run()

    expect(setFailed).toHaveBeenCalledWith(NOT_APPROVED)
  })

  it('should pass all conditions if there are enough approved reviews', async () => {
    mockReviews([
      ['APPROVED', 'user1'],
      ['APPROVED', 'user2'],
      ['APPROVED', 'user3'],
      ['APPROVED', 'user4'],
      ['APPROVED', 'user5']
    ])
    mockTeam('team1', ['user1', 'user2'])
    mockTeam('team2', ['user3', 'user4', 'user5'])
    mockInputs(
      '[{"team": "team1", "minimumCount": 2}, {"team": "team2", "minimumCount": 3}]'
    )

    await run()

    expect(setFailed).not.toHaveBeenCalled()
  })

  it('should count each reviewer only once', async () => {
    mockReviews([
      ['APPROVED', 'user1'],
      ['APPROVED', 'user1'],
      ['APPROVED', 'user1']
    ])
    mockTeam('team1', ['user1', 'user2', 'user3'])
    mockInputs('[{"team": "team1", "minimumCount": 3}]')

    await run()

    expect(setFailed).toHaveBeenCalledWith(NOT_APPROVED)
  })

  it('should not count an approval that was followed by a request for changes', async () => {
    mockReviews([
      ['APPROVED', 'user1'],
      ['APPROVED', 'user2'],
      ['CHANGES_REQUESTED', 'user2']
    ])
    mockTeam('team1', ['user1', 'user2'])
    mockInputs('[{"team": "team1", "minimumCount": 2}]')

    await run()

    expect(setFailed).toHaveBeenCalledWith(NOT_APPROVED)
  })

  it('should count members on every page of the team', async () => {
    const firstPage = Array.from({ length: 100 }, (_, i) => ({
      login: `member${i}`
    }))
    mockReviews([['APPROVED', 'late-member']])
    nock('https://api.github.com')
      .get('/orgs/owner/teams/team1/members')
      .query({ per_page: 100 })
      .reply(200, firstPage, {
        Link: '<https://api.github.com/orgs/owner/teams/team1/members?per_page=100&page=2>; rel="next"'
      })
      .get('/orgs/owner/teams/team1/members')
      .query({ page: 2, per_page: 100 })
      .reply(200, [{ login: 'late-member' }])
    mockInputs('[{"team": "team1", "minimumCount": 1}]')

    await run()

    expect(setFailed).not.toHaveBeenCalled()
  })

  it('should set the outputs and write the job summary', async () => {
    mockReviews([
      ['APPROVED', 'user2'],
      ['APPROVED', 'user1'],
      ['APPROVED', 'outsider'],
      ['APPROVED', 'user3']
    ])
    mockTeam('team1', ['user1', 'user2', 'user9'])
    mockTeam('team2', ['user3', 'user4'])
    mockInputs(
      '[{"team": "team1", "minimumCount": 2}, {"team": "team2", "minimumCount": 2}]'
    )

    await run()

    expect(setFailed).toHaveBeenCalledWith(NOT_APPROVED)
    expect(outputs()).toEqual({
      approved: 'false',
      results: JSON.stringify([
        {
          team: 'team1',
          minimumCount: 2,
          actualCount: 2,
          approvers: ['user1', 'user2'],
          passed: true
        },
        {
          team: 'team2',
          minimumCount: 2,
          actualCount: 1,
          approvers: ['user3'],
          passed: false
        }
      ])
    })
    expect(readSummary()).toBe(
      '<h2>Team approvals</h2>\n' +
        '<table><tr><th>Team</th><th>Required</th><th>Approved</th><th>Approvers</th><th>Result</th></tr>' +
        '<tr><td>team1</td><td>2</td><td>2</td><td>user1, user2</td><td>Passed</td></tr>' +
        '<tr><td>team2</td><td>2</td><td>1</td><td>user3</td><td>Failed</td></tr></table>\n'
    )
  })

  it('should set approved to true when all conditions pass', async () => {
    mockReviews([['APPROVED', 'user1']])
    mockTeam('team1', ['user1'])
    mockInputs('[{"team": "team1", "minimumCount": 1}]')

    await run()

    expect(setFailed).not.toHaveBeenCalled()
    expect(outputs()).toMatchObject({ approved: 'true' })
  })

  it('should report zero approvals when there are no reviews', async () => {
    mockReviews([])
    mockInputs('[{"team": "<team1>", "minimumCount": 1}]')

    await run()

    expect(setFailed).toHaveBeenCalledWith(
      'There are no reviews for this pull request yet.'
    )
    expect(outputs()).toEqual({
      approved: 'false',
      results: JSON.stringify([
        {
          team: '<team1>',
          minimumCount: 1,
          actualCount: 0,
          approvers: [],
          passed: false
        }
      ])
    })
    expect(readSummary()).toContain(
      '<tr><td>&lt;team1&gt;</td><td>1</td><td>0</td><td>-</td><td>Failed</td></tr>'
    )
  })

  it('should count approvals of older commits by default', async () => {
    mockReviews([['APPROVED', 'user1', 'old']])
    mockTeam('team1', ['user1'])
    mockInputs('[{"team": "team1", "minimumCount": 1}]')

    await run()

    expect(setFailed).not.toHaveBeenCalled()
  })

  it('should not count approvals of older commits with ignore-stale-approvals', async () => {
    mockReviews([
      ['APPROVED', 'user1', 'old'],
      ['APPROVED', 'user2', 'old'],
      ['APPROVED', 'user2']
    ])
    mockTeam('team1', ['user1', 'user2'])
    mockInputs('[{"team": "team1", "minimumCount": 2}]', true)

    await run()

    expect(setFailed).toHaveBeenCalledWith(NOT_APPROVED)
    expect(JSON.parse(outputs().results as string)).toEqual([
      expect.objectContaining({ actualCount: 1, approvers: ['user2'] })
    ])
  })

  it('should fail with ignore-stale-approvals if the head commit is unknown', async () => {
    context.payload = { pull_request: { number: 1 } }
    mockInputs('[{"team": "team1", "minimumCount": 1}]', true)

    await run()

    expect(setFailed).toHaveBeenCalledWith(
      'Cannot get the head commit of the pull request.'
    )
  })

  it('should fail if conditions is an empty array', async () => {
    mockInputs('[]')

    await run()

    expect(setFailed).toHaveBeenCalledWith(
      '`conditions` must be a non-empty JSON array.'
    )
  })

  it('should fail if it does not run on a pull request', async () => {
    context.payload = {}
    mockInputs('[{"team": "team1", "minimumCount": 1}]')

    await run()

    expect(setFailed).toHaveBeenCalledWith(
      'This action must run on a pull request event.'
    )
  })

  it('should fail if the GitHub API returns an error', async () => {
    mockReviews([['APPROVED', 'user1']])
    nock('https://api.github.com')
      .get('/orgs/owner/teams/team1/members')
      .query(true)
      .reply(404, { message: 'Not Found' })
    mockInputs('[{"team": "team1", "minimumCount": 1}]')

    await run()

    expect(setFailed).toHaveBeenCalledWith(expect.stringContaining('Not Found'))
    expect(setOutput).not.toHaveBeenCalled()
  })
})

describe('getApprovers', () => {
  const review = (
    id: number,
    state: string,
    login: string | null,
    commitId = 'head'
  ): Parameters<typeof getApprovers>[0][number] => ({
    id,
    state,
    commit_id: commitId,
    user: login === null ? null : { login }
  })

  it('should use the latest decisive review of each reviewer', () => {
    const approvers = getApprovers([
      review(1, 'CHANGES_REQUESTED', 'user1'),
      review(2, 'APPROVED', 'user1'),
      review(3, 'APPROVED', 'user2'),
      review(4, 'DISMISSED', 'user2'),
      review(5, 'APPROVED', 'user3'),
      review(6, 'COMMENTED', 'user3'),
      review(7, 'APPROVED', null)
    ])

    expect([...approvers].sort()).toEqual(['user1', 'user3'])
  })

  it('should only count approvals of the head commit if it is given', () => {
    const approvers = getApprovers(
      [
        review(1, 'APPROVED', 'user1', 'old'),
        review(2, 'APPROVED', 'user2', 'old'),
        review(3, 'APPROVED', 'user2', 'head'),
        review(4, 'APPROVED', 'user3', 'head'),
        review(5, 'COMMENTED', 'user3', 'new')
      ],
      'head'
    )

    expect([...approvers].sort()).toEqual(['user2', 'user3'])
  })

  it('should not depend on the order of the API response', () => {
    const approvers = getApprovers([
      review(2, 'CHANGES_REQUESTED', 'user1'),
      review(1, 'APPROVED', 'user1')
    ])

    expect(approvers.size).toBe(0)
  })
})

describe('parseConditions', () => {
  it.each([
    ['{"team": "team1", "minimumCount": 1}'],
    ['[{"team": "", "minimumCount": 1}]'],
    ['[{"team": "team1"}]'],
    ['[{"team": "team1", "minimumCount": 0}]'],
    ['[{"team": "team1", "minimumCount": 1.5}]'],
    ['[{"team": "team1", "minimumCount": "2"}]'],
    ['[null]']
  ])('should reject %s', input => {
    expect(() => parseConditions(input)).toThrow()
  })

  it('should accept valid conditions', () => {
    expect(
      parseConditions('[{"team": "team1", "minimumCount": 2, "extra": true}]')
    ).toEqual([{ team: 'team1', minimumCount: 2 }])
  })
})
