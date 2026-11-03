---
name: intake
description: 把一份需求來源收進 .solo/requirements/（Jira 卡、需求文件、照片、會議或口頭確認）：儲存原文、和上一版比對、更新各功能的規則與待確認問題，並回報影響到哪些已完成的規則和任務。使用者帶來 Jira 卡號、新需求、需求變更，或說「跟需求方確認了…」時使用
argument-hint: "<Jira 卡號、檔案路徑，或直接貼上內容>（留空：這段對話裡提到的需求）"
effort: high
allowed-tools:
  - Bash(node .solo/engine/requirements.mjs)
  - Bash(node .solo/engine/requirements.mjs *)
metadata:
  kit: solo-ai-team
---

If `.solo/engine/` does not exist in this repo, stop and tell me to run the solo-ai-team installer for this repo.

Source: "$ARGUMENTS" (empty → the requirements I stated or pasted in this conversation; if there are none, ask me for the source).

Record the source in `.solo/requirements/` so its rules outlive this conversation. The formats are in the header of `.solo/requirements/index.md`, which is already loaded. Do not write code in this step.

1. Get the whole source. Pasted text → use it as given. A Jira key with nothing pasted → fetch the issue with its description, comments and attachment names through the Atlassian tools if they are connected; otherwise ask me to paste it. A file → read it; for a photo or a scanned form, transcribe what it shows. Something I said → my words, with who decided it and when.
2. Keep it as received: append it to `.solo/requirements/sources/<key>.md` (no key: `<yyyy-mm-dd>-<topic>.md`) under `## <yyyy-mm-dd hh:mm> · <where it came from>`. Never edit an earlier section: a changed card gets a new one.
3. If the file already had a section, compare the new text with the last one and list what was added, changed and removed. Only those differences go on to step 4.
4. Turn each point into rules. Find its feature in the index, and grep the feature files for the words the source uses.
   - Already a rule, unchanged → name this source on the rule if it is not named yet.
   - Changes a rule → rewrite the rule to what holds now, set it to `todo` if it was `done`, and append the old value to `.solo/history/requirements/<feature>.md`.
   - Drops a rule → delete it from the feature file and log `<ID> removed: <the rule>` in that history file, so its id is never reused.
   - New → a new rule with the feature's next id, `todo`.
   - Uncertain, ambiguous or in conflict with another rule → a question in `.solo/questions.md` (affects: the rule ids), and `open Q<n>` on the rule, whose text states the provisional behavior.
   - Answers an open question → write the answer into the rules it affects first (list them in its `affects`), then strike the question, append the answer, and move its line to `.solo/history/questions.md`.
   - No feature file yet → create it, and add its index line with the keywords people actually use for it (the source's wording, screen names, code names); without them the prompt hook cannot find it.
   Write what the system must do, with the exact numbers, names and formats the source gives: no tasks, no guesses. Rules shared by several features go in one shared file (such as `exports-common.md`) instead of being copied.
5. Run `node .solo/engine/requirements.mjs` and fix everything it reports.
6. Impact: for each rule that changed or went from `done` to `todo`, name the task its old status gave (a shipped task's files are in `.solo/history/tasks/<task>/`), and grep `.solo/tasks/*/spec.md` for its id to find the open tasks it affects. The spec of an active task changes only through the triage in `CLAUDE.local.md`.
7. Reply in my language: the rules added, changed and removed (id and one line each) · new questions and whom to ask · the tasks affected · the next step (`/spec` for the `todo` rules, or the questions first). If you misread the source, I correct the rules in my next message.
