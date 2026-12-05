# Notes CLI

Build a local command-line notes app in this repository.

## Stack

- Node.js, no framework
- Notes persist in `notes.json` in the working directory
- Tests use the built-in node:test runner
- `npm test` must succeed after the first task, and after every task after that

## Behavior

- `node notes.js add "buy milk"` appends a note and prints its id
- `node notes.js list` prints every note, one per line, as `<id> <text>`
- `node notes.js delete <id>` removes that note
- A missing id exits non-zero and leaves the file unchanged

## Out of scope

- No HTTP server, database, or UI
- No accounts or sync
