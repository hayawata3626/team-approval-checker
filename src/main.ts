import * as core from '@actions/core'
import * as github from '@actions/github'
import { Member, Review } from './types.js'

type Condition = {
  team: string
  minimumCount: number
}

export type TeamResult = {
  team: string
  minimumCount: number
  actualCount: number
  approvers: string[]
  passed: boolean
}

// Review states that replace a reviewer's previous decision. `COMMENTED`
// and `PENDING` reviews do not change whether a reviewer has approved.
const DECISIVE_REVIEW_STATES = new Set([
  'APPROVED',
  'CHANGES_REQUESTED',
  'DISMISSED'
])

/**
 * Parses and validates the `conditions` input.
 * @param input The raw `conditions` input.
 * @returns The validated conditions.
 */
export function parseConditions(input: string): Condition[] {
  const parsed: unknown = JSON.parse(input)

  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('`conditions` must be a non-empty JSON array.')
  }

  return parsed.map((value: unknown, index: number) => {
    const condition = value as Partial<Condition> | null
    if (
      typeof condition?.team !== 'string' ||
      condition.team === '' ||
      !Number.isInteger(condition.minimumCount) ||
      (condition.minimumCount as number) < 1
    ) {
      throw new Error(
        `\`conditions[${index}]\` must have a non-empty string \`team\` and an integer \`minimumCount\` of 1 or more.`
      )
    }
    return { team: condition.team, minimumCount: condition.minimumCount }
  }) as Condition[]
}

/**
 * Returns the logins of the reviewers whose latest decisive review is an
 * approval. Each reviewer is counted once, and a later request for changes
 * or a dismissal cancels an earlier approval.
 * @param reviews All reviews of the pull request.
 * @param headSha If given, approvals of other commits are not counted.
 * @returns The logins of the approvers.
 */
export function getApprovers(reviews: Review[], headSha?: string): Set<string> {
  const latestReviews = new Map<string, Review>()

  for (const review of [...reviews].sort((a, b) => a.id - b.id)) {
    if (review.user && DECISIVE_REVIEW_STATES.has(review.state)) {
      latestReviews.set(review.user.login, review)
    }
  }

  const approvers = new Set<string>()
  for (const [login, review] of latestReviews) {
    if (
      review.state === 'APPROVED' &&
      (headSha === undefined || review.commit_id === headSha)
    ) {
      approvers.add(login)
    }
  }
  return approvers
}

/**
 * Escapes the characters that have a special meaning in HTML.
 * @param text The text to escape.
 * @returns The escaped text.
 */
function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/**
 * Writes the result of each team as a table to the job summary.
 * @param results The result of each team.
 */
async function writeSummary(results: TeamResult[]): Promise<void> {
  await core.summary
    .addHeading('Team approvals', 2)
    .addTable([
      [
        { data: 'Team', header: true },
        { data: 'Required', header: true },
        { data: 'Approved', header: true },
        { data: 'Approvers', header: true },
        { data: 'Result', header: true }
      ],
      ...results.map(result => [
        escapeHtml(result.team),
        String(result.minimumCount),
        String(result.actualCount),
        result.approvers.length > 0 ? result.approvers.join(', ') : '-',
        result.passed ? 'Passed' : 'Failed'
      ])
    ])
    .write()
}

/**
 * The main function for the action.
 * @returns {Promise<void>} Resolves when the action is complete.
 */
export async function run(): Promise<void> {
  try {
    const conditions = parseConditions(core.getInput('conditions'))
    const owner: string = github.context.repo.owner
    const repo: string = github.context.repo.repo
    const pullNumber = github.context.payload.pull_request?.number
    const GITHUB_TOKEN: string = core.getInput('github-token')
    const ignoreStaleApprovals = core.getBooleanInput('ignore-stale-approvals')

    if (typeof pullNumber !== 'number') {
      core.setFailed('This action must run on a pull request event.')
      return
    }

    let headSha: string | undefined
    if (ignoreStaleApprovals) {
      headSha = github.context.payload.pull_request?.head?.sha
      if (typeof headSha !== 'string') {
        core.setFailed('Cannot get the head commit of the pull request.')
        return
      }
    }

    const octokit = github.getOctokit(GITHUB_TOKEN)

    const allReviews: Review[] = await octokit.paginate(
      octokit.rest.pulls.listReviews,
      { owner, repo, pull_number: pullNumber, per_page: 100 }
    )

    const approvers = getApprovers(allReviews, headSha)

    const results: TeamResult[] = await Promise.all(
      conditions.map(async c => {
        // Without reviews, no member can have approved.
        const members: Member[] =
          allReviews.length === 0
            ? []
            : await octokit.paginate(octokit.rest.teams.listMembersInOrg, {
                org: owner,
                team_slug: c.team,
                per_page: 100
              })
        const teamApprovers = members
          .map(member => member.login)
          .filter(login => approvers.has(login))
          .sort()

        return {
          team: c.team,
          minimumCount: c.minimumCount,
          actualCount: teamApprovers.length,
          approvers: teamApprovers,
          passed: teamApprovers.length >= c.minimumCount
        }
      })
    )

    const approved = results.every(result => result.passed)
    core.setOutput('approved', String(approved))
    core.setOutput('results', JSON.stringify(results))
    await writeSummary(results)

    if (allReviews.length === 0) {
      core.setFailed('There are no reviews for this pull request yet.')
    } else if (!approved) {
      core.setFailed(
        'The pull request is not approved based on the specified conditions.'
      )
    }
  } catch (error) {
    core.setFailed(error instanceof Error ? error.message : String(error))
  }
}
