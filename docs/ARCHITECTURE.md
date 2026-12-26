# Architecture and design rationale

**English** | [繁體中文](ARCHITECTURE.zh-TW.md)

This document explains why Solo AI Team is designed the way it is. It takes the way Anthropic has publicly described building with Claude Code and scales it down to what one person on a Max 5x plan can afford. For installation and daily use, see [USAGE.md](USAGE.md).

Every Anthropic figure quoted here comes from the public sources listed at the end (read in 2026-09), and most of them are self-reported. Three of them were checked against the original text before publication: Code Review's 84% / 31%, auto mode's 93%, and the 16 agents of the C compiler project.

## 0. The core division of labor

**The model does the work, tools decide whether it is right, and you decide the direction and accept the result.**

The split follows from what each party costs. Producing code is cheap for the model, but its judgment of its own work is unreliable. Lint, type checks and tests judge reliably and cost no tokens. Your judgment is the most valuable, but your attention is the scarcest. So the architecture lets the model produce a lot, lets tools gate it automatically, and leaves only a few high-value decisions to you.

## 1. Ten principles

Each principle has three parts: what Anthropic does, why it works, and what the kit does.

### 1.1 Verification is the biggest lever

- **At Anthropic:** Boris Cherny says that giving Claude a way to verify its own work (running tests, running commands, opening a browser) improves quality 2 to 3 times. Thariq Shihipar, going through hundreds of internal skills, noted that product-verification skills are the easiest to measure. Nicholas Carlini had 16 Claudes write a C compiler in parallel, and the lesson was that the verifier must be nearly perfect, otherwise Claude solves the wrong problem.
- **Why it works:** Every step the model takes is a guess. Without feedback, errors pile up until the end; with automatic feedback, an error is caught at the next step, when it is cheapest to fix. The feedback comes from tools, not from the model grading itself, so it can be trusted.
- **Here:** Before Claude ends each turn, the Stop hook runs lint, typecheck and related tests on the files it changed. On failure it blocks and hands Claude only the error lines. `/check` runs full verification, and `/phase` has a separate subagent write each phase's acceptance tests first.

### 1.2 Plan first, then build it in one pass

- **At Anthropic:** About 80% of Boris's sessions start in plan mode. When the plan is right, Claude can usually finish in one go.
- **Why it works:** A wrong direction is the most expensive mistake. At planning time a correction costs a few lines of text; after implementation it means rewriting, retesting and reviewing again.
- **Here:** `/spec` produces a task card first. Tasks of size M and up get a plan before any code, written as a few short phases. Claude starts changing code only after you approve it, and with `/phase` it builds one phase at a time: the next phase starts only after this phase's tests, checks, review and commit are all done.

### 1.3 Small memory that keeps being updated

- **At Anthropic:** The Claude Code team shares one CLAUDE.md of about 2,000 to 2,500 tokens and updates it several times a week. When Boris reviews a PR, he tags `@.claude` to write what was learned back into it. The official docs recommend keeping each CLAUDE.md under 200 lines.
- **Why it works:** CLAUDE.md is loaded in every session, so every line in it keeps costing tokens, and in a long file the important rules get diluted. Memory that works is short and grows out of mistakes that actually happened; it is not written as a legal code on day one.
- **Here:** Your instructions for a project live in `CLAUDE.local.md` (the template is about 45 lines; the ceiling is 150). Framework rules live in `.solo/rules/` and are imported from it. Workflow knowledge lives in skills, which take no context until they are called. None of these files are version-controlled (see §7.2).

### 1.4 When the same mistake happens three times, make it a mechanical check

- **At Anthropic:** At Meta, Boris's habit was to turn a review comment into a lint rule once it had come up three or four times. Anthropic later automated code review itself.
- **Why it works:** A prose rule depends on the model "remembering to follow it" every time, and every time it can fail. A mechanical check runs every time and costs no tokens. But building a check has a cost too, so it only pays off for problems that repeat.
- **Here:** The `ledger` counts how often each specific mistake (pattern) happens. On the third occurrence of the same mistake, `/learn` prints ESCALATE and proposes a concrete lint rule, test or check step. Once the mechanical check is in place, the prose rule it replaces is deleted. Categories are only for spotting trends: mistakes that merely share a category can't be caught by one check.

This principle also corrects the direction of the predecessor harness: "keep quality with mechanisms, not with model self-discipline" was right, but mechanisms should be triggered by how often a mistake happens, not all built up front (see §11).

### 1.5 Prototype a lot, ship little

- **At Anthropic:** The Claude Code team can build about 20 prototypes in a few hours and ship one. The terminal spinner went through 50 to 100 versions, and about 80% of them never shipped. At the company level, Labs (incubation) and Product (scaling) are separate.
- **Why it works:** Once writing code is cheap, comparing things that were actually built is faster and more accurate than comparing ideas on paper. A prototype exists to eliminate directions, so it has to be cheap and easy to throw away.
- **Here:** `/proto` has Sonnet subagents build 2 to 3 directions in parallel, each with a turn limit. After you choose, the other prototypes are deleted; even the chosen one is reference material only, and the real implementation goes through `/spec` again. Usage is limited, so the number is 2 to 3, not 20.

### 1.6 Roles follow the work

- **At Anthropic:** Everyone's official title is Member of Technical Staff. According to interviews summarized by a third party, the Claude Code team has five roles (Prototyper, Builder, Sweeper, Grower, Maintainer), and people rotate between them weekly as needed. Cat Wu has also described PMs writing prototypes and designers shipping code.
- **Why it works:** Fixed roles create handoff costs and waiting time. One person already holds every role, so the real question is not "who does it" but "which mode of work should I switch to now".
- **Here:** Each role is a command, not a resident agent: Prototyper is `/proto`, Builder is `/spec` → `/phase` → `/wrap`, Sweeper is `/sweep`, Maintainer is `/bugfix`, and Grower is `/retro` and `/refresh`. Most of these commands can only be invoked by you, so when you don't call them, not even their descriptions take up context.

### 1.7 Find the bottleneck, fix the bottleneck

