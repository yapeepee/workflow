# Open questions

Requirements that are not settled yet, and the behavior that holds until they are. Grouped by feature, biggest impact first.

Line: `- Q<n> · <yyyy-mm-dd> · <question> · provisional: <what the system does until it is answered, or "none"> · ask: <who> · affects: <rule IDs>`
Numbers are never reused, here or in `.solo/history/questions.md`; a rule that waits for an answer says `open Q<n>`. When a question is answered, in the same turn: write the answer into the rules it affects (and list them in `affects`), strike its line through (`~~…~~`), append `→ <answer> (<yyyy-mm-dd>, <who confirmed>)`, and move the line to `.solo/history/questions.md`.
