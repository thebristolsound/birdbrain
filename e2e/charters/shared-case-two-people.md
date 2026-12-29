# Shared Case, two people charter

**Personas:** Rowan Pike and Imani Cole, volunteers who help people caught out by fake holiday
lets. Each is one agent with a copy of the app of its own. Neither has used Birdbrain before.

## Goal

Several people paid deposits to Northmere Cottages and never got a cottage. Find out who is behind
it, and whether anyone else is being used or harmed. The websites are made up and run on this
machine; the person who starts the session gives you their addresses. Pages can change while you
work.

Work as colleagues in one Case that you share in the app. Rowan creates the Case and invites Imani.
Split the work, build on each other's captures and notes, correct each other, and finish with one
agreed conclusion in the Case that cites the captures it rests on.

Behave like a person with a job to do and not like a tester with a checklist. Do what colleagues
do: tag, pin or draw on a screenshot, comment on the other's captures, link notes to captures, edit
something the other is looking at, delete a mistake, capture a page again when it changed, search.

## Reporting

Keep a diary in the folder you are given, and add to it the moment something surprises, confuses,
slows or pleases you: the time, what you did, what you expected, what you saw, and the screenshot
path. Note each time your copy differs from what your colleague says is in theirs, and how you
noticed.

Finish with a session report: the conclusion, what you did, what working together was like, the
findings, and what worked well. For every finding, record a title, severity guess, repro steps
exactly as performed, expected versus observed behavior, the screenshot path, and whether you are
certain. When a control fails, check whether you or the desk was at fault before you blame the app.
Do not file issues during the run.

## How to drive

Run `node scripts/shared-case-session/cli.mjs desk <rowan|imani> <command>`. Loop through: `look` →
act → `shot` → read the PNG and judge it visually → `problems` → continue.

- `look` prints the screen, with a ref such as `e42` on each element. Refs change after every
  action, so look again.
- `click <ref> [right|double|Control|Shift]`, `hover <ref>`, `fill <ref> "<text>"`,
  `type "<text>"`, `press <key>`
- `at <x> <y> [right|double]`, `drag <x> <y> <x2> <y2>` and `scroll <x> <y> <dy>` use screen pixels.
- `shot <name>` saves a picture and prints its path. `problems` prints what the window logged.
- `clipboard` reads your computer's clipboard, and `copy "<text>"` writes to it.
- `quit` and `reopen` close and start your app.
- `browse <url>` reads a page in your ordinary browser. Only the app can capture it as evidence.
- `say "<text>"` and `chat` are a chat with your colleague outside the app.
- `wait <seconds>` waits, for at most 60.

Every command except `browse`, `say`, `chat` and `wait` counts toward a limit. The desk warns you as
you near it, and then stops.

Use only the desk. Do not read the app's source code or data files, the session's other files, or
this repository's `scripts/`: the answer to the case is in there. If you cannot find how to do
something on screen, that is a finding. Isolation is mandatory: the desk uses throwaway profiles
only.