- **At Anthropic:** An official article notes that once code output went up, human code review became the new bottleneck (it cites Amdahl's law). Boris describes the order: once the writing bottleneck is solved, it moves to review, then to maintainability and security. Code Review's data shows that 84% of PRs over 1,000 lines get findings, against only 31% of PRs under 50 lines.
- **Why it works:** Overall speed is set by the slowest stage. For a one-person team, the slowest stage is almost always your attention: reading plans, reading diffs, judging whether a result is right.
- **Here:** What you have to look at is narrowed down to the high-value parts: the task card (what and why), the plan (how), the test names (behavior), and the check results and screenshots (evidence). Code review looks at one phase's diff at a time, and runs only when the change is large or touches a high-risk path, because reviewing small changes has a low return. The weekly `/retro` picks just one bottleneck to work on.

### 1.8 Keep it simple, and prune as models improve

- **At Anthropic:** Cat Wu explains that the team deliberately keeps its implementation simple so components are easy to swap out as models get stronger, and that after every new model release the team goes back over features that have already shipped.
- **Why it works:** Many rules patch weaknesses of "the model at the time". Once models get stronger, those patches become noise and can even make a new model perform worse.
- **Here:** After a new model or a major Claude Code release, `/refresh` sorts every rule into four kinds: project facts, conventions, patches, and rules that are already mechanized. The last two are candidates for deletion.

### 1.9 Deleting is real work

- **At Anthropic:** The Claude Code team removes some features every few weeks, and about 80% of its code is less than two months old. Sweeper is a formal role on the team.
- **Why it works:** AI makes adding code nearly free, but every line has to be maintained and may be read into context. Without deleting, the cost of reading the codebase gradually eats up your speed.
- **Here:** Every week, `/sweep` uses knip, compiler warnings and grep to find dead code and unused dependencies, and deletes them in small steps, verifying each one.

### 1.10 Safety comes from mechanisms, not discipline

- **At Anthropic:** Users approve about 93% of permission prompts, which is approval fatigue. So Anthropic built auto mode (a classifier reviews every action), sandboxing and containers. Internally, about 30,000 agents run at the same time, and every action they take passes online monitoring before it runs.
- **Why it works:** If everything asks for permission, people get used to clicking yes, which is the same as not asking. The right approach is to ask only where it is truly dangerous and leave the rest to rules and the classifier.
- **Here:** Max plans use auto mode by default. The kit adds deny rules (reading `.env`, force push) and ask rules (commit, push, dropping tables, cloud deletes), and puts common safe commands in allow, which also saves classifier calls. Details in §8.

## 2. The one-person org chart

```
                         You (Director)
  what and why · approve plan and tests · check evidence · ship
                                │
   ┌────────────────┬───────────┴──────────────┬──────────────────┐
   Planning         Execution                  Recon              Mechanical (0 tokens)
   your model       your model                 Sonnet             hooks + scripts
   card and plan    main session builds        scout subagent     Stop checks, formatting
   /spec  /refresh  phase by phase             returns locations  token-guard, ledger
                    test-author and            and searches,      statusline (usage)
                    security-reviewer          not conclusions
                    (inherit the main model)
                    prototyper (Sonnet)
   ───────────────────────────────────────────────────────────────────────────────────────
   Memory: ~/.claude/CLAUDE.md · CLAUDE.local.md · .solo/rules · skills (loaded on demand)
          · .solo/product.md (product rules) · .solo/architecture.md (architecture rules and recipes)
          · .solo/tasks (task state) · .solo/ledger.json (mistake counts) · .solo/decisions.md
          · .solo/security.md (threat model)
```

The big picture stays in the main session: a subagent starts with only its task message and never sees the conversation, so analysis, design and planning happen in the main session, which reads the code itself, while subagents take only work that needs independence, such as searching, writing tests and reviewing (see §18). "Strong model at compile time, weak model at run time" is a principle of the predecessor harness (see §11), and here it becomes the basis for how models are assigned: work that needs judgment (planning, implementation, tests, security review) uses the strong default model, only searches and throwaway prototypes use Sonnet, and the most frequent judgments go to scripts that cost no tokens. Early versions hard-coded `opusplan` (Sonnet for implementation) and Haiku for reconnaissance, because Opus cost much more at the time; that premise no longer holds (see §6.1, §17).

| What Anthropic does | The one-person version |
|---|---|
| Labs incubate, Product scales | `/proto` (throwaway prototypes) and `/spec` → `/wrap` (real implementation) |
| One job title, roles rotate weekly | You hold every role; roles are commands, not resident agents |
| A shared CLAUDE.md, updated weekly | `CLAUDE.local.md` kept under 150 lines; `/learn` proposes updates |
| The same comment repeated three or four times becomes a lint rule | The ledger prints ESCALATE on the third occurrence |
| Code Review (multi-agent, about $15 to $25 per review) | The built-in `/code-review medium`, on one phase's diff at a time, and only when the change is large or touches a high-risk path |
| Auto mode, classifiers, containers | Auto mode by default on Max, plus deny and ask rules |
| 30,000 agents plus monitoring | At most 2 to 3 sessions at once; the statusline shows usage |
| Internal metrics such as the R&D Automation Index | `/retro`'s weekly metrics (lines of code are not counted) |
| Skills start in a sandbox and reach the marketplace only once people use them | A new skill is tried in one project first and moves to `~/.claude/skills` once it proves useful |
| Revisit shipped features after each new model release | `/refresh` |

## 3. A task from start to finish

| Step | Who and which model | What you do | Cost control |
|---|---|---|---|
| 0. `/product`, `/architecture` (now and then) | The main session, at your model and effort; it reads the code itself | Answer the product interview; approve the product rules, architecture rules and recipes | Once per project, then small updates; `/architecture` uses a lot of context, so `/clear` afterwards |
| 1. `/spec` (in a fresh session) | The main session, at your model and effort | Answer product questions (at most 3 for S/M; an interview, one topic at a time, for L or vague requests); approve the card of an M or L task, and any new architectural pattern | The main session reads the relevant code itself, and the scout only runs exhaustive searches |
| 2. The plan (M and up) | The main session, after `/clear`; raise the effort for this session if you want a deeper plan | Read the phase plan (about 150 lines at most, each phase naming the recipe it follows), approve or correct it | Side tasks that need the big picture run as a fork, which reuses the prompt cache |
| 3. `/phase` (once per phase) | test-author writes this phase's tests first, then the main session implements it by the reference file (both on the default model) | Read the test names and assertions: this is the highest-leverage review; in shared repos you commit yourself | The Stop hook verifies automatically; the phase is compared with its reference file before the commit; the review gate measures only this phase's diff |
| 4. `/wrap` (after the last phase) | The main session plus the runner; in `/secure`, security-reviewer reviews the whole branch in a fresh context | Read the security review report, `ship.md` and the diff of high-risk paths | Code review already happened in each phase; the security review runs once per task |
| 5. `/learn` | Default model | Approve changes to memory and rules | At most 5 per run |

When context usage passes 50–60%, or you are leaving for more than an hour, run `/handoff` and then `/clear`. When the new session starts, the SessionStart hook loads the task card (with its Change log), the current phase and progress automatically. When a requirement changes mid-build, Claude sorts the change first (see §18.4).

### Example: a date-range filter for the order list (Angular + ASP.NET Core)

1. Run `claude -w order-filter` in a terminal. Claude Code creates a separate worktree and branch.
2. `/spec add a date-range filter to the order list`. Claude asks just one product question: "When the range is empty, show everything or the last 30 days?" After you answer, it writes a task card with four acceptance criteria.
3. `/clear`, then ask for the plan. Claude proposes three phases: from and to parameters on the API plus the EF Core query; an Angular date component with signal state; wiring them together and verifying end to end. Once you approve, the plan is saved as `plan.md`.
4. `/phase` (phase 1). test-author writes only phase 1's .NET endpoint tests, all failing for now; you spend two minutes on the test names. During implementation, before each turn ends, the Stop hook runs `dotnet build` on changed `.cs` files; on failure, Claude fixes it itself. The review gate measures 120 changed lines in this phase and no high-risk paths, so code review is skipped. This is a team repo, so Claude writes this phase's commit to `ship.md`, and you commit it yourself.
5. `/phase` (phases 2 and 3). The same loop; for Angular files, the Stop hook runs eslint and `ngc --noEmit` (type-checking the templates too).
6. `/wrap`. `ng test`, `ng build` and `dotnet test` all pass. In `/secure`, security-reviewer reviews the whole branch: it traces the new endpoint (who can call it, and whether the query returns only the orders the caller is allowed to see), lists the rules it verified, and finds nothing. `snap.mjs` captures desktop and mobile screenshots; the PR description and the metrics line go into `ship.md`, and you push and open the PR yourself. In a personal repo you can use `/wrap pr`, and Claude asks you once before the commit and once before the push.
7. `/learn`. Claude records a lesson, "Normalize EF date comparisons to UTC first", with category `api-contract` and pattern `ef-utc-dates`, and proposes adding one line to `.solo/rules/dotnet.md`.

## 4. Layers of memory and knowledge

The principle: the more often a layer is loaded, the shorter it must be; the more specific a piece of knowledge, the later the layer it belongs in.

| Layer | Location | Loaded when | What goes in | What stays out |
|---|---|---|---|---|
| Personal | `~/.claude/CLAUDE.md` | Every session | Language, communication style, general principles | Any project detail |
| The team's project layer | `CLAUDE.md` in the repo (if the team has one) | Every session | The team's conventions | The kit never edits it |
| Your project layer | `CLAUDE.local.md` | Every session | Commands, a directory map, workflow, Gotchas | Rules a linter can check |
| Product rules | `.solo/product.md` (imported by `CLAUDE.local.md`) | Every session and every custom subagent | Roles, core flows, product rules (P1…), what it does not do; about 120 lines at most | A feature list, one feature's rules |
| Requirements index | `.solo/requirements/index.md` (imported by `CLAUDE.local.md`) | Every session and every custom subagent | One line per feature: its file, name and keywords; the formats | The rules themselves |
| Requirements | `.solo/requirements/<feature>.md`, `sources/`, `.solo/questions.md` | When the prompt hook or a skill points to them (§20) | Each feature's rules as they stand now (id · source · status), the sources as received, open questions | Tasks, implementation details, old values (records, §21) |
| Architecture rules | `.solo/architecture.md` (imported by `CLAUDE.local.md`) | Every session and every custom subagent | Rules (A1…), the recipe and reference file for each kind of change, the module that owns each core decision, known deviations (patches kept on purpose); about 200 lines at most | A directory tour, anything the code already shows |
| Framework rules | `.solo/rules/*.md` (imported by `CLAUDE.local.md`) | Every session | Framework and language rules | Rules for the whole project |
| Workflows | `~/.claude/skills/*/SKILL.md` | When called; for user-invoked-only skills, not even the description is loaded | Steps for doing things | Project facts |
| Task state | `.solo/tasks/<slug>/` | SessionStart injects the task card, the current phase and progress | spec, plan, progress, evidence of the tasks in progress | Long-term knowledge |
| Mistake counts | `.solo/ledger.json` | Queried through the CLI | Count per mistake (pattern), trend per category, and the latest lesson | The rules themselves |
| Threat model | `.solo/security.md` | Read by `/secure` during a review | Assets, roles, trust boundaries, entry points, rules that must hold, pitfalls | Generic security advice |
| Architecture decisions | `.solo/decisions.md` | Read by `/spec` before planning | The decisions in effect: decision, reason, rejected options | Implementation details, replaced decisions |
| Records | `.solo/history/` | Only when you ask about the past, or when the current files leave a question open; `/retro` reads the shipped tasks' metrics (§21) | The decision log, answered questions, the old values of rules, shipped tasks; appended, never edited | What holds now |
| Auto memory | `~/.claude/projects/<project>/memory/` | First 200 lines of MEMORY.md, every session | Notes Claude keeps for itself | Rules that need your review |

Auto memory is a built-in Claude Code feature. The split with `/learn` is this: auto memory holds the notes Claude jots down for itself, while `/learn` produces formal rules you have approved. `/refresh` reminds you to check the size of auto memory with `/memory`.

What the kit keeps resident in context (the `CLAUDE.local.md` template, the imported framework rules, the stub versions of `product.md` and `architecture.md`, the requirements index with no features yet, the descriptions of the four auto-invocable skills and of the four subagents) totals about 3,000 tokens (estimated as characters divided by 4; about 600 of them came with the requirements layer, and each feature adds one index line of 30 to 60). For comparison, the Claude Code team's own CLAUDE.md is about 2,500 tokens. Once `product.md` and `architecture.md` are written, every session carries roughly 3,000 to 5,000 tokens more. That is a deliberate trade: every session and subagent starts from the same rules in exchange, which is why both files have a line cap and `/refresh` prunes them.

## 5. Verification and quality

### 5.1 Layered checks

| Layer | Trigger | What it runs | Time | Token impact |
|---|---|---|---|---|
| PostToolUse hook | Every file edit | Formats that file; optional token-guard | Usually 1 to 2 seconds | 0 when there is no violation |
| Stop hook | End of each turn that edited files, or that changed what the checks verify | Lint, typecheck and related tests on the changed files; the test guard checks whether tests got weaker, the patch guard whether changed lines add a patch, and the check guard whether the turn changed the checks themselves | Seconds to tens of seconds | Error lines, only on failure |
| `/check` | Before calling anything done | Full lint, tests, build; UI screenshots | Minutes | Summary only |
| `/phase` | Each phase | This phase's tests and quick checks; the review gate measures only this phase's diff, and `/code-review` runs only when the diff is large or risky | Depends on the phase's size | Reviews run only when needed |
| `/wrap` | Once per task | Full check, test guard, a review of changes not yet reviewed, `/secure` (a security review of the whole branch), and a check against the architecture decisions | Minutes | One security review per task |
| `/sweep` | Weekly | Dead code, dependencies, TODOs | Depends on the project | At most 20 candidates |

### 5.2 Ten mechanisms that keep checks trustworthy and cheap

1. **Summarized output.** The check runner hands Claude only the error lines (with one line of context) and the log path; everything else goes to `.solo/logs/`. When Claude needs more, it reads the log itself.
2. **Retry cap.** The Stop hook blocks at most three rounds in a row. If it still fails after the third round, it lets Claude stop and pauses checking until the next edit, so an error that cannot be fixed doesn't keep burning usage.
3. **Baseline.** Legacy projects often start with many lint and type errors. After `--update-baseline`, the Stop hook blocks only new errors. The baseline is keyed by the text of the error message, without line numbers, so when code moves up or down, old errors are not mistaken for new ones.
4. **Subagent edits are not tracked.** Tests written by test-author are supposed to be red, and prototypes from prototyper are throwaway by design, so the Stop hook never asks the main session to fix them.
5. **token-guard looks only at changed lines.** It uses `git diff HEAD` to find the lines that differ from HEAD and reports violations only on those lines. Hard-coded colors already in an old file are not charged to this edit, so Claude doesn't wander off fixing a pile of things unrelated to the task. To audit a whole project, run `node .solo/engine/token-guard.mjs <files>` by hand.
6. **Telling "the environment is broken" apart from "the code is wrong".** When `node_modules` is missing or half-installed, every check fails with `Cannot find module '...node_modules...'`. Editing code can't fix that, and if Claude were blocked as usual, it might edit code anyway, or run `npm install` and rewrite the team's lockfile. So the runner labels these failures `ENV` and attaches the correct restore command (`npm ci`, `pnpm install --frozen-lockfile`, `dotnet restore`). When the only failures are environmental, the Stop hook doesn't block Claude and tells you which command to run instead, and `--update-baseline` never records environment failures as known issues. The installer already checks that the entry file of each direct dependency exists, to catch the problem early, and every command that adds or removes a dependency is in the ask rules.
7. **Checks may not change files.** Team lint scripts often carry `--fix` (this was actually encountered in a team repo), and running one as-is rewrites the team's files. So when the installer finds a script that changes files (`--fix`, `--write`, `-u`), it never runs it as-is: a single eslint or ng lint call is run with `--fix` removed, and anything else falls back to plain `eslint .`. The runner also compares the diff of tracked files against HEAD before and after each step; if any file differs afterwards, that step fails and lists the changed files (`CHANGED FILES`), and the Stop hook hands it to you instead of blocking Claude. A guard of the same kind: when the test runner can't even load the tests (for example Karma's `Found 1 load error`), not a single test ran, and that result must not go into the baseline, or the step would turn green with zero tests. The report marks it `SUITE DID NOT RUN`, and you can disable the step for now with `disabledSteps`.
8. **Visible cost.** The Stop hook runs on every turn, so the PASS message lists how many seconds each step took. If a step is slow on every turn (for example over 20 seconds), move it from `stop` to `full`, so that it runs only in `/check` and `/wrap`.
9. **Looking at the diff when the checks pass.** The cheapest way to turn a check green is a patch: `as any`, `@ts-ignore`, `eslint-disable`, `#pragma warning disable`, a catch that swallows the error. A passing check cannot see one, and the rule against it used to be prose that appeared only when a check failed. So the Stop hook also runs the patch guard over the lines this turn changed (lines already in HEAD were not this edit's decision, and test files are the test guard's): a new patch blocks once and asks for the fit check (§19), and after that the PASS message keeps listing the file. What it looks for has two layers, because whether a line is a patch depends on the architecture: the kit's own list of ways to silence a check, and the patterns the project's architecture rules declare (§19.3). Like the test guard, it is a text match with no token cost.
10. **Guarding the checks themselves.** Everything above trusts the checks, and what they cover is decided by files they do not check: the steps and the ignore and allow lists in `.solo/config.json`, the known issues in `.solo/baseline/`, the scripts in `.solo/checks/`, and the engine. These files are private, so git shows no diff for them, and the Stop hook ignores `.solo/`. Switching off the step that fails, or recording today's failures as known, turned everything green and left no trace; `--update-baseline` was even pre-approved, by the allow rule for the kit's own scripts. So the check guard records these files when a turn begins (in the prompt hook) and compares when it ends. It compares the state of the files instead of listening for edit events, because a file changed through a shell command produces no such event. A change blocks once and is listed item by item (the step removed, the entry added to a list, the number of known issues), then stays in the message you see until your next message, and `--update-baseline` moved to the ask rules. It guards against the shortcut, not against sabotage (§13).

### 5.3 The rule escalation ladder

| Rung | Form | Cost each time | Reliability |
|---|---|---|---|
| 1 | Said once in conversation | Only in the moment | Works only in the moment |
| 2 | One line in `CLAUDE.local.md` | Tokens in every session | Depends on the model remembering |
| 3 | `.solo/rules` or a skill's Gotchas | Rules cost tokens every session; a skill only when called | Depends on the model remembering |
| 4 | Lint rule, test, check step, hook | 0 tokens | Runs every time |

A rule starts on a low rung and moves up only when the ledger shows it recurring. Once it reaches rung 4, the prose on rungs 2 and 3 is deleted.

### 5.4 Security review: one careful pass over the whole change

The built-in generic security scan ran more than ten times on a real project and never found anything; that project's real authorization hole (a screen that was not wrapped in the protected layout, so anyone could open it without signing in) was caught by code review instead. The problem was not how often the scan ran, but that it didn't know this project's attack surface. So `/secure` works like this:

- **The project's own threat model** (`.solo/security.md`): assets, roles, trust boundaries, every entry point, the rules that must hold (and whether each one has a mechanical check), and pitfalls. The first run builds it from the code and writes it only after you approve; every later review fills in what is missing.
- **One reviewer, looking at the whole branch:** In a fresh context, security-reviewer first lists every entry point and trust boundary that the change adds or touches, including existing code that the change depends on or exposes. Then it traces each one from end to end: who can call it, whether the check runs on the server or only on the client, what data it touches, and what it returns or stores. Finally it looks for attacks that only work in combination, such as a new endpoint plus an existing query, one role reaching another role's data, or replays and races across steps.
- **Deliberately not split up:** If the review is split into several small reviews by vulnerability class or by file, each reviewer sees only its own slice, and a hole that appears only where the pieces meet belongs to no one; a class that is not on the list is never reviewed at all. The only benefit of splitting is focused attention, and this review gets that another way: it is organized around entry points, and it adds a deeper review only for high-risk points it can't confirm.
- **Evidence:** Every finding must come with a concrete attack (what request to send, which line lets it through); if that can't be written, it doesn't count as a finding. The report must also list the rules it verified and found to hold, so 0 findings means "all of these were checked". The main session then tries to refute each finding in turn.
- **Repeated rules go to the machine:** When the same rule is violated three times (a pattern in the ledger), it becomes a check script, so that the review's attention stays on the whole picture.

The cost is that the strong model reads the whole branch once per task, and on a large branch its attention thins out, so tasks have to be kept small (the phase loop) and repeated rules mechanized. It runs once, at `/wrap`; if you want an earlier look, you can run `/secure` by hand at any time, and it always looks at the whole picture so far.

## 6. Compute budget (Max 5x)

### 6.1 Facts (per the official docs, 2026-09; models and prices rechecked on 2026-09-29)

- For Pro, Max and Team, Claude Code's default model is Opus 5.6 (2026-12), with effort set to medium by default. The kit sets neither the model nor the effort, in the session or in any skill, so these defaults apply until you change them with `/model` and `/effort`.
- A skill's `model` and `effort` hold only for the turn the skill starts in. Measured on 2026-12-26 (Claude Code 2.1.358): a skill with `model: haiku` and `effort: low` ran its turn on Haiku at low, and the turn after a plain-text answer ran on the session's model at the session's level. Until then the kit's skills set both (Opus for the four analysis skills, an effort for fifteen), on the reading that a skill's values hold while the skill runs. In practice `/spec` asked its questions on Opus at max and then wrote the card at the session's settings, and on a skill's first turn its level replaced the one you had chosen, up or down. So the skills set neither now, and the level is yours. Per the documentation, a level typed after `/effort` is saved for that model, `effortLevel` and `modelSettings` accept up to `xhigh`, and `max` lasts for one session or comes from the `CLAUDE_CODE_EFFORT_LEVEL` environment variable; it also warns that max can show diminishing returns and is prone to overthinking. Three more measurements from that day: a skill that changed the effort did not make the next request miss the prompt cache (Haiku 5.5); the turn after a model change wrote most of the conversation to the cache again; and a top-level `effortLevel: xhigh` in user settings did not reach Fable 5.2 (headless sessions ran at medium), so check with `/effort status` rather than the settings file.
- `opusplan`: Opus in plan mode, Sonnet the rest of the time (Sonnet 5.5 since 2026-09-28). When usage is tight, you can use `/model opusplan`. A skill does not run in plan mode, so with no model set in the kit's skills, `/spec` and `/architecture` run on Sonnet under `opusplan`.
- API prices (per million tokens, input/output): Fable 5.1 $10/$50, Opus 5.5 $4/$20, Sonnet 5.5 $2/$10, Haiku 4.5 $1/$5 (200K context, still the latest Haiku). How subscription usage converts to these prices has not been published, so API prices are only a rough guide.
- The official advice is to start most work with Opus 5.5, and to use Fable 5.1 only for high-intensity reasoning, long-running agentic work, or when Opus at a higher effort is still not enough.
- The built-in Explore subagent now inherits the main session's model (capped at Opus) instead of always using Haiku.
- Subscription usage is measured in two windows: 5 hours and weekly. The statusline shows context usage, the usage percentage of both windows, and when the 5-hour window resets.
- On subscription plans, the prompt cache lives about one hour. After more than an hour without interaction, the first message has to process the whole context again. `/compact` is itself one large request; `/clear` uses no usage.
- Switching models invalidates the prompt cache (advisor is the exception). So a cheaper model only makes sense in a fresh context, such as a subagent or a new session. If you switch the main model to Haiku in the middle of a long conversation, it has to reread the whole uncached context, which can cost more than continuing with the already cached Sonnet.
- ultracode, `/batch` and agent teams all consume a lot of tokens; the official docs say that with teammates working in plan mode, agent teams use about 7 times as much as a normal session.

### 6.2 Daily discipline

1. **Model and effort:** Yours to set; the kit changes neither (§6.1). A wrong blueprint is the most expensive mistake, so the sessions worth a higher level are the ones that write a task card, a plan or the architecture rules, and each of those runs once per task or project. Whether a higher level gives better plans is not measured yet; watch plan rework in `/retro`. When usage is tight, use `/model opusplan`. After getting stuck on the same problem twice, raise the effort first (xhigh), and switch to a stronger model only if that is still not enough.
2. **Context:** At 50% to 60% usage, run `/handoff` and then `/clear`. After more than an hour away, `/clear` first when you come back. Ask small questions unrelated to the task with `/btw`, so they stay out of the conversation history.
3. **Parallelism:** At most 2 implementation sessions at once, each in its own worktree, plus optionally 1 light session for specs or reviews.
4. **Window rhythm:** Put planning that needs Opus early in the 5-hour window. When the 5-hour window passes 80%, switch to reviewing, writing code by hand, or learning mode. When the weekly window is already past 70% by midweek, work on one thread only and skip `/proto`.
5. **Avoid by default:** ultracode, `/batch`, agent teams, Fable as the default, a review on every push, advisor turned on by default.
6. **Measure:** Use the attribution in `/usage` to see which skill or subagent uses the most. Run `/insights` once a month to see friction across sessions, keeping in mind that it uses usage too.

## 7. Parallelism, worktrees and the private install

### 7.1 Worktrees

`claude -w <name>` creates a worktree in `.claude/worktrees/<name>/` on a branch named `worktree-<name>`. A worktree is a fresh checkout and can't see uncommitted files, so the installer creates `.worktreeinclude`, which lists the kit's private files (engine, config, rules, ledger, `CLAUDE.local.md`, `.claude/settings.local.json`); Claude Code copies them over when it creates a worktree. `.worktreeinclude` itself is excluded from git too. If the team already has its own `.worktreeinclude`, the installer leaves it alone, and you should work in the main checkout.

Each hook command is a small launcher: it walks up from `CLAUDE_PROJECT_DIR` (the folder the session started in) looking for `.solo/engine/`, runs the matching hook if it finds one, and does nothing otherwise. So hooks also work when VS Code is opened on a subfolder (for example `frontend/`). According to the official docs, Claude Code started in a subfolder still reads `.claude/settings.local.json` at the repo root, and SessionStart reminds Claude to run the kit's commands from the root. Hooks read the `cwd` in their input, so inside a worktree they check the worktree's files. Paths are compared in their real spelling, so a repo opened through a junction, a symlink or an 8.3 short name behaves like one opened directly.

Each worktree needs its own dependencies installed (for example `node_modules`), which costs time and disk space; pnpm's shared package store lowers that cost. The tasks worth running in parallel are independent ones, for example a feature plus a bug fix; splitting one feature across several sessions usually costs more in coordination than it saves. Boris runs 5 local sessions plus 5 to 10 web sessions at once, but on Max 5x the sensible ceiling is 2 implementation sessions plus 1 light session.

### 7.2 Private install: the kit stays out of version control

The goal is that you can use the kit in a repo your whole team pulls, without anyone seeing it. It works in three parts.

1. **Where files live.** Skills and subagents live in `~/.claude/`, entirely outside the repo. Inside the repo there are only `.solo/` (engine, config, rules, ledger, decision log, task state), `CLAUDE.local.md`, `.claude/settings.local.json` and `.worktreeinclude`, plus a prototype folder once you have used `/proto`. `CLAUDE.local.md` and `settings.local.json` are personal files defined by Claude Code itself, which teams by convention don't commit. If a repo does track `.solo/`, `CLAUDE.local.md` or `.claude/settings.local.json`, the installer stops before writing anything.
2. **How they are hidden.** These paths are written to `.git/info/exclude`. It works like `.gitignore`, except that it exists only in your clone and is itself never committed or pushed. So `git status` doesn't show these files, and `git add -A` doesn't add them. The installer modifies no tracked file (including `.gitignore`); it runs `git status` before and after installing and prints the comparison.
3. **Staying out of the team's way.** If the team later commits its own `CLAUDE.md`, `.claude/settings.json` or `.claude/skills/`, you pull as usual without conflicts, and the instructions and hooks from both sides apply together. When the repo has no Prettier config file, the installer turns format-on-edit off by default, so that changing one line never reformats a whole file and fills your teammates' PR diffs with formatting noise.

The cost is that the private files have no version history. `/learn` still shows you a diff before changing a rule, but afterwards git has no history of it. If you want history, you can `git init` a repo of your own inside `.solo/`; it lives in an excluded folder and doesn't affect the team's repo.

Two places also mean two moments of update. The skills are installed once per computer and the engine once per repo, each by its own run of the installer, so they can end up several versions apart, and a new skill then calls an engine command that the repo's engine does not have. The installer records the kit version, a hash of everything it installs, next to the skills (`~/.claude/solo-kit.json`) and next to each engine (`.solo/engine/kit.json`), and only when every kit file of that layer is this version's. The SessionStart hook compares the two and says so when they differ, with both install dates and the command that updates both. An install from before this record has nothing to compare.

### 7.3 Shared-repo mode

The private install keeps the kit's files out of version control, but the kit's behavior can still reach things the team sees: `/wrap` commits and pushes, `/sweep` commits, a formatter can reformat a whole file, and token-guard suggests adding comments to the code. So the installer looks at the last 200 commits: if any author is not you (judged by `git config user.email`), it writes `"shared": true` to `.solo/config.json`. A project where only one colleague writes code counts too. On a new computer without `user.email` set, every author counts as someone else, which errs on the safe side. You can also set the mode directly with `--shared` or `--personal`. In a shared repo:

- `/wrap` defaults to `manual`: checks and review run as usual, but it only writes the file list, commit plan and PR description to `.solo/tasks/<slug>/ship.md`, and runs no git command that writes. `/wrap commit`, `/wrap pr` and `/wrap direct` are explicit requests, and commit and push still ask you first.
- At the end of each phase, `/phase` only writes that phase's commit to `ship.md`, and asks you to commit before it starts the next phase.
- `/sweep` doesn't commit or switch branches; it records each group of deletions and a suggested commit message in `.solo/`.
- The PostToolUse hook computes "which lines of this file differ from HEAD" before and after formatting (both times in HEAD's line numbers, so the two can be compared directly). If the formatter changed lines that nobody had touched, more than 3 lines away from this edit, the file is restored to its pre-format content. Files whose formatting was already consistent get formatted as usual; an old file with inconsistent formatting doesn't turn into a whole-file diff because of a one-line change. Both cases were verified with real Prettier 3.
- token-guard never asks for `token-guard-ignore` comments; a raw value kept on purpose is reported only once per session.
- Mechanical checks produced by `/learn` are written only to `.solo/`; changes to the team's lint config, CI or tests only become suggestions for you.
- The `/proto` prototype folder is excluded from git, and the few lines that wire prototypes into routes are reverted once a direction is chosen.
- `CLAUDE.local.md` gets one extra rule: follow the team's existing conventions, and never add kit-specific comments to the code. "Never commit or push unless you explicitly ask" is there in every repo.

All of this is covered by `selftest.mjs`. It creates a simulated remote repo and two clones, and confirms that after installing, `git status` is empty, `.gitignore` is unchanged, `git add -A` adds no kit file, the prototype folder is invisible, and your pull still succeeds after a teammate commits their own Claude settings. It also tests that someone else's commits switch shared mode on automatically (including a project that only one colleague writes), that only your own commits mean personal mode, that `--shared --reconfigure` switches modes, that the installer writes nothing when the repo tracks a personal path, and the formatter revert and token-guard behavior in shared mode. The selftest runs git with an empty config of its own, so the global git settings on your computer can't affect these results.

### 7.4 A pull can overwrite excluded files

git treats ignored files as expendable. If a teammate ever commits a file named `CLAUDE.local.md` or `.claude/settings.local.json`, your `git pull` replaces your private version with the team's without warning (tested on git 2.43). So the SessionStart hook backs up both files to `.solo/backup/` every time, and as soon as they become tracked files, it tells Claude to mention it in the first sentence of its reply. `/learn` and `/refresh` check this too, and never edit a `CLAUDE.local.md` that the team already tracks.

## 8. Security and permissions

Max plans default to auto mode, where a classifier reviews every action. The kit's settings add three layers of rules on top. They are written to `.claude/settings.local.json` and apply only to you.

- **deny:** Reading `.env`, `.env.local`, `.env.*.local`, `.env.production`, `*.pem`, `*.pfx`, `*.p12` and the `secrets/` directory is forbidden, as are all forms of `git push --force` and `git push -f`. `--force-with-lease` is not forbidden, but every push asks you first.
- **ask:** Recording a baseline (`check.mjs --update-baseline`), commit, push, `git reset --hard`, `git clean`, `git rebase`, deleting branches, merging PRs, publishing packages, `dotnet ef database`, `DROP TABLE`, `DROP DATABASE`, `TRUNCATE TABLE`, AWS delete and terminate commands, and adding or removing dependencies (`npm install`, `pnpm add`, `dotnet add` and so on) all ask you first. The official docs state that ask rules still apply in auto mode.
- **allow:** The kit's own scripts, plus `git add`, `git switch` and `git worktree list`. According to the official docs, auto mode checks the allow, ask and deny rules first and decides matching actions directly without sending them to the classifier, which also saves classifier calls. Auto mode automatically disables allow rules that are too broad (such as `Bash(*)`); a disabled rule falls back to the classifier, and nothing stops working.

Each of these rules that is written for Bash is installed a second time for the PowerShell tool. On Windows, Claude Code can run commands through that tool, and a rule written for Bash does not apply to it: on Claude Code 2.1.358, with `Bash(git log *)` denied the same command still ran through PowerShell, and with `PowerShell(git log *)` denied it was refused. The installer generates the second rule from the first, so `kit/settings.json` lists each rule once and the two cannot drift apart. The same check showed that an ask rule wins over an allow rule matching the same command, which is what lets `--update-baseline` ask while the other check commands stay pre-approved, and that `Read(**/.env)` in deny also stops PowerShell's `Get-Content`.

`.claude/` is a protected path in Claude Code, so when Claude modifies `.claude/settings.local.json`, the change goes to the classifier or to you. The rules and config in `.solo/` are not on a protected path, so `/learn` and `/refresh` are both required to show you a diff and wait for your approval before writing. This replaces the predecessor harness's formal amendment process. The check guard (§5.2) reports any change made during a turn to the config, the baselines, `.solo/checks/` or the engine, whichever tool made it.

All of the kit's own git commands are read-only and run with `GIT_OPTIONAL_LOCKS=0`: `git status` doesn't refresh the index, so a statusline refresh never competes for `.git/index.lock` with git that you (or VS Code) are running. VS Code's background git uses the same setting.

A limitation to know: the official docs state plainly that Bash rules match command text and are not a security boundary; the same program invoked a different way can get around them. Auto mode's classifier is the second line of defense. After a week of use, you can run the built-in `/fewer-permission-prompts` to build a safe allowlist from your history.

## 9. The learning and maintenance loop

| How often | Action | Purpose |
|---|---|---|
| End of each task | `/learn` | Record lessons, mark which mistake (pattern) each one is, and decide which layer they belong in; escalate to a mechanical check when the same mistake occurs a third time |
| Each task's `/secure` | Write newly found entry points, rules and pitfalls back to `.solo/security.md` | Let the threat model grow with the project |
| Every Monday | `/retro` | Find one bottleneck from the git log and the ledger, pick one experiment |
| Every Friday | `/sweep` | Delete dead code and unused dependencies |
| New model or major release | `/refresh` | Delete patch rules that are no longer needed |
| A new skill proves useful in one project | Move it to `~/.claude/skills` | Make it available to every project |

`/retro` measures tasks shipped, the time from start to ship for each task (the metrics line in `ship.md`), review and security findings fixed before shipping, escaped bugs (ledger entries whose source is `escaped`), fix or revert commits (a rework signal), and mistakes that keep recurring. The metrics deliberately leave out lines of code: Anthropic itself notes that the 8× merges per engineer are counted in lines and "almost certainly overstate" the real productivity gain.

## 10. Human skills

Anthropic's internal survey from December 2025 recorded several costs: people worried that when output gets too easy, it becomes harder to really learn things; about 80% to 90% of the questions people used to ask colleagues now go to Claude, and senior engineers noticed juniors coming to them less often; more than half said only 0% to 20% of their work could be fully handed to Claude.

The one-person version has four countermeasures:

1. **Learning mode.** The personal CLAUDE.md template defines a trigger: when you say "教我" or "learning mode", Claude doesn't write the answer; it guides you with questions while you write the code, then reviews it.
2. **Keep writing by hand.** If you still need to pass technical interviews, or want to keep the skill, write the core logic of at least one task a week yourself, such as state management, an async flow or a data structure.
3. **Understand before you approve.** Approve plans and tests only when you understand them; where you don't, ask Claude to explain the mechanism instead of accepting it as is.
4. **Keep the final responsibility.** Boris explains why Anthropic still hires engineers: someone has to prompt these Claudes, talk to customers, coordinate with other teams, and decide what comes next. On a one-person team, all of that is your job.

## 11. Lineage: agent-harnesses

Solo AI Team is the successor to [`claude-quality-harness-v3`](https://github.com/yapeepee/agent-harnesses/tree/main/claude-quality-harness-v3) in [agent-harnesses](https://github.com/yapeepee/agent-harnesses). v3 keeps long autonomous sessions on quality with 4 review agents (arch-guardian, decision-keeper, token-auditor, slop-critic), 3 hooks, a constitutional layer (SPIRIT / TASTE / SUNSET), 12 golden fixtures and a verdict ledger. The kit keeps v3's core principle but changes where mechanisms come from: a mechanism is built when the ledger shows a mistake recurring, instead of everything being resident from the start.

| v3 component | What happened to it | Where it lives here | Why |
|---|---|---|---|
| "Strong model at compile time, weak model at run time" | Kept, and adjusted to model prices | Model split: work that needs judgment uses the strong default model (planning, tests, security review), searches and prototypes use Sonnet, and the most frequent judgments go to zero-token scripts | The split follows how much the judgment matters, not a hard-coded price list |
| Token enforcement (the token-lint hook, including detection of Angular styling workarounds) | Reshaped | `token-guard.mjs`, optional | Rewritten as a zero-dependency Node script; supports Tailwind v4 arbitrary values; treats custom properties as token definitions; checks `<style>` in HTML as CSS; looks only at changed lines when editing; excludes `assets/` by default; ignore comments survive Prettier moving them |
| Verdict ledger | Reshaped | `.solo/ledger.json` plus ESCALATE | Its purpose changed from "record verdicts" to "decide when to mechanize" |
| Golden fixtures | Kept as an escalation option | One of `/learn`'s mechanical-check options | For features with stable output, a golden or snapshot test is the cheapest check |
| decision-keeper agent | Reshaped | `.solo/decisions.md`, read by `/spec` | A decision log doesn't need a resident agent |
| arch-guardian agent | Reshaped | Mechanical checks triggered by the ledger (for example dependency-cruiser, eslint-plugin-boundaries, NetArchTest) | An agent's judgment costs tokens every time and isn't stable |
| slop-critic agent | Reshaped | The built-in `/code-review` (medium and up includes cleanup suggestions), plus the ledger's `slop` category | The built-in feature gets stronger as Claude Code improves |
| token-auditor agent | Merged | `token-guard.mjs` | The same job is more reliable as a script |
| SPIRIT.md, TASTE.md | Condensed | 8 lines of principles in the personal CLAUDE.md; design taste goes into a UI project's rules or a design skill | A long charter is loaded in every session, and models follow concrete checks better than abstract values |
| Formal amendment process (precedents, amendments) | Dropped | `/learn` shows a diff first and writes only after you approve | The process cost more than it returned; if private files need history, start a personal repo inside `.solo/` |
| Python analyzer tools | Rewritten | Node scripts | Same language as the main stack, and no separate Python setup on Windows |

Existing skills can coexist. A design-reference skill can suggest UI directions during `/proto`. A skill that rewrites CLAUDE.md overlaps with `/learn` and `/refresh`; keep only one of them, so that two sources never rewrite memory at the same time.

## 12. Applying it to different projects

| Project type | What the installer detects | What you add |
|---|---|---|
| Angular 17 and up (tested on 22; Nx on 21) | stop: eslint (only if installed; templates too with `@angular-eslint/template-parser` or `angular-eslint`), `ngc -p <tsconfig> --noEmit` on the tsconfig each project in `angular.json` builds with (TypeScript plus template type checking), then the specs next to the changed files (`ng test --include`, added when exactly one project has a test target and its builder is one of Angular's own); full: lint, `ng test` (only when `angular.json` has a test target), `ng build`; `rules/angular.md`. In an Nx workspace (`nx.json`, no `angular.json`) the projects come from each `project.json`, and the tests run through `nx test <project>` and `nx run-many -t test` | The installer warns when ESLint or a test framework is missing; UI projects can turn on token-guard; with Playwright installed, snap can take screenshots |
| Angular below 17 | The legacy rules file; ChromeHeadless added for Karma | Run `--update-baseline` first |
| React (Vite) | The stop stage uses `vitest related` to run only related tests | Add `ui.routes` for your project |
| ASP.NET Core | stop: `dotnet build` only when a `.cs` file changed, then `dotnet test` on only the test projects that reference the changed project, directly or through other projects (no tests on Stop when a test project uses Testcontainers); full: `dotnet test` | If you use CSharpier, add it to `format` |
| Python | ruff and pytest are added only when detected | Adjust per project |
| Legacy systems without tests (for example Classic ASP) | An empty stack; hooks only track edits | Add a smoke command to `full`; write characterization tests first; spec, handoff and learn work as usual |
| Several frontends and backends in one repo | Each folder becomes its own stack; each file belongs only to the innermost stack | Check `root` in `.solo/config.json` |

## 13. Known limitations and trade-offs

- **The Stop hook adds seconds to tens of seconds to each turn.** In exchange you skip a round of "find the error by hand, then ask Claude to fix it".
- **The Stop stage runs only the tests next to the change.** Angular's `ng test` has no mode like `vitest related` that follows imports, so the Stop stage uses `--include` to run the specs that share a changed file's name; the specs of files that import it run only in the full stage. A test builder that is not one of Angular's own (such as `@nx/jest`) takes no `--include`, so its specs run only in the full stage. .NET works per project: the test projects that reference a changed project run whole. A repo whose test projects use Testcontainers gets no tests in the Stop stage: they need Docker and start their containers afresh on every run, so each turn would wait for a whole integration suite; the install note gives the step to add if you want them anyway. The typecheck uses `ngc` rather than `tsc` because only `ngc` checks templates; the cost is speed (see §15). With several projects in `angular.json`, ngc runs once per project, and its error paths start at that project's folder. If it's too slow, switch back to `tsc --noEmit -p tsconfig.app.json` in `.solo/config.json`, but then template errors surface only at `ng build`. Karma starts a browser on every run: if the PASS line shows `angular/tests` is slow on every turn, add it to `disabledSteps`, or move to the unit-test builder (Vitest). In an Nx workspace, nx caches test and build results: a step whose inputs, as the workspace's `nx.json` defines them, have not changed returns the cached result in under a second; to force a rerun, add `--skip-nx-cache` to that step in `.solo/config.json`.
- **The prompt hook matches words, not meaning.** It names a feature only when one of its keywords, or a source key it cites, appears in the prompt: a synonym nobody listed is missed (add it to the feature's index line), and a short or common keyword names the file too often. It never loads rules by itself, so a miss leaves the lookup to Claude rather than putting stale rules in context (§20).
- **The record checks see ids, statuses and dates, not meaning.** They catch an answered question whose rule still waits, a decision missing from the log or cited after it was replaced, and a task whose rules are not in place; they cannot tell whether a rule's wording carries the answer. A decision is cited by its date alone, so citing one of several made that day passes while any of them holds, and a `grep -r` over `.solo/` still reaches the history (§21).
- **Baseline matching is heuristic.** It is keyed by the text of the error message, so a new error in the same file with exactly the same message is treated as an old one.
- **Bash and PowerShell permission rules are text matching, not a security boundary** (see §8).
- **The Stop hook sees only files edited through Edit or Write.** A file changed by a shell command (`sed`, a code generator, a formatter run by hand) fires no edit event, so it never reaches the list the Stop hook checks: no fast checks, no test guard and no patch guard for it until `/check` or `/wrap` runs. Checked on 2026-12-26: after `sed` added `as any` and `rm` deleted a spec, the Stop hook said nothing; after an Edit of the same file, all three fired. Comparing the working tree with its state when the turn began, as the check guard does for the kit's own files, would close the gap; it is not built yet.
- **The check guard stops the shortcut, not sabotage.** It compares the kit's config, baselines, check scripts and engine with a snapshot taken when the turn began and kept in the temp folder. A turn that rewrites the engine can rewrite the guard, and one that rewrites the snapshot hides its change. It cannot tell who made a change either: a file you edit yourself while Claude works is reported as the turn's. `.claude/settings.local.json`, where the hooks are registered, is left to Claude Code's protected paths (§8).
- **Line endings must be LF.** The installer parses templates with `\n`-anchored regexes. For git clones, `.gitattributes` guarantees LF; a file copied some other way and converted to CRLF keeps the rules templates' front matter from being stripped.
- **The cost of the security review.** `/secure` has the strong model read the whole branch once per task, and on a large branch its attention thins out. The countermeasures are keeping tasks small (phases) and mechanizing repeated rules.
- **The phase loop and `/secure` have not been measured on real tasks yet.** They were derived from one real project's records (see §17); whether they work will show in `/wrap`'s metrics line and in `/retro`.
- **The patch guard is a regex.** It catches the patches that show on one line: the kit's own list (suppressions, empty catches, workaround comments) and the patterns the project's architecture rules declare. A special case no rule describes, a flag parameter or a near-copy of a function leaves no such mark; those rely on the fit check (§19) and on review.
- **Small phases skip code review.** A phase under `review.minLines` that touches no risky path is committed without a code review, and `/wrap` reviews only work that is still uncommitted, so a task made of many small phases can ship without any fresh-context review; the architecture comparison in `/phase` and `/wrap` is done by the session that wrote the code. Semantic patches, the kind no regex sees, rely on exactly that review. Measuring the threshold against the lines changed since the last review, instead of per phase, would close the gap; it is not built yet.
- **Scope of verification.** The selftest passed on Linux when the kit was built (67 checks at the time), all 82 checks passed natively on Windows 11 and on Linux on 2026-09-29, the 89 that include the patch guard passed natively on Windows 11 on 2026-10-02, the 102 that include related tests passed on macOS (Node 26) on 2026-10-23, the 103 that include the per-project Angular typecheck on 2026-10-27, and the 115 that include the requirements (§20) the same day, the 132 that include the records (§21) on 2026-11-03, the 134 that include Nx workspaces on 2026-11-09 (Node 24), and the 153 that include the renamed `/ship`, the PowerShell rules, the check guard, the kit version and the skills without a model or an effort natively on Windows 11 on 2026-12-26 (Node 22); CI runs every check on every push on Ubuntu and Windows × Node 18/22. The full workflow was also run on a real TypeScript project (eslint, tsc, vitest, Prettier) and on an Angular 22 project (§15). The installer and the checks, but not a whole task, were also run on a real Nx workspace with Angular 21 (2026-11-09). On macOS, only the selftest and the hand checks of the Stop stage's related tests have been run.
- **How much usage it saves is not yet quantified.** Measure it yourself with the attribution in `/usage` and the statusline.
- **The level of analysis is yours to set.** No kit skill sets a model or an effort (§6.1), so a session left at Claude Code's default runs `/spec`, `/architecture` and the security review at medium effort, and under `opusplan` they run on Sonnet. Raising the level for the sessions that write a card, a plan or the architecture rules is a habit, not a mechanism.
- **Claude Code changes fast.** Most features the kit relies on arrived after v2.1.2xx; run `claude update` before installing. It also takes names: 2.1.333 added a `/ship` of its own (commit, push, pull request) and stopped loading a personal skill of that name wherever its command is available. The changelog has no entry for it; the skills page of the documentation states the rule. The kit's `/ship` became `/wrap` (2026-12), and the selftest now fails when a kit skill uses a name Claude Code reserves.
- **Anthropic's published figures** (80% of merged code, 8× merges per person, 200% output growth) are mostly self-reported and counted in lines. This architecture doesn't chase them and doesn't use lines of code as a metric.

## 14. A four-week rollout

1. **Week 1, core only:** Install the kit, use a single session, and use `/spec`, the plan, `/phase`, the Stop hook, `/check`, `/handoff` and `/learn`. Watch how usage moves on the statusline.
2. **Week 2, add shipping:** Start using `/wrap` (the first `/secure` builds the threat model together with you), run two tasks at once in worktrees, and run `/fewer-permission-prompts` once.
3. **Week 3, add the advanced tools:** Start using `/proto` and `/bugfix`; turn on token-guard for UI projects and set up snap screenshots.
4. **Week 4, start the maintenance loop:** Run your first `/retro`, `/sweep` and `/refresh`, delete what you haven't used, and move skills that have proven useful to the personal layer.

## 15. Field test: a real Angular 22 project

The test ran in a Linux VM on a local clone of a team repo: Angular 22, with the frontend in a subfolder of the repo and `node_modules` linked to the original folder. Nothing in that repo was modified, and nothing was committed or pushed.

| Item | Result |
|---|---|
| Project detection | Correctly detected as an Angular 22 stack with the frontend subfolder as its root; the stop stage is `ngc --noEmit`, the full stage `ng build`; `rules/angular.md` applied |
| Tool warnings | The installer reported that the project has no ESLint, no test framework and no Prettier |
| Stop check on a clean tree | PASS, about 41 seconds |
| Deliberately calling a nonexistent `title()` in `app.component.html` | The Stop hook blocked; the message handed to Claude was about 700 characters: `error TS2339: Property 'title' does not exist on type 'AppComponent'`, with the template line number and the source component |
| After the fix | The Stop hook showed PASS; on the next turn without edits it didn't run at all |
| For comparison: `tsc --noEmit` only | About 23 seconds, but it missed the template error above |
| Whole-project token-guard audit (218 files) | 132 hits before fixing false positives; 102 after fixing the `<style>` and `assets/` false positives; 61 of those were `[style.*]` bindings in a page-builder renderer, which are legitimate in a page builder; 37 left with `styleBinding` turned off, concentrated in three places: global styles, an import tool and a gallery |
| Adding one hard-coded color to a `styles.css` that already had 9 old violations | Only the new line was reported |
| Review gate, SessionStart, statusline | All worked |

The field test also improved the kit itself: Angular switched to `ngc` for template-aware typechecking; `ng test` is no longer added when there is no test target; token-guard lost two kinds of false positives and now looks only at changed lines; and every git read got `GIT_OPTIONAL_LOCKS=0`, because during the test a `git status` inside the VM left an undeletable `index.lock` in that repo's `.git` (since cleaned up).

Reading the timings: 41 and 23 seconds were measured in a VM reading `node_modules` over a mounted disk, and native Windows is usually faster. Go by your own result from `node .solo/engine/check.mjs --stage stop --changed`.

Recommendations for projects like this:

1. Turn on token-guard, but for a page builder turn `styleBinding` off: `"tokenGuard": { "enabled": true, "rules": { "styleBinding": false } }`. Since only changed lines are checked, old violations don't get in the way of daily work.
2. Add ESLint (`ng add angular-eslint`), then rerun the installer with `--reconfigure` so that the Stop stage gains lint.
3. Add a test framework. Without tests, the checks can only prove that the code compiles, and `/phase` can't write tests first.

## 16. Five additions after comparing other workflows

In September 2026, the kit was compared against Anthropic's official best practices and the published workflows of a dozen or so practitioners (Mitchell Hashimoto, OpenAI, HumanLayer, Harper Reed, Kent Beck, Simon Willison, Armin Ronacher, Peter Steinberger, Addy Osmani, Superpowers, Beads, Ralph), together with research from METR and DORA and Birgitta Böckeler's assessment of spec-driven development. The kit already had most of these practices; the five below are new.

1. **Test guard** (`kit/engine/test-guard.mjs`). Kent Beck lists three signs that an agent should be stopped, and one of them is cheating: disabling or deleting tests to make them pass. The kit used to only ask Claude not to do this, in the text of the Stop hook's message; now it is a mechanical comparison. Changed test files are compared with HEAD, and fewer tests (including commented-out ones), new skip / only / focus markers, fewer assertions, or a deleted test file all count as "weakened". It understands the Jasmine, Jest, Vitest, xUnit, NUnit, MSTest and pytest styles, and a file moved with `mv` doesn't count as deleted. The Stop hook blocks only once for the same set of findings and asks Claude to restore the tests or explain why in one sentence; after that it lets the turn end, but the PASS message keeps listing those files so you see them before committing. `/wrap` runs it again over the whole branch with `--base auto` and writes the result to `ship.md`. It is pure text comparison: no tokens, and no need to run the tests.
2. **Code intelligence plugins.** `typescript-lsp` and `csharp-lsp` from the official marketplace let Claude see the language server's type errors right after each edit, without waiting for the Stop hook. They are installed in the personal layer, so the installer only checks whether they are present and lists what's missing under Notes. The TypeScript language server doesn't check Angular templates, so the Stop hook keeps `ngc`, and the Angular rules file also reminds Claude to read VS Code's Problems panel with `getDiagnostics`.
3. **An interview mode for `/spec`, and self-contained specs.** Following Anthropic's advice, L tasks and vague requests now get an interview with AskUserQuestion, one topic at a time. The spec template gained "files and interfaces", "estimated number of changed files" and "end-to-end check", so that a new session that never saw the conversation can implement from it. For M tasks, you `/clear` after the spec is written and then ask for the plan, which is written as phases, each listing the files it changes and the command that verifies it. This is HumanLayer's approach: the highest-leverage place to review is the plan, not the code.
4. **`.solo/inbox.md`.** Steve Yegge's Beads rule: write down any work longer than about two minutes instead of doing it on the spot. The kit used to say only "write it down, don't fix it in passing", without saying where; now Claude writes the problems it notices into this private file, and `/spec` (without arguments), `/sweep`, `/retro` and `/handoff` all read it. Full Beads creates a folder in the repo, which is too heavy for one person.
5. **Separate structure from behavior, and split changes that are too large.** Kent Beck's Tidy First rule is to commit structural changes (renames, moves, extractions) separately from behavioral changes, structure first. DORA 2025 lists "small batches" and "good version-control practices" as two of the seven capabilities that let AI pay off. So the commit plan in `ship.md` is split into a structural group and a behavioral group, and when a change reaches `review.splitLines` (400 lines by default), the review gate prints `SPLIT SUGGESTED` and `/wrap` proposes a split before continuing.

Five practices were deliberately left out, each for reasons of cost or risk: the Ralph loop (Huntley himself says he wouldn't use it on an existing codebase); Superpowers' pattern of one subagent per small task with a review of each (Max 5x can't sustain it); full spec-driven tools such as spec-kit and Kiro (Böckeler got 16 acceptance criteria from Kiro for one small bug fix); running 3 to 8 agents at once (review becomes the bottleneck); and letting the agent commit on its own (it conflicts with the shared-repo rules).

## 17. Revisions after the first real project (2026-09)

A real project (a mobile app plus a .NET API) finished four milestones with the kit. Its `.solo` records show that the workflow was slow, but the cause was not review itself; it was the five things below, and each one has been turned into a mechanism:

1. **Tasks were too big.** Plans were 24–54 KB; `/test-first` wrote the tests for all phases at once, so the code first compiled only after five phases were built; shipping came only at the end and had to be cut into four slices, and because the review gate measured against `origin/main`, each slice re-reviewed code that had already been reviewed. → `/phase` does one phase at a time, each with its own tests, review and commit; the review gate supports `--base HEAD`; plans are limited to about 150 lines; SessionStart brings in the current phase.
2. **The generic security scan did nothing.** It ran more than ten times without a finding, and the real authorization hole was caught by code review. → `/secure` (§5.4): one careful review of the whole branch, with the project's threat model as the full picture.
3. **scout miscounted, yet the plan was built on its summary.** There were 2 occurrences in the same file, and Haiku found only 1. → scout now uses Sonnet and returns only locations and the searches it actually ran, not conclusions; counts and "nothing else uses this" are confirmed by the main model with its own grep.
4. **The ledger escalated falsely.** ESCALATE fired in 5 categories, and only 1 of them actually became a mechanical check; the rest were mistakes that shared a category but were not the same mistake. → Escalation now counts patterns (the same mistake), and categories only show trends.
5. **Models were hard-coded to an outdated price list.** `opusplan` ran implementation on Sonnet, on the premise that Opus cost much more, so the first few milestones were most likely written by Sonnet 5. Once Opus 5.5 got cheaper and Sonnet 5.5 came out, that premise no longer held. → The kit no longer sets the session's model, test-author and security-reviewer inherit the main model, and a reinstall removes the old `opusplan`.

Also, the Stop hook's seconds per turn had never been recorded, so the PASS message now lists the seconds for each step. Whether these revisions work is judged from `/wrap`'s metrics line and from `/retro`, not by feel: in METR's 2025 study, developers felt 20% faster but were actually 19% slower.

## 18. The big picture: the main session, product and architecture rules, requirement changes (2026-09)

The revisions in §17 made the loop faster but left three problems: the scout brought back incomplete information, new features were not built the way existing ones were, and requirements changed mid-build. This section explains the mechanism behind each and what the kit does about it.

### 18.1 A subagent never sees the whole

A regular subagent starts with its own system prompt, the task message the main model writes for it, the CLAUDE.md files and git status. It does not see the main conversation, the files the main model has read, or the decisions it has made; the built-in Explore and Plan agents skip even CLAUDE.md. So a subagent knows only the slice its task message describes, and what it returns is a summary. A stronger model cannot make up for that, because what is missing is information, not ability.

Outside evidence points the same way:

- Anthropic says most coding work fits multi-agent setups poorly, because its steps depend on each other; multi-agent systems use about 15 times the tokens of a chat.
- Google Research (2026-01) found that on planning tasks that need strict sequential reasoning, every multi-agent variant it tested lowered performance by 39 to 70 percent.
- Cognition (2026-04) concluded that several agents may contribute ideas, but writes should stay with a single agent, and that a review agent with a completely fresh context works well.
- Claude Code's documentation recommends keeping work in the main conversation when planning, implementation and testing share a lot of context, and handing a subagent only work that produces verbose output, needs restricted tools, or can return a self-contained summary.

What the kit does:

- The main session reads the code and plans itself. Opus 5.5 has a 1M context on Max, so for a project of ordinary size the code a task touches fits.
- The scout only runs exhaustive searches (such as "every place that uses X"), returning locations and the searches it ran, not conclusions.
- A side task that needs the big picture runs as a fork: Claude starts one through the fork subagent type, and you can type `/subtask <task>` yourself. A fork inherits the whole conversation and reuses its prompt cache, so it costs less than a fresh subagent.
- Subagents stay only where independence is the point: test-author writes the tests (whoever writes the exam does not write the answers), code review brings fresh eyes, and security-reviewer does the security review.

### 18.2 Rules, not a tour

Understanding that must survive across sessions lives in `.solo/architecture.md` and `.solo/product.md`. Both are imported by `CLAUDE.local.md`, so every session, every custom subagent and the built-in `/code-review` (which follows CLAUDE.md) load them. What goes in matters: the 2026 paper "Evaluating AGENTS.md" found that repository overviews in context files did not raise coding agents' success rates and raised inference cost by more than 20 percent, while concrete instructions in those files were followed and helped most for a project's own non-standard practices. Therefore:

- `architecture.md` holds rules (A1…, each with its scope and whether a test, lint rule or review enforces it), the recipe and reference file for each kind of change, and the known deviations, not a directory tour. "Follow the pattern in file X" is also how Anthropic's best practices phrase it. About 200 lines at most.
- `product.md` holds roles, core flows, product rules (P1…), what the product does not do, and open questions, not a feature list. About 120 lines at most.

The first version of `architecture.md` comes from the main session reading the whole codebase itself, not from subagents reading it in slices, because reading in slices and merging the summaries is exactly how the big picture gets lost; only when the code does not fit in one context is the review split by stack.

### 18.3 New features follow the architecture

Whether a new feature follows the architecture is checked at three points, and the earlier a drift is caught, the cheaper it is to fix:

1. Before planning: the architecture-impact step of `/spec` names the recipe and reference file for each kind of change. A new pattern, a new dependency or an exception to a rule is put to you first; this is one of the two approval points.
2. During the work: `/phase` follows the reference file and compares the phase with it and with the rules before the commit. Before any patch, the fit check (§19) decides whether the change follows the owner, adjusts the structure first, or stays as a registered patch. Rules a tool can check are proposed as tests by `/architecture`: NetArchTest or ArchUnitNET for .NET, eslint-plugin-boundaries or dependency-cruiser for TypeScript. A rule that exists only in a document gets broken sooner or later; a rule that is a test does not.
3. Before shipping: `/wrap` compares the whole branch with `architecture.md`, and a new kind of change that will recur is proposed as a new recipe.

Another 2026 study, an ablation with two agents on real repositories, found that the context strategy did not measurably change correctness, and that failures came from the implementation itself: feature design, pattern selection and exact wiring. That is why the kit relies on explicit reference files, mechanical checks and review rather than on more explanation in context.

### 18.4 Requirements analysis and requirement changes

`/spec` used to be one card per task with no product-level background, so every task's interview started from zero. `/product` builds `product.md` through an interview, and every task card is then checked against its product rules. The layer is kept small on purpose: when Böckeler tried spec-driven tools, Kiro turned one small bug fix into 4 user stories and 16 acceptance criteria, and she would rather review code than that much markdown; BMAD users reported that the role agents share no context, so the human ends up as the coordinator. So there are no resident analyst, architect or PM agents here, only two short files and, besides the phase plan, two approval points: the card of an M or L task, and a new architectural pattern.

Requirements changing mid-build is normal, so the task card is a living document, not a contract. The rule is that every change goes into the card's Change log before the code changes, so tests and reviews always compare against the current version. Changes fall into three levels:

1. Inside the current phase, with no acceptance line changing: do it, and add one line to the Change log marked `in scope`.
2. It changes the scope or an acceptance line: update the Change log, the acceptance lines and their tests first, and re-plan only the phases not started; the current phase is finished and committed first, unless the change makes it moot.
3. It is really a new feature: it goes to the inbox for a later `/spec`.

Claude may only propose an acceptance change, never make one on its own, and SessionStart carries the Change log into new sessions.

### 18.5 What is not verified yet

These mechanisms rest on Claude Code's documentation and the outside research above. The selftest covers only their engine parts: injecting the Change log, the installer creating and importing the two files, and upgrading an older `CLAUDE.local.md`. Whether they make new features more consistent and plans less often redone will show in `/wrap`'s metrics line, the number of code-review findings, and `/retro`.

## 19. Patches and exceptions: the fit check (2026-10)

On large projects and over long chains of sessions, changes tend to go in as patches: a special case for one customer, a flag parameter, `as any`, a catch that swallows the error. Each one is small and passes every check, and together they make the next change harder. This section explains why the kit let them through, and the mechanism that replaces that.

### 19.1 Why patches pile up

The kit rewarded checks that turn green, and a patch is the cheapest way to turn them green. So a patch passed the Stop hook, the test guard and the review gate (a phase under 300 changed lines that touches no risky path gets no review), and the ledger never saw one, because the ledger learns only from mistakes that something caught. The rule against suppressions was prose that appeared only after a check had already failed.

Two loops then feed each other. A patch already in the code reads as the local convention to the next session, whose instructions say to mirror the reference file, and the reason for the patch is gone after `/clear`. And every special case spreads one concept over one more place, so the next change fits the structure even less and the next patch looks even cheaper. In systems terms this is the "shifting the burden" archetype: the quick fix relieves the symptom and makes the fundamental fix, giving the concept a single owner, harder every time. The cost also arrives late: later sessions pay for a patch, and the session that wrote it never feels it.

The kit already had the parts for the right behavior: recipes and reference files for following the architecture, Tidy First for doing structural work first, and an approval for "an exception to a rule". What it lacked was a moment when the choice gets made. Asking the model to stop at an exception to a rule depends on the model classifying its own special case as one, and from the inside it rarely does.

### 19.2 The fit check: follow, adjust or patch

The trigger is concrete: before Claude adds a special case for one id, type, role or tenant, a flag parameter, a near-copy of an existing function, a suppression or a catch that hides an error. Then:

1. **Footprint.** Name the concept being decided, find every place that already decides it (the scout for the exhaustive search, then the main session's own grep), and read the module that owns it according to `architecture.md`. Claude shows the searches it ran and the places they found; a choice made without them is not a fit check.
2. **Follow** when the owner already has a place for the change (a recipe, a strategy, a table, an extension point).
3. **Adjust** when the concept is already special-cased in two or more places, Known deviations included, so this would be the third: a structural change with no behavior change comes first, as its own phase, once you approve it. This is Kent Beck's "make the change easy, then make the easy change", and the rule of three keeps it from firing on the first case.
4. **Patch** otherwise, or when the code cannot change now (a hotfix, vendor code, another team's module): the patch stays, with one line under Known deviations in `architecture.md`, which every session loads: path · what it bypasses · why · remove when. A patch that breaks a rule (A…) still needs your approval.

On a large project, the "whole scope" this needs is the concept's footprint, not the whole codebase: a patch is almost always a decision about one concept, and that concept's footprint fits in one context even when the codebase does not. The footprint is also re-derived from the code at every decision instead of being carried in memory, because what a session understood shrinks with every compact and `/clear`, while a search always reads the current code.

The same check runs at the other points of a task. `/spec` checks the footprint while planning, so a scattered concept gets its structural phase before any code is written; `/bugfix` uses it when the same bug pattern turns up in several places, since that means the concept has no single owner; `/wrap` lists every patch the branch adds; and `/architecture` names the owner of each core decision in Shape and starts its mechanical checks with those ownership rules.

### 19.3 What the tools hold

Lowering the review threshold is the obvious fix, but in Donella Meadows' terms it changes a parameter, the weakest kind of lever. The fit check changes a rule (a decision point before every patch), the patch guard and Known deviations change information flows (what the next decision and the next session can see), and the Done definition changes a goal: a task is done only when every patch it kept is registered.

- **The patch guard** makes the decision happen. Whether a line is a patch depends on the architecture, so it looks for two layers. The kit's own list covers what silences a check (`@ts-ignore`, `as any`, `!`, `eslint-disable`, `#pragma warning disable`, `# type: ignore`), an empty catch, and a workaround its author labels as one. These break the kit's own architecture, in which tools decide whether the work is right, so they count in every project, except where the project means them to be: `patchGuard.allow`, generated code by default, or an adapter around an untyped library. Everything else is a patch only against a particular architecture: a branch on a tenant id is a patch where a `TenantPolicy` owns that decision and design where the product has one customer, and a catch that returns null is a patch where errors must propagate and design in a `TryGet`. So these come from the project's own rules: `/architecture` turns each rule that one changed line can break into a `patchGuard.patterns` entry in `.solo/config.json`, with the owner's paths allowed, and `/learn` adds one when the ledger escalates such a mistake. A finding names its rule, so the fit check starts from it. The guard scans only the lines a turn changed; a new finding blocks once and asks for the fit check, and after that the PASS line keeps listing the file. `/wrap` runs it over the whole branch.
- **`test-guard --structural`** proves that a structural phase changed no behavior. Martin Fowler defines refactoring as a change to the internal structure "without changing its observable behavior", and the tests are the specification of that behavior, so every assertion that was there before must still be there, word for word. All changed test files are compared as one pool, so moving a test to another file is fine.
- **Ownership rules as architecture tests** make misplaced code fail a check: once `architecture.md` says which module owns a decision, NetArchTest, eslint-plugin-boundaries, dependency-cruiser or a private script under `.solo/checks/` can fail a change that makes that decision somewhere else.
- **Known deviations** carry each decision into later sessions: they break the precedent loop, and they are what the rule of three counts. `ship.md` records how many each task added and removed, and `/retro` watches whether the number only grows.

What no tool can judge is whether the new structure is good. That stays with you, at the approval of an Adjust.

### 19.4 Trade-offs

- **Over-correction.** A rule that always restructures produces abstractions for a single case, larger diffs and scope creep. The threshold (the third special case) and the Patch option guard against that, and Adjust is not the same as adding an abstraction: often it means moving logic back to its owner, turning scattered conditionals into a table, or deleting a layer.
- **Cost.** The fit check's text loads in every session (about 300 tokens); each fit check costs a search and a few file reads; an Adjust adds a phase and an approval.
- **Regex limits.** The patch guard sees only patches with a syntactic mark (see §13).
- **Lint rules.** Where you own the lint config, `@typescript-eslint/no-explicit-any`, `ban-ts-comment` or `no-empty`, C# nullable warnings as errors, or ruff's `BLE001` are more precise than a regex. They scan the whole codebase, though, and the baseline is keyed by message text, so in a file that already has one `any`, a new `any` counts as the old error (§13). Legacy code and shared repos still need the changed-lines guard.

### 19.5 What is not verified yet

The selftest covers the engine parts: the patch guard on changed lines, its block-once flow and its branch CLI, a rule's pattern that stops outside its owner and not inside it, and the places left alone (generated code, `patchGuard.allow`); `test-guard --structural`; the `Type:` line in the phase format; and the installer offering the fit check to an older `CLAUDE.local.md`. Whether the fit check keeps code more consistent across sessions has not been measured; it will show in the deviations added and removed per task and in `/retro`'s rework count.

## 20. Requirements that outlive the conversation (2026-10)

### 20.1 Why requirements went missing

On a real project, one Jira card took a long session of analysis: rows per page on a deposit slip, two columns dropped from a summary sheet, the rules of six export formats. When that session was about to be cleared, only the open questions and one decision had reached a file. A task card records a change, not the rules a feature must keep now, so a feature's rules were spread over two specs, their Change logs, the questions, the decisions and the conversation, and whatever no spec held yet existed only in the conversation.

That is two failures with different fixes. Capture: a requirement that is never written down is gone after `/clear`, however good the retrieval. Retrieval: a rule that is written down but not in context gets missed, and loading every rule into every session is no cure, because a model recalls less of its context as the context grows (Anthropic calls it context rot), and most of those rules belong to features the session is not touching.

### 20.2 An index in every session, the rules on demand

- **One file per feature**, `.solo/requirements/<feature>.md`: the rules as they stand now, one line each, `- <ID> <rule> · <source> · done | todo | open Q<n>`; their old values go to `.solo/history/requirements/<feature>.md` (§21). The id (a prefix per feature and a number) lets a task card, a question or a review point at a rule; the status says whether the code does it yet; the source says who asked for it. A rule changes in place, so the file always reads as the current truth.
- **Sources as received**, `sources/<key>.md`, appended and never edited: a changed card gets a new dated section, which `/intake` compares with the last one. That is the history a private file outside git would otherwise lack, without a second repository.
- **Open questions**, `.solo/questions.md`, in the format that grew on the same project: the question, the provisional behavior, whom to ask, the rules it affects. A rule waiting for an answer says `open Q<n>`; once the answer is in those rules, the question moves to `.solo/history/questions.md`.
- **The index**, `index.md`, is the only part every session loads: one line per feature with the words people use for it (screen names, the card's wording, code names), and the formats, so a requirement captured in any session has the same shape. This is the hybrid Anthropic describes for Claude Code itself, a little context up front and the rest just in time through lightweight identifiers such as file paths, and the shape of Claude Code's own auto memory: a `MEMORY.md` of one line per entry, topic files read when needed.

Retrieval does not depend on the model remembering to look:

- **The prompt hook** (UserPromptSubmit) names the file of every feature whose keyword, or a source key it cites, appears in the prompt. It adds file names, never rules: a pointer costs one line, and the rules come from the file, read whole, when they matter. This is the trigger-based loading that Kiro's `fileMatch` steering and Claude Code's path-scoped rules apply to files, applied to topics instead, because requirements are discussed before any code exists.
- **The skills read at fixed points.** `/spec` reads the features a request touches, writes the rules the request adds or changes into their files before it writes the card, and cites rule ids in the acceptance lines; `/phase` reads the rules its acceptance lines cite; `/wrap` marks the proven ones `done` and records the files that implement them; `/bugfix` checks a reported bug against the rules first, since behavior a rule asks for is a requirement change.

Capture does not depend on remembering either:

- `CLAUDE.local.md` says requirements live in files: a requirement or an answer stated in the conversation goes into its feature file, or the questions, in the same turn and before acting on it.
- `/intake` takes a whole source: a Jira card (through the Atlassian tools when they are connected), a document, a photo, a call. Claude may run it on its own when you bring a new requirement.
- The prompt hook reminds you to `/intake` a card key that has no snapshot yet. The key prefixes come from the snapshots already kept, so `UTF-8` never looks like a card.
- `/handoff`, the step before `/clear`, writes down what the session settled before it writes the progress note.

Every edit of these files runs `requirements.mjs`, and exit code 2 hands its findings straight back to Claude: a feature file the index lacks, or an index line without keywords (either makes rules unfindable), an id used twice, a rule without a status, and a rule still `open` on a question already answered. §21 adds the checks on records.

### 20.3 What was rejected

- **A vector database or a memory server (MCP).** With tens of feature files, exact facts (25 rows, a 14-digit account) and a model that searches well, grep and whole-file reads are more reliable than similarity search, and they need no service. The Claude Code team has said it started with a local vector index and moved to agentic search because that worked better, on informal evidence; similarity search still wins on concept-level queries, which is this design's known gap (§13). Worth revisiting at hundreds of files, or for search across projects.
- **Everything in `product.md`.** It loads every session; feature details would bury the product-wide rules.
- **Path-scoped rules in `.claude/rules/`.** They are native and load when a matching file is read, but requirements matter before any code exists, and the kit stays out of a team's `.claude/` folder.
- **A skill per feature.** Every skill's description stays resident, so the list would grow with the product, and skills are for procedures.
- **A private git repository inside `.solo/`.** The old values in `.solo/history/` and the appended sources keep the history that matters; a second repository is one more thing to keep in step.

### 20.4 What is verified, and what is not

The selftest covers the engine and the installer (see the README). By hand, with Claude Code 2.1.311 in a throwaway repo (`claude -p`, 2026-10-27): asked how many rows a deposit slip prints, Claude read the file the prompt hook named and answered with the rule (25, not yet built) instead of the code (36); a requirement stated in passing became a rule with an open question before any code changed; a card key with no snapshot made Claude run `/intake`; and `/intake` with a pasted card kept the source, added two rules, named the card on an unchanged rule and added a keyword to the index. Not measured yet: whether a real project's rules stay current over weeks, and how often keywords alone miss the right file.

## 21. Records apart from the current files (2026-11)

### 21.1 What grew, and what it cost

One real project, about ten days after it started using the kit, measured from its session transcripts (2026-10-19 to 11-02; tokens estimated from characters, not counted with a tokenizer):

- The layer every session loads (`CLAUDE.local.md` and its imports) doubled, from about 6.4K to 13.5K tokens, and `architecture.md` alone went from 4.0K to 8.7K while staying under its 200-line target: its lines average 141 characters. Every custom subagent loads it too; for a test-author it is about 45% of its starting context.
- The files read on demand kept their records inside them. `decisions.md` had 32 entries, 11 of which replace or change earlier ones that were still there in full (the deposit slip went PDF → Excel → PDF, the PDF library SkiaSharp → PdfPig → PDFsharp); `questions.md` kept 40 of its 67 questions answered and struck through; Change logs made up 37% of the feature files; 18 task folders held about 190K tokens of cards and plans.
- These files were mostly read whole (Read, `cat`); by characters, a quarter of what tools returned in the main sessions came from `.solo/`. Whatever is read stays in the context until `/clear` and is sent again with every later call, and 14 of the 23 sessions passed 600K tokens.

The cost that matters more than tokens is reading a record as if it still held. Read whole, a chain of "replaces …" can be followed back to the current decision; read in part (`grep`, `sed -n`, both common in the transcripts), a replaced decision looks current. The ledger's 65 entries show no mistake of that kind, so this is a risk in the mechanism, not an observed failure.

### 21.2 Current files and records

The fix is the one §20 already applies to rules: a current file is edited in place and reads as what holds now; what used to hold is appended to a record that nothing reads by default. All records go to one place, `.solo/history/`:

| Record | Current file | Record file | Moved by |
|---|---|---|---|
| Decisions | `decisions.md`: the ones in effect | `history/decisions.md`: each one as it was made | `/learn`, `/product`, `/spec`, when a decision is made or changed |
| Answered questions | `questions.md`: the open ones | `history/questions.md`: the struck line with its answer | `/intake`, `/handoff` |
| Old values of rules | `requirements/<feature>.md` | `history/requirements/<feature>.md` | `/intake`, `/spec`, `/wrap` |
| Shipped tasks | `tasks/<slug>/` | `history/tasks/<slug>/` | `/wrap`, through `requirements.mjs archive` |

It takes a separate file, not a mark: a struck line or a "superseded" label inside the current file is still loaded by every whole-file read and found by every grep.

### 21.3 No gap: write down what holds, then move

Once the records are out of the read path, the current files are the only source, so a fact that lived only in a record would be lost to every later session. The move does not create that gap; it exists already. On the same project, a feature file held one rule, while the feature's limits (5 MB, 1,000 rows) and its validation lived only in two old task folders and the decisions: asked about the limit, a session would find it only by also reading those folders, or the code. Records left in the current files only turn such a find into luck.

So the move is the checkpoint: a record moves only after what still holds is written into a current file, and a tool checks what it can see. `requirements.mjs` runs after every edit of these files, and on its own:

- an answered question still in `questions.md`, a moved question whose rule still says `open Q<n>`, a moved question whose `affects` names no rule (or one nobody has; `affects: none` is an answer), a question number used twice;
- a Change log left in a feature file;
- a decision in `decisions.md` that is not in the log, and a `decisions <date>` citation (in `CLAUDE.local.md`, `product.md`, `architecture.md`, a feature file or a task card) whose date has no decision in effect;
- `archive` moves a task only when every rule its card cites exists and none is still `todo (<slug>)`; a card that cites no rule, like the cards written before §20, is refused until its rules are written into the feature files.

What a tool cannot see stays with approvals that already exist: whether a rule's wording carries the answer (`/intake` reports every rule it changes), and whether a partly replaced decision kept the parts that still hold (`/learn` shows the diff first). For the case where Claude knows something is missing, `CLAUDE.local.md` says to search the history before saying it does not know; for the case where it does not know, only the checks above help.

Complete does not mean that everything goes into the files every session loads; `architecture.md` loads into every session and subagent. It means that each fact that holds has one current home, and the resident files point to it: the same split as the requirements index and its feature files.

### 21.4 Trade-offs

- A `grep -r` over `.solo/` still reaches the history. The path says it is a record, and the transcripts show few such searches (46 in 23 sessions), so no rule was added for it.
- Reading a feature file no longer shows what changed recently. A rule's `todo (<task>)` still says the code lags, and the active task's card keeps its own Change log, which SessionStart injects.
- A decision is cited by its date alone (§13).
- The prompt hook maps a card to a feature by the keys the feature cites, so it looks in the feature's old values too: a card whose rules a later card rewrote is cited only there.
- Each move is a step at the points in the table. A project that installed the kit earlier carries its records in the current files until they are moved once: the installer seeds the log from `decisions.md`, rewrites the lines it wrote itself in `decisions.md`, `questions.md` and the requirements index, and prints how many records wait; until they move, every edit of these files lists them.

### 21.5 What is verified, and what is not

The selftest covers each check, the archive gate, the prompt hook's lookup in the history, and the installer's seeding, line updates and second run (132 checks, 2026-11-03). A copy of the real project's records went through the mechanical moves and the gate, with the original left untouched: the check then reported exactly the 13 answered questions with no `affects`, and the gate moved 11 shipped tasks and kept 5 whose cards cite no rule (2 more were never shipped). That is the gap list §21.3 predicts. Not measured yet: whether sessions read less and pick the current decision after the move; the same transcript analysis can show it after a week of use.

## Sources

- [How AI Is Transforming Work at Anthropic](https://www.anthropic.com/research/how-ai-is-transforming-work-at-anthropic)
- [When AI builds itself (Anthropic Institute)](https://www.anthropic.com/institute/recursive-self-improvement)
- [Measurements for understanding the pace of AI development inside frontier labs](https://www.anthropic.com/institute/measuring-pace-of-ai-development)
- [Code Review for Claude Code](https://claude.com/blog/code-review)
- [Lessons from building Claude Code: How we use skills](https://claude.dev/blog/lessons-from-building-claude-code-how-we-use-skills/)
- [Product management on the AI exponential (Cat Wu)](https://claude.com/blog/product-management-on-the-ai-exponential)
- [Building a C compiler with a team of parallel Claudes](https://www.anthropic.com/engineering/building-c-compiler)
- [How we contain Claude across products](https://www.anthropic.com/engineering/how-we-contain-claude)
- [How we built Claude Code auto mode](https://www.anthropic.com/engineering/claude-code-auto-mode)
- [Creator of Claude Code reveals his workflow (InfoQ)](https://infoq.com/news/2026/01/claude-code-creator-workflow/)
- [How the Claude Code Team Works (Light Cone summary)](https://engineeredintelligence.substack.com/p/how-the-claude-code-team-works)
- [Building Claude Code with Boris Cherny (Pragmatic Engineer)](https://newsletter.pragmaticengineer.com/p/building-claude-code-with-boris-cherny)
- [Anthropic's Claude Code team has 5 roles (Aakash Gupta, third-party summary)](https://aakashgupta.medium.com/anthropics-claude-code-team-has-5-roles-and-zero-job-titles-bf4860a389fc)
- §16: [Best practices for Claude Code](https://code.claude.com/docs/en/best-practices), [Code intelligence plugins](https://code.claude.com/docs/en/plugins/code-intelligence), [Kent Beck: Augmented Coding](https://newsletter.kentbeck.com/p/augmented-coding-beyond-the-vibes), [HumanLayer: Advanced Context Engineering](https://www.humanlayer.dev/blog/advanced-context-engineering), [Beads Best Practices](https://steve-yegge.medium.com/beads-best-practices-2db636b9760c), [DORA 2025](https://dora.dev/dora-report-2025/), [Mitchell Hashimoto: My AI Adoption Journey](https://mitchellh.com/writing/my-ai-adoption-journey), [OpenAI: Harness engineering](https://openai.com/index/harness-engineering/), [Böckeler: Understanding Spec-Driven Development](https://martinfowler.com/articles/exploring-gen-ai/sdd-3-tools.html), [Huntley: Ralph](https://ghuntley.com/ralph/), [obra/superpowers](https://github.com/obra/superpowers), [METR 2026 update](https://metr.org/blog/2026-02-24-uplift-update/)
- §6, §17: [Models overview](https://platform.claude.com/docs/en/models/overview), [Pricing](https://platform.claude.com/docs/en/about-claude/pricing), [claude-code #72940 (Explore inherits the main model)](https://github.com/anthropics/claude-code/issues/72940), [Spending your effort](https://claude.dev/blog/spending-your-effort/)
- §18: [Create custom subagents](https://code.claude.com/docs/en/sub-agents), [How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system), [Towards a science of scaling agent systems (Google Research)](https://research.google/blog/towards-a-science-of-scaling-agent-systems-when-and-why-agent-systems-work/), [Don't Build Multi-Agents (Cognition)](https://cognition.com/blog/dont-build-multi-agents), [Cognition's 2026-04 follow-up](https://cognition.com/blog/multi-agents-working), [Evaluating AGENTS.md (arXiv 2602.11988)](https://arxiv.org/abs/2602.11988), [Do Context Files Help Coding Agents? (arXiv 2607.27250)](https://arxiv.org/abs/2607.27250), [matklad: ARCHITECTURE.md](https://matklad.github.io/2021/02/06/ARCHITECTURE.md.html), [5 architecture tests for .NET (Milan Jovanović)](https://milanjovanovic.tech/blog/5-architecture-tests-you-should-add-to-your-dotnet-projects), [eslint-plugin-boundaries](https://www.jsboundaries.dev/docs/overview/), [BMAD-METHOD issue #446](https://github.com/bmad-code-org/BMAD-METHOD/issues/446)
- §19: [Definition of refactoring (Martin Fowler)](https://martinfowler.com/bliki/DefinitionOfRefactoring.html), [Rule of three](https://en.wikipedia.org/wiki/Rule_of_three_%28computer_programming%29), [Leverage points (Donella Meadows)](https://donellameadows.org/archives/leverage-points-places-to-intervene-in-a-system/), [System archetypes: shifting the burden](https://en.wikipedia.org/wiki/System_archetype)
- §20: [Effective context engineering for AI agents (Anthropic)](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents), [How Claude remembers your project](https://code.claude.com/docs/en/memory), [Kiro steering](https://kiro.dev/docs/steering/), [Settling the RAG debate: why Claude Code dropped its vector index](https://smartscope.blog/en/ai-development/practices/rag-debate-agentic-search-code-exploration/)
- Claude Code docs: [hooks](https://code.claude.com/docs/en/hooks), [skills](https://code.claude.com/docs/en/skills), [sub-agents](https://code.claude.com/docs/en/sub-agents), [model-config](https://code.claude.com/docs/en/model-config), [costs](https://code.claude.com/docs/en/costs), [memory](https://code.claude.com/docs/en/memory), [permissions](https://code.claude.com/docs/en/permissions), [permission-modes](https://code.claude.com/docs/en/permission-modes), [settings](https://code.claude.com/docs/en/settings), [worktrees](https://code.claude.com/docs/en/worktrees), [statusline](https://code.claude.com/docs/en/statusline), [advisor](https://code.claude.com/docs/en/advisor), [code-review](https://code.claude.com/docs/en/code-review)
