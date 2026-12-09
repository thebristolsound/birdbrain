# Agent-run project management: assessment

**Date:** 2026-12-06

**Status:** Open. This assessment tests one proposed design against GitHub's documentation and
published experience. It changes nothing and proposes no implementation plan.

**Read at:** every external page cited below was read on 2026-12-06. GitHub changed this area
often in 2025 and 2026, so each claim about GitHub quotes the sentence it relies on.

**Vendor marking:** a source marked *(vendor)* is a company describing its own product. GitHub's
documentation and changelog are vendor sources too. This assessment treats them as authoritative
for what GitHub does and as promotion for whether to use it.

## Summary

The sources support the proposed design, and they confirm the belief that led the designer to
reject a Projects board. The workflow `GITHUB_TOKEN` cannot read or write a Projects v2 board, and
no workflow `permissions:` key or repository setting grants it. The account `thebristolsound` is a
user account, and GitHub documents that neither a fine-grained personal access token nor a GitHub
App token works on a user-owned project, so the only credential that can write the board is a
classic personal access token with the `project` scope. A Projects board is therefore viable for
this account only with one stored classic token, or with no token if the board needs nothing
beyond what Projects' built-in workflows and status sync do without an API call. Two features that
GitHub shipped in November 2026 change the comparison: issue types and issue fields reached
personal accounts on 2026-11-11, and issue statuses with repository boards entered public preview
on 2026-11-23. A repository board is a board view over the repository's issues, and
`GITHUB_TOKEN` with `issues: write` can set the status it groups by, so the maintainer can have a
board with no stored credential and no Projects board. Prior art favors a status page that a
program derives from the tracker over a board that someone maintains as the record. Published
experience with agent-run backlogs favors structured state over prose plans and keeps the human
in charge of priority, which supports the hand-picked queue.

## Design parts against the evidence

