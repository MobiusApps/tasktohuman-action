# Changelog

The version of the TaskToHuman GitHub Action (`package.json`, the `User-Agent` it sends). Each version is tagged
`v<version>` on the commit released with it, and `v<major>` moves to the newest version of that major (README,
"Releasing a version"). Within a major, changes are additive: new optional inputs and outputs, never a changed meaning.

## 1.1.0 (2026-12-07)

- New optional input `files`: up to 10 files of the workspace (paths, one per line) that the people who answer see on
  the task, such as a build report to approve. The action checks every path before sending anything (a file, inside
  the workspace once symlinks are followed), uploads each file (`POST /v1/attachments`) and creates the task with
  them, in the given order. On plans that include files on tasks; TaskToHuman never fetches a link.
- New output `files`: the task's files as a JSON array (`[]` without files).
- Refusals of an upload name the file and add what to do (not in the plan, storage full, type not accepted, too large,
  the hourly upload limit).

## 1.0.0 (2026-11-30; moved here 2026-12-01)

- Moved (2026-12-01) from the `github-action/` folder of `MobiusApps/tasktohuman-integrations` to the root of this
  repository: the reference is now `MobiusApps/tasktohuman-action@<ref>`, the tags `v1.0.0` and `v1`. The code, inputs
  and outputs are unchanged. The old references (`MobiusApps/tasktohuman-integrations/github-action@…`, tags
  `github-action-v1.0.0` and `github-action-v1`) keep working at the commit they point to but get no updates.
- Creates a task of a task type from any workflow: title, payload as JSON or as `key=value` fields (numbers and
  yes/no values typed from the task type's fields), deadline, owner, approvers, chain, urgency, callback URL,
  idempotency key; outputs the task's id, its link in the app, its state and whether an idempotency key replayed it.
- `cancel-previous`: withdraws the task type's open tasks created before the new one.
- Wait mode: reads the task until it is finished or the wait times out (up to 355 minutes), optionally withdraws it
  on a timeout, and fails the step unless a person approved, approved with changes or completed it; outputs the
  decision, who made it and when, the response fields, the edited values and the comment.
- The API key is masked first and never logged; a 429 waits for its `Retry-After`, a 5xx is retried with the same
  idempotency key; redirects are never followed; `api-url` must be https.
