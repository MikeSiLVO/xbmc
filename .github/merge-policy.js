// Sets a "merge policy" commit status on pull requests to master from docs/design/process/merge-policy.md
const CONTEXT = 'merge policy'
const MINUTE = 60 * 1000
const LOCKS = /^(Don't merge|On hold|RFC|WIP)$/i
const SKIP_WAIT = 'Urgent'

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`

function ownerRules(text) {
  return text.split('\n').map(line => line.split('#')[0].trim().split(/\s+/))
    .filter(([pattern]) => pattern)
    .map(([pattern, ...owners]) => {
      const glob = pattern.replace(/^\//, '').replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\0/g, '.*')
      const start = pattern.replace(/\/$/, '').includes('/') ? '' : '(?:.*/)?'
      return { path: new RegExp(`^${start}${glob}${pattern.endsWith('/') ? '' : '(?:/|$)'}`),
        owners: owners.map(owner => owner.replace('@', '').toLowerCase()) }
    })
}

// An owner of a changed file, with no other changed file only others own
function ownsChange(login, files, rules) {
  const owned = files.map(file => rules.findLast(rule => rule.path.test(file))?.owners ?? [])
    .filter(owners => owners.length)
  return owned.length > 0 && owned.every(owners => owners.includes(login.toLowerCase()))
}

function judge(pr, now, day) {
  const tiers = pr.labels.filter(label => /^Tier: [A-D]$/.test(label))
  if (tiers.length !== 1) return ['failure', 'Needs exactly one tier label']
  const lock = pr.labels.find(label => LOCKS.test(label))
  if (lock) return ['failure', `Labeled ${lock}`]
  if (pr.objections) return ['failure', 'Has a change request from a team member']
  const tier = tiers[0].slice(-1)
  if (pr.labels.includes(SKIP_WAIT) && pr.approvals) return ['success', `Tier ${tier}, urgent, approved`]
  const open = (now - pr.opened) / day
  const wait = days => open < days
    ? `${plural(Math.ceil(days - open), 'day')} left` : ''
  const terms = {
    A: () => [],
    B: () => pr.approvals ? [] : [wait(pr.owner ? 2 : 7) && `approval or ${wait(pr.owner ? 2 : 7)}`],
    C: () => pr.approvals ? [wait(7)]
      : [pr.owner ? wait(14) && `approval or ${wait(14)}` : 'needs an approval', wait(7)],
    D: () => [pr.approvals < 2 && `needs ${plural(2 - pr.approvals, 'approval')}`, wait(14)],
  }
  const missing = terms[tier]().filter(Boolean)
  return missing.length ? ['pending', `Tier ${tier}: ${missing.join(', ')}`]
    : ['success', `Tier ${tier}: done waiting${tier === 'D' ? ', if its design is agreed' : ''}`]
}

const FIELDS = `number createdAt headRefOid author { login }
  labels(first: 50) { nodes { name } }
  latestOpinionatedReviews(first: 50, writersOnly: true) { nodes { state author { login } } }
  commits(last: 1) { nodes { commit { status { context(name: "${CONTEXT}") { state description } } } } }`

async function pullRequests(github, repo, number, base) {
  if (number) {
    const found = await github.graphql(`query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) { pullRequest(number: $number) { ${FIELDS} } } }`,
    { ...repo, number })
    return [found.repository.pullRequest]
  }
  const all = []
  for (let cursor = null, more = true; more;) {
    const page = (await github.graphql(`query($owner: String!, $repo: String!, $base: String!,
        $cursor: String) { repository(owner: $owner, name: $repo) {
      pullRequests(states: OPEN, baseRefName: $base, first: 50, after: $cursor) {
        pageInfo { hasNextPage endCursor } nodes { ${FIELDS} } } } }`,
    { ...repo, base, cursor })).repository.pullRequests
    all.push(...page.nodes)
    more = page.pageInfo.hasNextPage
    cursor = page.pageInfo.endCursor
  }
  return all
}

async function run({ github, context, core, base = 'master', day = 1440 * MINUTE }) {
  const repo = context.repo
  const number = context.payload.pull_request?.number
  let rules
  for (const node of await pullRequests(github, repo, number, base)) {
    const author = node.author?.login ?? 'ghost'
    const reviews = node.latestOpinionatedReviews.nodes.filter(r => r.author?.login !== author)
    const pr = { labels: node.labels.nodes.map(label => label.name), opened: Date.parse(node.createdAt),
      approvals: reviews.filter(r => r.state === 'APPROVED').length,
      objections: reviews.filter(r => r.state === 'CHANGES_REQUESTED').length, owner: false }
    if (!pr.approvals && pr.labels.some(label => /^Tier: [BC]$/.test(label))) {
      rules ??= ownerRules(Buffer.from((await github.rest.repos.getContent({ ...repo,
        path: '.github/CODEOWNERS', ref: base })).data.content, 'base64').toString())
      const files = await github.paginate(github.rest.pulls.listFiles,
        { ...repo, pull_number: node.number, per_page: 100 })
      pr.owner = ownsChange(author, files.map(file => file.filename), rules)
    }
    const [state, description] = judge(pr, Date.now(), day)
    const now = node.commits.nodes[0].commit.status?.context
    core.info(`#${node.number} ${state}: ${description}`)
    // GitHub takes at most 1,000 statuses a commit
    if (now?.state === state.toUpperCase() && now.description === description) continue
    await github.rest.repos.createCommitStatus({ ...repo, sha: node.headRefOid, state, description,
      context: CONTEXT })
  }
}

module.exports = { judge, ownerRules, ownsChange, run }