| Design part | Verdict | Deciding source |
| --- | --- | --- |
| 1. Roadmap as tracking issues with ordered sub-issues and native dependencies | Supported | [Sub-issues REST reference](https://docs.github.com/en/rest/issues/sub-issues) and [issue dependencies REST reference](https://docs.github.com/en/rest/issues/issue-dependencies): every write needs only "Issues" repository permission (write) |
| 2. One command, no model, computes "pick up here", "in flight", "next" and "drift" | Supported | [Renovate Dependency Dashboard](https://docs.renovatebot.com/key-concepts/dashboard/) *(vendor)* and [Rust project goals](https://goals.rust-lang.org/how_to/report_status.html) both derive status from tracker data with a program |
| 3. A workflow rewrites one pinned status issue using only `GITHUB_TOKEN` | Supported for the rewrite. No evidence for pinning by `GITHUB_TOKEN` | [Use GITHUB_TOKEN for authentication in workflows](https://docs.github.com/en/actions/tutorials/authenticate-with-github_token) shows `issues: write`; GitHub documents no permission for the `pinIssue` mutation |
| 4. Agents do the upkeep, drift section catches misses | Supported, with one limit | [OpenAI harness engineering](https://openai.com/index/harness-engineering/) *(vendor)* enforces freshness with linters; the `issues` workflow event has no activity type for sub-issue or dependency edits, so only the schedule catches those |
| Rejected alternative: Projects v2 board needs a stored credential | Confirmed | [Automating Projects using Actions](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/automating-projects-using-actions): "`GITHUB_TOKEN` is scoped to the repository level and cannot access projects." |
| Unconsidered alternative: repository board over issue statuses | Supported, in public preview | [About issue statuses](https://docs.github.com/en/issues/tracking-your-work-with-issues/learning-about-issues/about-issue-statuses): "workflows that use `GITHUB_TOKEN` with the `issues: write` permission" can choose statuses |

## (a) Projects v2 and tokens

### The account is a user account

`gh api users/thebristolsound` returned `"type": "User"` on 2026-12-06. Every answer below that
differs between user-owned and organization-owned projects takes the user-owned branch.

### `GITHUB_TOKEN` cannot read or write a Projects v2 board

GitHub states this in the page on automating projects:

> `GITHUB_TOKEN` is scoped to the repository level and cannot access projects. To access projects
> you can either create a GitHub App (recommended for organization projects) or a personal access
> token (recommended for user projects).

Source: [Automating Projects using Actions](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/automating-projects-using-actions).

GitHub's own agentic workflow project repeats it for both owner kinds and for reads as well as
writes: "the default `GITHUB_TOKEN` is repository-scoped and cannot access the Projects GraphQL
API for read or write operations", and "GitHub Projects (both user-owned and organization-owned)
sit outside that scope". Source:
[GitHub Agentic Workflows, Authentication (Projects)](https://github.github.com/gh-aw/reference/auth-projects/)
*(vendor)*.

The answer is the same for a user-owned project and an organization-owned project: `GITHUB_TOKEN`
reaches neither.

### No `permissions:` key or setting changes that

The workflow syntax reference lists every permission the `permissions:` key accepts: `actions`,
`artifact-metadata`, `attestations`, `checks`, `code-quality`, `contents`, `copilot-requests`,
`deployments`, `id-token`, `issues`, `discussions`, `packages`, `pages`, `pull-requests`,
`security-events`, `statuses` and `vulnerability-alerts`. Source:
[Workflow syntax, `permissions`](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#permissions).
The list has no projects entry of any kind. The `repository-projects` key that older workflows
used does not appear on the page as read on 2026-12-06. A search of the page text for
"repository-projects" and for "projects" returned no match.

The same automating-projects page tells GitHub App authors that the repository-level projects
permission is the wrong one: "You must give permission to read and write organization projects;
permission to read and write repository projects will not be sufficient."

Not verified: whether an organization-level or account-level setting exists that widens
`GITHUB_TOKEN`. The documentation pages above name none, and the two statements quoted say the
token "cannot access projects" without qualification. The assessment found no page that
describes such a setting.

Not verified: whether `GITHUB_TOKEN` can read a *public* user-owned project. An unauthenticated
`GET /users/thebristolsound/projectsV2` returned HTTP 200 with an empty list on 2026-12-06, which
shows that the endpoint answers without a token but not what a workflow token would see. The
`gh` token on this machine has no `read:project` scope, so the assessment could not list the
account's projects.

### Credentials that can reach a Projects v2 board

| Credential | Organization-owned project | User-owned project | Smallest scope | Cost to operate |
| --- | --- | --- | --- | --- |
| Workflow `GITHUB_TOKEN` | No | No | Not applicable | None |
| Classic personal access token | Yes | Yes | `read:project` to read, `project` to write | Stored as a repository secret. Expiry is optional. The scope covers every project the token's owner can reach, not one board |
| Fine-grained personal access token | Yes | **No** | "Projects" organization permission, read or write | Stored as a secret. Expiry from 1 to 366 days, or none |
| GitHub App installation token | Yes | **No** | "Projects" organization permission | App private key stored as a secret. Each installation token expires after 1 hour and the workflow mints a new one per run |
| GitHub App user access token | Yes | **No** | Same as above | Needs a user authorization flow |

Sources for each row:

- **Classic token scopes.** "replace `TOKEN` with a token that has the `read:project` scope (for
  queries) or `project` scope (for queries and mutations). The token can be a personal access
  token (classic) for a user or an installation access token for a GitHub App."
  [Using the API to manage Projects](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/using-the-api-to-manage-projects).
- **Fine-grained tokens and user-owned projects.** GitHub lists this among the limitations of
  fine-grained tokens: "Using fine-grained personal access token to access Projects owned by a
  user account."
  [Managing your personal access tokens](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#fine-grained-personal-access-tokens-limitations).
- **Apps and user-owned projects.** The REST reference says of every user-owned project endpoint,
  for example "Add item to user owned project" and "Update project item for user": "This endpoint
  does not work with GitHub App user access tokens, GitHub App installation access tokens, or
  fine-grained personal access tokens." The organization-owned endpoints on the same page say
  they work with all three and need "\"Projects\" organization permissions (write)".
  [REST API endpoints for Project items](https://docs.github.com/en/rest/projects/items).
  The two permission tables agree: both list only `/orgs/{org}/projectsV2/...` endpoints under
  "Organization permissions for Projects" and list no `/users/{username}/projectsV2/...`
  endpoint under any permission.
  [Permissions required for fine-grained personal access tokens](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens),
  [Permissions required for GitHub Apps](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps).
- **GitHub's own recommendation for user-owned boards.** "Use a classic PAT with the following
  scopes: `project`, `repo` (required if the project contains items from private repositories)".
  [GitHub Agentic Workflows, Authentication (Projects)](https://github.github.com/gh-aw/reference/auth-projects/)
  *(vendor)*. The repository is public, so `repo` is not needed for this board.
- **Expiry.** "GitHub automatically removes personal access tokens that haven't been used in a
  year." The same page allows a classic token with no expiration and recommends setting one.
  [Managing your personal access tokens](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens).
  "The installation access token will expire after 1 hour."
  [Generating an installation access token for a GitHub App](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app).

For this account the table reduces to one row. A workflow that writes a user-owned board needs a
classic personal access token with the `project` scope, stored as a repository secret. The token
must belong to an account that can edit the project: the owner, or a collaborator, because
"Admins of user-level projects can invite individual collaborators and manage their access."
[Managing access to your projects](https://docs.github.com/en/issues/planning-and-tracking-with-projects/managing-your-project/managing-access-to-your-projects).
The repository's workflows already read two machine-account tokens from secrets
(`BIRDBRAIN_AGENT_GH_TOKEN` and `BIRDBRAIN_AGENT_GH_TOKEN_B` in `.github/workflows/`). Not
verified: what kind of token those are and what scopes they hold. If one is a classic token of a
machine account, adding the `project` scope and inviting that account to the project would avoid
a new credential, at the price of widening an existing one.

Moving the project to an organization would open the fine-grained and App rows. That means
moving the repository too if status sync matters, because "The project must be owned by the same
organization or personal account as the issue's repository."
[About issue statuses](https://docs.github.com/en/issues/tracking-your-work-with-issues/learning-about-issues/about-issue-statuses).

### What Projects does with no token

Projects runs these inside GitHub, with no API call and no credential:

- **Item closed and pull request merged.** "When your project initializes, two workflows are
  enabled by default: When issues or pull requests in your project are closed, their status is
  set to **Done**, and when pull requests in your project are merged, their status is set to
  **Done**."
  [Using the built-in automations](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/using-the-built-in-automations).
- **Auto-add.** A filter on one repository adds matching issues and pull requests. The limits
  are 1 auto-add workflow on GitHub Free, 5 on Pro and Team, and 20 on Enterprise. The filter
  accepts only `is`, `label`, `reason`, `assignee` and `no`. "When you enable the auto-add
  workflow, existing items matching your criteria will not be added."
  [Adding items automatically](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/adding-items-automatically).
  Not verified: which plan the account is on. The public API returned no plan field.
- **Auto-archive.** A filter on `is`, `reason` and `updated` archives items.
  [Archiving items automatically](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/archiving-items-automatically).
- **Field mirroring.** "Projects automatically stay up to date with GitHub data, such as
  assignees, milestones, and labels."
  [Best practices for Projects](https://docs.github.com/en/issues/planning-and-tracking-with-projects/learning-about-projects/best-practices-for-projects).
- **Status sync (public preview).** With sync turned on, "When an issue's status changes, its
  item moves to the project's **Status** option with the same name." Sync is off by default.
  [About issue statuses](https://docs.github.com/en/issues/tracking-your-work-with-issues/learning-about-issues/about-issue-statuses).
- **Sub-issue inheritance.** "Sub-issues now inherit the Project and Milestone of their parent
  issue by default."
  [GitHub changelog, 2025-09-11](https://github.blog/changelog/2025-09-11-a-rest-api-for-github-projects-sub-issues-improvements-and-more/).

Together these cover membership (auto-add by the `queued` label, for example), the Status column
(sync from issue status), closing, and labels. What still needs the classic token: setting a
custom project field, ordering items on the board (`updateProjectV2ItemPosition`), adding the
existing 215 issues in bulk by API, and any read of the board by a workflow. The proposed command
reads issues, not the board, so it needs no project read.

### The same data without Projects

GitHub now carries most of what a board would hold on the issue itself, where
`GITHUB_TOKEN` reaches it.

- **Issue types.** "Issue types and issue fields are now generally available on repositories
  owned by personal accounts."
  [GitHub changelog, 2026-11-11](https://github.blog/changelog/2026-11-11-issue-types-and-fields-are-available-for-personal-accounts).
  The repository has Task, Bug and Feature enabled (GraphQL `issueTypes`, read 2026-12-06).
- **Issue fields.** "You can customize them and create up to 25 issue fields, with support for
  text, number, date, single-select, and multi-select fields." The defaults are Priority,
  Effort, Start date and Target date. Source: the 2026-11-11 changelog above. The
  [Managing issue fields](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/managing-issue-fields-in-your-organization)
  page lists four types and omits multi-select.
  Setting a value needs "Issues" or "Pull requests" repository permission (write) and works with
  GitHub App installation tokens, which is the family `GITHUB_TOKEN` belongs to.
  [REST API endpoints for issue field values](https://docs.github.com/en/rest/issues/issue-field-values).
  Defining a field is an account setting. Not verified: whether `GITHUB_TOKEN` can define fields
  on a user account. The design does not need it to.
- **Issue statuses (public preview).** Backlog, Todo, In progress, In review, Done, Not planned
  and Duplicate. GitHub moves an issue forward by itself when someone links a draft pull request
  (In progress), marks it ready for review (In review), or assigns an agent (In progress).
  "GitHub Apps with write access for the \"Issues\" repository permission can also choose
  statuses, including workflows that use `GITHUB_TOKEN` with the `issues: write` permission."
  [About issue statuses](https://docs.github.com/en/issues/tracking-your-work-with-issues/learning-about-issues/about-issue-statuses).
  The repository already has statuses: the REST read of the roadmap issue returned
  `"status": {"name": "Backlog", "category": "backlog"}` on 2026-12-06.
- **Repository boards (public preview).** "Repository saved views now support a board layout,
  providing a quick way to see how work is progressing and update issues without leaving the
  repository." The maintainer groups by status and can configure "columns, swimlanes, visible
  fields, and sorting".
  [GitHub changelog, 2026-11-23](https://github.blog/changelog/2026-11-23-issue-statuses-and-repository-boards-are-in-public-preview).
- **Milestones.** The repository has none (GraphQL `milestones.totalCount` is 0). Milestones are
  writable with `issues: write`. They give one grouping and a progress bar and no order.

A repository board is a saved view over issues. Nothing writes to it. Its content is whatever
the issues say, so it cannot go stale independently of the issues, and every write that moves a
card is an issue write that `GITHUB_TOKEN` can make. The limit is that both issue statuses and
repository boards are "in public preview and subject to change".

## (b) Issue structure

| Feature | State | Limits | API | `GITHUB_TOKEN` with `issues: write` |
| --- | --- | --- | --- | --- |
| Sub-issues | Documented with no preview notice | 100 per parent, eight levels | REST `.../sub_issues`, GraphQL `addSubIssue`, `gh issue create --parent` | Yes |
| Sub-issue order | Same | Not applicable | REST `PATCH .../sub_issues/priority` with `after_id` or `before_id`; GraphQL `reprioritizeSubIssue` | Yes |
| Dependencies | Generally available since 2025-08-21 | 50 per relationship type | REST `.../dependencies/blocked_by` and `.../blocking`, GraphQL `addBlockedBy`, `gh issue edit --add-blocked-by` | Yes |
| Issue types | Generally available on personal accounts since 2026-11-11 | 25 types | GraphQL `updateIssueIssueType`; `type` on the REST issue | Not verified for setting a type; see below |
| Pinned issues | Long-standing | 3 per repository | GraphQL `pinIssue` and `unpinIssue` | Not verified |

Sources and detail:

- **Sub-issue limits.** "You can add up to 100 sub-issues per parent issue and create up to eight
  levels of nested sub-issues."
  [Adding sub-issues](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/adding-sub-issues).
- **Sub-issue writes.** "Add sub-issue", "Remove sub-issue" and "Reprioritize sub-issue" each
  say: "This endpoint works with the following fine-grained token types: GitHub App user access
  tokens, GitHub App installation access tokens, Fine-grained personal access tokens" and need
  "\"Issues\" repository permissions (write)".
  [REST API endpoints for sub-issues](https://docs.github.com/en/rest/issues/sub-issues).
  `GITHUB_TOKEN` is a GitHub App installation token, so `issues: write` covers these.
- **Progress on the parent.** The REST issue carries `sub_issues_summary`. The roadmap issue
  returned `{"total": 2, "completed": 2, "percent_completed": 100}` on 2026-12-06, so the roadmap
  already has two sub-issues, both closed. "Parent issues and sub-issue progress is also
  available in your projects."
- **Dependencies.** "Dependencies on issues are now generally available!" and "You can link up
  to 50 issues for each relationship type."
  [GitHub changelog, 2025-08-21](https://github.blog/changelog/2025-08-21-dependencies-on-issues/).
  The add and remove endpoints need "\"Issues\" repository permissions (write)".
  [REST API endpoints for issue dependencies](https://docs.github.com/en/rest/issues/issue-dependencies).
  The REST issue carries `issue_dependencies_summary` with `blocked_by`, `total_blocked_by`,
  `blocking` and `total_blocking`. Search supports `is:blocked`, `is:blocking`, `blocked-by:`
  and `blocking:`. The repository's own `docs/agents/issue-tracker.md` already uses these
  endpoints for its wayfinding operations.
- **Issue types.** "You can use issue types to classify and manage different types of issues
  across your organization and user-owned repositories."
  [Managing issue types](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/managing-issue-types-in-an-organization).
  Not verified: the permission needed to set a type on an issue. The assessment did not find
  the per-endpoint token statement for the `type` parameter. The issue-statuses page implies that
  type and status permissions differ: "People with a custom role that inherits the Read role
  can't choose statuses, even if the role can set issue types."
- **Pinned issues.** "You can pin up to three important issues above the issues list in your
  repository."
  [Pinning an issue to your repository](https://docs.github.com/en/issues/tracking-your-work-with-issues/administering-issues/pinning-an-issue-to-your-repository).
  The GraphQL schema has `pinIssue` ("Pin an issue to a repository") and `unpinIssue`, read by
  introspection on 2026-12-06. The repository has no pinned issue today. Not verified: whether
  `GITHUB_TOKEN` may call `pinIssue`. GitHub documents no permission for it, and one web search
  for a report either way found none. Pinning happens once, so the maintainer can pin by hand
  and the workflow never needs to.

Two workflow facts bear on part 3 of the design:

- **A rewrite by `GITHUB_TOKEN` does not retrigger the workflow.** "When you use the
  repository's `GITHUB_TOKEN` to perform tasks, events triggered by the `GITHUB_TOKEN` will not
  create a new workflow run", with exceptions for `workflow_dispatch`, `repository_dispatch` and
  some `pull_request` types.
  [Triggering a workflow](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow).
  The status issue's own edit event therefore cannot loop.
- **The `issues` event has no activity type for structure changes.** The documented types are
  `opened`, `edited`, `deleted`, `transferred`, `pinned`, `unpinned`, `closed`, `reopened`,
  `assigned`, `unassigned`, `labeled`, `unlabeled`, `locked`, `unlocked`, `milestoned`,
  `demilestoned`, `typed`, `untyped`, `field_added`, `field_removed` and `status_changed`.
  [Events that trigger workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#issues).
  The list has no type for adding a sub-issue, reordering sub-issues, or adding a dependency.
  A reordered roadmap reaches the status issue at the next scheduled run, not on an event.
  GitHub also warns that "Workflows that use the `issues` event without `types` also run for
  `status_changed`", so the workflow must list its types.

## (c) Prior art for a machine-maintained status or roadmap

### Renovate Dependency Dashboard

Renovate *(vendor: Mend)* creates one issue per repository and rewrites it on each run: "This
issue has a \"dashboard\" where you can get an overview of the status of all updates."
[Dependency Dashboard](https://docs.renovatebot.com/key-concepts/dashboard/).
The issue is a derived view. Renovate computes it from repository state and the open pull
requests, and the only input it reads back is a ticked checkbox.

What worked: one address, no board, no credential beyond what the bot already has, and a human
control channel inside the same issue.

What failed:

- **Attention.** Renovate's own documentation warns against routing every decision through the
  dashboard: "When you require prior approval, you need to check the dashboard issue regularly to
  check for important updates. You will probably forget to check often enough, and out of sight
  means out of mind!"
- **Size.** A Renovate user reports that on large monorepos "we're often getting to the point
  where our Dependency Dashboard is truncated by GitHub's limits, resulting in
  most-but-not-all of the data being available."
  [Jamie Tanna, 2025-05-30](https://www.jvt.me/posts/2025/05/30/renovate-dependency-dashboardless/).
  Not verified: the exact limit. A search result names a Renovate fix for a GitHub error reading
  "maximum is 65536 characters", but the assessment did not read that commit or a GitHub
  documentation page that states the number.

The lesson for a status issue over 215 open issues is to print counts and the head of each list,
never the whole backlog.

### `github/roadmap`

GitHub's public roadmap keeps the record in issues and labels and shows it through a Projects
board: "Every item on the roadmap is an issue, with a label that indicates each of the
following", and "Once a feature is delivered, the **shipped** label will be applied to the
roadmap issue and the issue will be closed with a comment linking to the relevant Changelog
post." [github/roadmap README](https://github.com/github/roadmap) *(vendor)*.
The repository is still in use: its newest issue was created on 2026-12-02 and it had 231 open
issues on 2026-12-06 (`gh api repos/github/roadmap`). The board is a view. The labels and the
open or closed state carry the facts. Not verified: who or what applies the labels.

### Kubernetes enhancements tracking

Kubernetes tracks each enhancement as an issue and shows a release's set on a Projects board:
"As of the 1.26 release, enhancements from this repo are visualized in the Enhancements Tracking
Boards." Before 1.26 the project used spreadsheets.
[kubernetes/enhancements README](https://github.com/kubernetes/enhancements/blob/master/README.md).

Here the board is the record for release status: "This view is used source of truth for tracking
the status of enhancements included in a given release." The fields that carry that status
(Stage, Status, PRR Status, Enhancements Contact, Note) are project fields that people set.
[Enhancements Lead Handbook](https://github.com/kubernetes/sig-release/blob/master/release-team/role-handbooks/enhancements/README.md).

What it costs: the handbook states the lead's time as "Beginning of the cycle through
enhancement freeze: ~8-15 hours a week" and "Week of enhancements freeze: 20+ hours", plus
shadows at 10 to 15 hours a week, and it has a section on "Handling Unresponsive Enhancement
Owners". A board held as the record works there because a staffed team keeps it. That is the
cost the maintainer wants to remove.

### Rust project goals

Rust creates one tracking issue per goal with a tool and derives progress from the tracker:
"Every accepted project goal has an associated tracking issue. These are created automatically
by the project-goals admin tool." Progress comes from structure, not from a hand-set field:
"The tool will count the number of checkboxes and use that to reflect progress", or for larger
goals, "The tool will conduct the search and count the number of open vs closed issues."
[Report status on active goal](https://goals.rust-lang.org/how_to/report_status.html).

What worked: the counting. What needed people: the narrative updates. The program manager
describes sending "a couple requests for goal updates" by hand, and finding and filing a bug in
the bot that pings goal owners along the way.
[Program management update, July 2025](https://blog.rust-lang.org/inside-rust/2025/08/05/program-management-update-2025-07/).
A derived number stayed current. A sentence someone had to write went stale until chased.

### Generated tracking-issue bots and solo maintainers

The Renovate dashboard and the Rust goals tool are the two generated tracking issues the
assessment read in primary sources. Not verified: other generated tracking-issue bots. The
assessment ran no search for them beyond these.

One solo practitioner's account was read. A one-person company reports 1,003 merged pull
requests in four months with two agent instances and states where the limit sits: "I review
every PR", and "The bottleneck is my judgment, not my typing speed."
[Jeff Reese, DEV Community](https://dev.to/jeffreese/i-merged-1003-pull-requests-in-four-months-here-is-the-git-log-5g5m).
The post is self-reported and describes the author's own tools. It does not say where the
backlog lives. Not verified: any solo maintainer's published account of a backlog run from
sub-issues and a generated status issue. One web search for such a write-up returned short
posts and tool announcements, none of which the assessment relied on.

## (d) Agent-operated backlogs, 2025 and 2026

### Anthropic: structured state that the agent may change in one place

Anthropic *(vendor)* describes the failure a status surface must prevent: "each new session
begins with no memory of what came before", and without a record "a later agent instance would
look around, see that progress had been made, and declare the job done."

Their fix is a structured list with one writable field: "We prompt coding agents to edit this
file only by changing the status of a passes field", and "After some experimentation, we landed
on using JSON for this, as the model is less likely to inappropriately change or overwrite JSON
files compared to Markdown files." Each session starts by reading state and taking the top item:
"Read the features list file and choose the highest-priority feature that's not yet done to work
on."
[Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents).

This supports part 1. Sub-issues and dependencies are structure that an agent changes through
narrow API calls (close, reorder, add an edge). The prose roadmap body is the Markdown case that
Anthropic found agents overwrite. It also supports a caution on part 4: Anthropic observed
"Claude's tendency to mark a feature as complete without proper testing", so a closed issue is
weaker evidence than a merged pull request, and the drift check should compare the two.

On multi-agent runs Anthropic adds: "Agents are stateful and errors compound", and "We combine
the adaptability of AI agents built on Claude with deterministic safeguards like retry logic and
regular checkpoints."
[How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system).
A command that calls no model is a deterministic safeguard of that kind.

### OpenAI: the record lives where the agent can read it, and a machine checks it

OpenAI *(vendor)* kept plans in the repository: "Active plans, completed plans, and known
technical debt are all versioned and co-located, allowing agents to operate without relying on
external context." Their stated reason: "From the agent's point of view, anything it can't
access in-context while running effectively doesn't exist."

They describe how unverifiable prose fails: "It rots instantly. A monolithic manual turns into a
graveyard of stale rules", and "A single blob doesn't lend itself to mechanical checks
(coverage, freshness, ownership, cross-links), so drift is inevitable." Their answer is
enforcement by program: "Dedicated linters and CI jobs validate that the knowledge base is up to
date, cross-linked, and structured correctly."
[Harness engineering](https://openai.com/index/harness-engineering/).

This cuts two ways. It contradicts this repository's choice of issues over files for plans
(ADR-0065), since OpenAI chose files. It supports the design's drift section directly: a status
that a program can check is the only kind OpenAI found stayed true. The repository's agents
reach issues through `gh`, so issues are "in-context" for them in OpenAI's sense.

### Steve Yegge's beads: a dependency graph and a computed ready list

Beads *(vendor: the project describing itself)* states its premise in one sentence: "It replaces
messy markdown plans with a dependency-aware graph, allowing agents to handle long-horizon tasks
without losing context." Its loop is create, link dependencies, then ask the tool for
"`bd ready` claimable work", and its instructions to agents include "Do not use markdown TODO
lists for task tracking."
[beads README](https://github.com/steveyegge/beads).

Beads computes "ready" from the graph with no model, which is the same move as the design's
"next" section over GitHub's native `blocked_by`. Not verified: the claims in Yegge's
introduction post, including the count of decayed plan files that a search result attributes to
it. Medium refused the automated fetch.

### Linear: the agent works the tracker natively, a human stays accountable

Linear *(vendor)* publishes two principles that apply. "An agent should inhabit the platform
natively": "agents should be able to work through existing UI patterns and standard actions of
the platform they operate in." And "An agent cannot be held accountable": "An agent can carry
out tasks, but the final responsibility should always remain with a human."
[Agent Interaction Guidelines](https://linear.app/developers/aig).

The first supports agents doing upkeep through ordinary issue operations rather than a side
file. The second supports keeping priority with the maintainer.

### GitHub: status the platform sets by itself

GitHub *(vendor)* now moves issue status from events an agent already produces: "Assigning an
agent to an issue moves it to In progress" and "Linking an open pull request to an issue moves
the issue to In review."
[GitHub changelog, 2026-11-23](https://github.blog/changelog/2026-11-23-issue-statuses-and-repository-boards-are-in-public-preview).
The changelog states the purpose as giving "your team and agents shared context about what's in
flight and what to work on next". Upkeep that the platform performs is upkeep no agent can
forget, which shrinks what part 4 has to cover.

GitHub's mission control post frames the human's job as intervention on drift: "stepping in when
logs show drift, tests fail, or scope creeps."
[How to orchestrate agents using mission control](https://github.blog/ai-and-ml/github-copilot/how-to-orchestrate-agents-using-mission-control/).
Mission control shows agent sessions, not roadmap position, so it does not replace the status
issue.

### Cognition and Factory

Cognition *(vendor)* argues that agents acting on partial context conflict: "Actions carry
implicit decisions, and conflicting decisions carry bad results", and advises that "every action
is informed by the context of all relevant decisions made by other parts of the system."
[Don't Build Multi-Agents](https://cognition.ai/blog/dont-build-multi-agents).
The post is about agent architecture, not backlogs. Its bearing here is by analogy: one shared
record that every agent reads before acting.

Factory *(vendor)* describes intake as a stage where outside signals "are triaged into planned
changes" before execution.
[Software factory architecture](https://factory.ai/articles/what-is-a-software-factory-architecture).
Not verified: any Factory statement on where backlog state should live. The page read does not
address it.

### The repository's own record

The strongest evidence on automatic intake is local. ADR-0028 records that when "the frontier
was \"the oldest `ready-for-agent` issue\"", "each merged PR retired about one issue and filed
about 3.6", and "the maintainer's own merge rate fell from 49 PRs in W34 to 9 in W37 as review
and triage absorbed the time."
[ADR-0028](../adr/0028-dispatch-works-a-hand-picked-queue.md).

## (e) Two trade-offs

### Derived read-only view against a board as the record

**For the derived view.** A view computed from the tracker cannot disagree with the tracker.
GitHub's own advice is "To prevent information from getting out of sync, maintain a single
source of truth."
[Best practices for Projects](https://docs.github.com/en/issues/planning-and-tracking-with-projects/learning-about-projects/best-practices-for-projects).
OpenAI found that state without "mechanical checks" drifts. Renovate and Rust both ship derived
views that stay current with no one tending them. A second store, such as hand-set project
fields, is the duplicated state those sources warn about, and Kubernetes shows what keeping one
costs in staffed hours.

**For the board as the record.** A board accepts input. The maintainer drags a card to reorder
or restage, and the change is the record. A generated issue is read-only: to change what it
says, the maintainer edits something else and waits for the next run. Kubernetes chose a board
because release status there includes judgments that no issue field holds ("At Risk For
Enhancement Freeze"). Renovate's warning that "out of sight means out of mind" applies to any
surface the maintainer must remember to open, and a board on the repository's Issues tab is
closer to hand than an issue.

**How the 2026 features change it.** Repository boards remove most of the conflict. A board
grouped by issue status is itself a derived view, and dragging a card writes the issue's status,
which `GITHUB_TOKEN` can also write. The record stays on the issue. The board and the generated
status issue then answer different questions from the same data: the board shows where each
issue stands, and the status issue shows what waits on the maintainer and what has drifted,
which no board computes.

### Automatic queue from roadmap order against a hand-picked queue

**For automatic filling.** Order plus dependencies define a frontier that a program can compute.
Beads does this with `bd ready`. Anthropic's harness has each session "choose the
highest-priority feature that's not yet done". The repository's wayfinding frontier query
already does it for one map ("first in map order wins"). A hand-picked queue stalls whenever the
maintainer is away, and dispatch then runs with empty slots.

**For hand-picking.** ADR-0028 measured what an automatic frontier did here: the backlog grew
by 3.6 issues per merged pull request and the maintainer's merge rate fell by four fifths.
Linear's rule that "final responsibility should always remain with a human" places priority with
the person who answers for the result. Renovate's documentation shows the opposite failure of a
human gate, forgetting to look, and its remedy is to gate only selected classes of work rather
than everything.

**What the sources favor.** They favor computing the candidate list and leaving the pick with
the maintainer. Anthropic's and Yegge's automatic selection runs over a list a human wrote and
ordered, inside one project, with no agent filing new work into it. This repository's failure
came from agents feeding their own frontier. The two positions meet where the "pick up here"
section lists the next unblocked roadmap items that lack `queued`, so that the maintainer's pick
takes one label per item and the queue never empties silently.

## What this means for the design

**Part 1, GitHub-native structure: supported.** Sub-issues (100 per parent, eight levels, ordered
through the priority endpoint) and dependencies (50 per relationship type) are documented without
a preview notice, and `GITHUB_TOKEN` with `issues: write` performs every write. Anthropic,
OpenAI and beads all favor structured state over prose. The limit of 100 sub-issues per parent
means 215 open issues cannot hang from one roadmap issue; the wave or lane issues must be the
parents.

**Part 2, one command with no model: supported.** Renovate and Rust do exactly this. Inputs the
command can read without a model or a stored credential: `sub_issues_summary`,
`issue_dependencies_summary`, the ordered sub-issue list, labels, linked pull requests, and
`status`, which the REST response includes for "requests that use `GITHUB_TOKEN` in a workflow".

**Part 3, a workflow rewrites one pinned issue with `GITHUB_TOKEN`: supported, with three
conditions.** The maintainer pins the issue once by hand, because no source confirms that
`GITHUB_TOKEN` may pin. The schedule, not an event, catches sub-issue and dependency edits,
because the `issues` event has no activity type for them. The body stays bounded, because
Renovate's dashboard shows that a full listing outgrows the issue. One more fact: GitHub keeps
only "the original content and the most recent 99 changes" of an issue's edit history
([GitHub changelog, 2026-07-02](https://github.blog/changelog/2026-07-02-issue-fields-are-now-generally-available)),
so the status issue is not a history of the roadmap.

**Part 4, agents do upkeep and drift catches misses: supported.** OpenAI's linters and
doc-gardening agent are the same pattern. The sources add one thing: let the platform do the
upkeep where it can. Issue statuses move by themselves on pull request and assignment events, so
the agents' remaining duties are closing, reordering and dependency edges.

**What the sources contradict.** Nothing in the four parts. They contradict the framing of the
choice as "status issue or Projects board". Since 2026-11-23 a third option exists and needs
neither a stored credential nor Projects: a repository board over issue statuses.

**What the sources favor instead.** Keep parts 1 to 4. Carry stage in the native issue status
rather than in a new label or a project field. Offer the maintainer a repository board as the
drag-and-look surface, and keep the generated status issue for the two things a board cannot
compute: what waits on the maintainer, and drift. Both read the same issues, so neither is a
second record. Treat both preview features as able to change.

**Is a Projects board a viable hands-off option for this account?** Yes, in two forms, and
neither is blocked by a permission that someone could change.

- **With no credential.** One auto-add workflow (the Free plan limit) filtered on a label, the
  built-in closed and merged workflows, and status sync keep membership and the Status column
  current with no API call. Agents and workflows steer the board by writing issue status and
  labels with `GITHUB_TOKEN`. This form cannot set custom project fields, cannot order cards,
  and needs a one-time manual bulk add of existing issues.
- **With one credential.** A classic personal access token with the `project` scope, owned by
  the account or by a collaborator account invited to the project, stored as a repository
  secret. GitHub documents that a fine-grained token and a GitHub App token do not work on a
  user-owned project, so no narrower credential exists for this account. The scope reaches every
  project that token's owner can edit. Rotation is the owner's choice of expiry, and GitHub
  removes a classic token unused for a year.

The token limit is real and no `permissions:` change removes it. It blocks only API writes to
the board, and most of what a hands-off board needs no longer requires an API write.

## Open questions the sources could not settle

1. Can `GITHUB_TOKEN` call the `pinIssue` mutation? GitHub documents no permission for it. A
   one-line test in a workflow would answer it.
2. Can `GITHUB_TOKEN` read a public user-owned project? The documentation says the token
   "cannot access projects" and separately that some project endpoints answer without
   authentication for public resources. The assessment did not run a workflow to test it.
3. Which plan is the account on, and so how many auto-add workflows does it get? The public API
   does not say.
4. What kind of token are `BIRDBRAIN_AGENT_GH_TOKEN` and `BIRDBRAIN_AGENT_GH_TOKEN_B`, and
   could one of them carry the `project` scope? The assessment did not inspect the secrets.
5. What permission does setting an issue type need, and does `issues: write` suffice? The
   assessment did not find the per-endpoint statement.
6. How long will issue statuses and repository boards stay in public preview, and will their
   API change? GitHub says only that they are "subject to change".
7. What is the exact size limit of an issue body? A Renovate fix cites 65536 characters. The
   assessment did not confirm the number in GitHub's documentation.
8. Does status sync or auto-add behave differently for a user-owned project than the
   documentation's organization examples show? The pages read do not distinguish.
9. Does any solo maintainer report running a backlog from sub-issues plus a generated status
   issue for more than a few months? The assessment found no such account.
10. Does adding or reordering a sub-issue fire the `issues` event with the `edited` type on the
    parent? The documented list has no dedicated type, and the assessment did not test whether
    `edited` covers it.
