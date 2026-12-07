# TaskToHuman GitHub Action

[![ci](https://github.com/MobiusApps/tasktohuman-action/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/MobiusApps/tasktohuman-action/actions/workflows/ci.yml)

Ask a person in [TaskToHuman](https://tasktohuman.com) to approve, review or fill in something from any GitHub
Actions workflow: a release approval, a data entry form, a content sign-off. The action creates a task of one of your
task types, prints its link and gives its id as an output. It can also wait for the decision, and withdraw this task
type's older open tasks first. Licence: MIT ([LICENSE](LICENSE)).

Listed in the GitHub Marketplace: [TaskToHuman](https://github.com/marketplace/actions/tasktohuman).

- A JavaScript action on the runner's own Node.js 24 (`runs.using: node24`), with no dependencies and nothing to
  install: it works on GitHub-hosted runners and on self-hosted runners (runner v2.328.0 or later; Linux, macOS,
  Windows). No `curl`, `jq` or Docker needed.
- It calls only the public API, `https://api.tasktohuman.com/v1`, with an API key of your workspace.
- A `tth_test_…` key works exactly like a `tth_live_…` key and notifies only you: start with one.

## Use it

```yaml
- uses: MobiusApps/tasktohuman-action@<full commit SHA> # v1.1.0
  with:
    api-key: ${{ secrets.TTH_API_KEY }}
    task-type: release_approval
```

Pin a **full commit SHA**, as GitHub recommends for actions from another repository, with the version in a comment:
each version is tagged `v<version>` (for example `v1.0.0`) and listed, with its commit, in this repository's
[GitHub Releases](https://github.com/MobiusApps/tasktohuman-action/releases). The tag `v1` always points to the
newest `1.x.y`, if you prefer to follow a major version (`MobiusApps/tasktohuman-action@v1`).
The action is listed in the GitHub Marketplace at <https://github.com/marketplace/actions/tasktohuman>.

Create the key in TaskToHuman (**Settings → API keys**), store it as a repository or environment secret (here
`TTH_API_KEY`), and create the task type in the app first: the action creates tasks of an existing type.

## Inputs

| Input | Default | Meaning |
| --- | --- | --- |
| `api-key` | required | A TaskToHuman API key (`tth_live_…` or `tth_test_…`), from a secret. Masked in the log before anything else. |
| `api-url` | `https://api.tasktohuman.com` | The API's address (https). |
| `app-url` | `https://app.tasktohuman.com` | The app's address, for the `task-url` output. |
| `task-type` | required | The key of the task type. |
| `title` | the task type's name | Up to 200 characters. Shown in notifications: keep sensitive data out of it. |
| `payload` | | The task type's fields as a JSON object string. |
| `fields` | | The task type's fields as `key=value` lines (the value is the rest of the line). The action reads the task type (`GET /v1/task-types/{key}`) and sends number and yes/no fields as numbers and booleans. Combined with `payload`, `fields` win per key. |
| `deadline-minutes` | the task type's | Minutes until the task's default action applies, 1 to 525600. |
| `owner` | | The id of a human of the workspace who gets the task first. |
| `approvers` | | The people of the task type's open steps, the JSON array `POST /v1/tasks` takes. |
| `chain` | | This task's own chain, the JSON array `POST /v1/tasks` takes (task types that allow it). |
| `files` | | Files for the people who answer: paths relative to the workspace, one per line, at most 10 ([Attach files](#attach-files)). |
| `urgency` | `normal` | `normal` or `high`. |
| `callback-url` | the task type's | A public https URL that receives the decision. |
| `idempotency-key` | | Names the real-world request (`release-${{ github.sha }}`). Running again with the same key and inputs returns the same task, and `replayed` is `true`, instead of asking twice. |
| `cancel-previous` | `false` | After creating, withdraw this task type's open tasks created before this one (an approval superseded by a newer build). Use a task type dedicated to one pipeline. A failure here is a warning: the new task exists. |
| `wait` | `false` | Wait until the task is finished. |
| `wait-timeout-minutes` | `60` | Wait mode: 1 to 355 (a step may run at most 360 minutes). Give the step a larger `timeout-minutes`. |
| `poll-interval-seconds` | `15` | Wait mode: seconds between two reads of the task, 5 to 300. |
| `cancel-on-timeout` | `false` | Wait mode: withdraw the task when the wait times out. |
| `fail-unless-approved` | `true` | Wait mode: the step fails unless a person approved, approved with changes or completed the task (an automatic decision, a rejection or a timeout fails it). |

## Outputs

| Output | Meaning |
| --- | --- |
| `task-id` | The task's id. |
| `task-url` | The task's page in the app. |
| `state` | `open`, `notified`, `acknowledged`, `resolved`, `expired` or `cancelled`; in wait mode, the last one read. |
| `replayed` | `true` when the `idempotency-key` already had a task and that task was returned. |
| `files` | The task's files as a JSON array (`id`, `name`, `size`, `content_type`, `sha256`, `url`); `[]` without files. |
| `action` | Wait mode: `approved`, `rejected`, `edited`, `done`, `handed_back`, `expired` or `cancelled`; empty without a decision. |
| `automatic` | Wait mode: `true` when no person decided (an expiry or the task type's default action). Act on a decision only when it is `false`. |
| `decided-by` | Wait mode: the name of the person who decided; empty when nobody did. |
| `decided-at` | Wait mode: when it was decided (UTC, ISO 8601). |
| `fields` | Wait mode: the response fields the person filled, as a JSON object (`{}` when none). |
| `payload` | Wait mode: the edited values of an approval with changes, as JSON (`null` otherwise). |
| `comment` | Wait mode: what the person wrote. |
| `timed-out` | Wait mode: `true` when the wait ended without a decision. |

**`comment`, `fields` and `payload` are written by a person.** Never put them into a `run:` script with
`${{ steps.ask.outputs.comment }}`: pass them through `env:` and use the variable (GitHub's guidance on script
injection). The examples below do so.

Refusals stop the step with the API's problem `code` and `title` (and the field messages) as an error annotation. A
429 is retried after its `Retry-After`, a 5xx or a lost connection after a short pause, up to 3 times; creating a task
always sends an `Idempotency-Key` (yours, or one the action makes up), so a retry never creates a second task.

## Attach files

On plans that include files on tasks, `files` gives the people who answer files to look at, such as a build report to
approve or a contract to check. They see them under the task's fields and download them.

- One path per line, relative to the workspace (`GITHUB_WORKSPACE`, where `actions/checkout` puts the repository),
  at most 10. Each must be a file inside the workspace, also after following symlinks. Wildcards are not expanded. A
  path that breaks these rules stops the step before anything is sent.
- The action uploads each file (`POST /v1/attachments`), one at a time, then creates the task with them, in the order
  given. Each file's name is the last part of its path.
- The same types and size limit as the files people send with an answer: PDF, PNG, JPEG, GIF, WebP, HEIC, plain text,
  CSV, DOCX, XLSX, PPTX, ODT and ODS, checked by name and content, each up to 10 MB unless support set another size.
  The files count toward your plan's attachment storage. At most 60 uploads per key and hour. Files are not
  virus-scanned.
- Only the file's bytes are sent: TaskToHuman never fetches a link. A URL in `payload` stays text.
- Running again with the same `idempotency-key` uploads the files again and still returns the same task, as long as
  the files' content and names are the same.
- A refusal names the file and what to do: `feature_not_in_plan` (the plan has no files on tasks),
  `attachment_storage_full`, `attachment_type_not_allowed`, `attachment_too_large`, a 429 for the hourly limit.

```yaml
- name: Ask for approval of the build report
  uses: MobiusApps/tasktohuman-action@v1
  with:
    api-key: ${{ secrets.TTH_API_KEY }}
    task-type: release_approval
    title: "Release ${{ github.ref_name }}: approve the build report"
    files: |
      build/report.pdf
      build/coverage.csv
    idempotency-key: release-report-${{ github.sha }}
```

## Wait, or let the decision start the next workflow

- **Wait** (`wait: "true"`): one run that holds its runner until the decision. Right for short decisions and for
  GitHub-hosted runners. The job's later steps read the outputs.
- **Dispatch**: the run ends right after creating the task, and the decision starts another workflow. In the task
  type's settings in TaskToHuman, choose **GitHub Actions** as a destination: approving then starts a
  `workflow_dispatch` (a workflow file, a ref, inputs from the task) or sends a `repository_dispatch` event. Right for
  waits of hours or days, and for a single self-hosted runner that must not sit idle waiting.

## Examples

### Release approval, decided on the phone, deployed by dispatch

The run asks and ends green. The task type `release_approval` has a field `artifact` (text, not editable) and the
GitHub Actions destination "start `deploy.yml` on `main` with `images` = the task's `artifact`" when a person
approves. A newer build withdraws the older pending approval.

```yaml
jobs:
  approval:
    needs: [build]   # your job that builds the image and outputs its digest
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions: {}
    steps:
      - name: Ask for approval in TaskToHuman
        id: ask
        uses: MobiusApps/tasktohuman-action@v1
        with:
          api-key: ${{ secrets.TTH_API_KEY }}
          task-type: release_approval
          title: "Deploy ${{ github.sha }}"
          payload: >-
            {"artifact": "app@${{ needs.build.outputs.digest }}",
             "commit": "${{ github.sha }}",
             "run_url": "${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}",
             "changes": ${{ toJSON(github.event.head_commit.message) }}}
          idempotency-key: release-${{ needs.build.outputs.digest }}
          cancel-previous: "true"
      - name: Say where to approve
        env:
          TASK_URL: ${{ steps.ask.outputs.task-url }}
        run: echo "### Approve in TaskToHuman: $TASK_URL" >>"$GITHUB_STEP_SUMMARY"
```

### Data entry form, in wait mode

The task type `vendor_details` has the response fields `iban` and `contact`; a person fills them in and the job
goes on with them.

```yaml
jobs:
  onboarding:
    runs-on: ubuntu-latest
    timeout-minutes: 130
    steps:
      - name: Ask finance for the vendor's details
        id: form
        uses: MobiusApps/tasktohuman-action@v1
        with:
          api-key: ${{ secrets.TTH_API_KEY }}
          task-type: vendor_details
          title: "Bank details for ${{ inputs.vendor }}"
          fields: |
            vendor=${{ inputs.vendor }}
            amount=1250
            recurring=true
          wait: "true"
          wait-timeout-minutes: "120"
          poll-interval-seconds: "30"
          cancel-on-timeout: "true"
      - name: Use what was entered
        env:
          FIELDS: ${{ steps.form.outputs.fields }}
          DECIDED_BY: ${{ steps.form.outputs.decided-by }}
        run: |
          echo "Filled in by $DECIDED_BY"
          jq -r '.contact' <<<"$FIELDS"
```

### Content sign-off with repository_dispatch

The pull request's workflow asks; the task type's GitHub Actions destination sends a `repository_dispatch` event of
type `content_approved` when a person approves, and a second workflow publishes.

```yaml
on:
  pull_request:
    paths: ["content/**"]

jobs:
  sign-off:
    runs-on: ubuntu-latest
    steps:
      - uses: MobiusApps/tasktohuman-action@v1
        with:
          api-key: ${{ secrets.TTH_API_KEY }}
          task-type: content_sign_off
          title: "Sign off: ${{ github.event.pull_request.title }}"
          payload: '{"pull_request": ${{ github.event.pull_request.number }}, "url": "${{ github.event.pull_request.html_url }}"}'
          idempotency-key: content-${{ github.event.pull_request.head.sha }}
          urgency: high
```

The second workflow (`publish.yml`, on the default branch) reads the event's `client_payload`, which TaskToHuman
fills with `task`, `decision`, `payload` and `fields`:

```yaml
on:
  repository_dispatch:
    types: [content_approved]

jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - name: Publish the signed-off pull request
        env:
          PULL_REQUEST: ${{ github.event.client_payload.payload.pull_request }}
          APPROVED_BY: ${{ github.event.client_payload.decision.by.name }}
        run: echo "Publishing #$PULL_REQUEST, approved by $APPROVED_BY"
```

## Moved from tasktohuman-integrations

Until version 1.0.0 the action lived in a folder of
[tasktohuman-integrations](https://github.com/MobiusApps/tasktohuman-integrations), referenced as
`MobiusApps/tasktohuman-integrations/github-action@<ref>` (tags `github-action-v1.0.0` and `github-action-v1`). Those
references keep working at the commit they point to, but get no updates: replace them with
`MobiusApps/tasktohuman-action@<full commit SHA> # v1.0.0` (or `@v1`). The inputs and outputs are the same.

## Developing

```sh
npm test   # node --test against a local fake API only, no network
```

There is nothing to build or install: `index.mjs` and `lib/*.mjs` are what the runner runs. `package.json` holds the
version (sent in the `User-Agent`) and must keep no dependencies; CI (`.github/workflows/ci.yml`) checks that and runs
the tests on every push to `main` and every pull request.

## Releasing a version

1. In one commit, raise `package.json`'s version (`X.Y.Z`), give `CHANGELOG.md` a top entry
   `## X.Y.Z (<YYYY-MM-DD>)` and name `vX.Y.Z` in the pinned example of "Use it". Within a major, changes are
   additive (new optional inputs and outputs); a changed meaning is a new major.
2. Push it to `main`. Once the tests pass, CI's `release` job (`.github/scripts/release.sh`) checks the above and that
   the version is above every existing tag, tags the commit `vX.Y.Z`, moves `vX` to it and creates the GitHub Release
   with the CHANGELOG entry and the commit's full SHA as its notes. A push that does not raise the version releases
   nothing. A failed job can be re-run: what is already done is kept.
3. The Marketplace listing is updated from the Release page: edit the new release, tick **Publish this Action to the
   GitHub Marketplace** and update it.

`bash .github/scripts/release.sh --dry-run` shows locally what CI would do. By hand, if CI cannot: tag and push
(`git tag vX.Y.Z && git tag -f vX && git push origin vX.Y.Z && git push -f origin vX`), then create the release from
the tag `vX.Y.Z` on GitHub with the same notes.
