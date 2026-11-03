# Requirements

The business rules of each feature, one file per feature in `.solo/requirements/`. This index loads into every session; the feature files do not. Before you answer, plan or change anything about a feature, read its file: the prompt hook names it when one of its keywords, or a source key it cites, appears in a prompt. A requirement or an answer that exists only in the conversation is gone after /clear: write it down in the same turn (a whole source: /intake).

Formats (kept by /intake, /spec and /ship; `node .solo/engine/requirements.mjs` checks them):
- index line: `` - `<feature>.md` <feature name> · keywords: <words people use for it: screen names, Jira wording, code names> ``
- feature file: `# <feature name>`, an optional `Code: <files that implement it>` line, and `## Rules` with one line per rule: `- <ID> <rule> · <source: key, document, or who and when> · done (<task>) | todo (<task>) | open Q<n>`
- old values: `.solo/history/requirements/<feature>.md`, one line per change (a removed rule too), `- <yyyy-mm-dd> · <source> · <what changed, old → new> · <IDs>`, appended and never edited. A feature file has no Change log, so reading its rules never loads their history.
- IDs: a short prefix per feature and a number (DS1, DS2 …), unique in the project and never reused. A rule states what holds now: change it in place and log the old value. Open questions go to `.solo/questions.md`, and once answered to `.solo/history/questions.md`; sources as received to `sources/<key>.md` (no key: `sources/<yyyy-mm-dd>-<topic>.md`), appended and never edited.

## Features
