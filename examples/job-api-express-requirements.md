# Job API with Express

Replace the hand-written HTTP layer in this repository with Express. Keep the worker-thread prime counter, the in-memory jobs, and the current request and response behavior.

## Stack

- Node.js and Express. Use Express for routing and JSON request bodies. Keep `node:worker_threads` for prime counting
- `express` is a dependency in `package.json`
- `node server.js` still listens on `process.env.PORT`. `PORT` unset or `0` binds an ephemeral port. On listen, write `listening <port>` to stdout
- Pool size is `process.env.WORKERS` when that value is a positive integer. Otherwise use `os.availableParallelism()`
- Jobs live in memory and are discarded when the process exits
- Indent JavaScript with 2 spaces
- Tests use the built-in `node:test` runner
- `npm test` must succeed after the first task, and after every task after that
- Update `README.md` so it says the HTTP layer is Express and still documents `node server.js`, `PORT`, `WORKERS`, and the routes

## Behavior

- `GET /health` returns 200 and `{ "workers": <pool size> }`
- `POST /jobs` with `{ "n": 10 }` returns 201 and `{ "id": "<string>", "status": "queued" }` or `"running"`. `n` is an integer and must be >= 2
- `GET /jobs/<id>` returns 200 and `{ "id", "status", "n", "count", "workerId" }`. `status` is `queued`, `running`, or `done`. `count` is null until `done`, then the count of primes `p` with `2 <= p <= n`. `workerId` is null until a worker has started the job, then that worker's thread id
- For `n` of 10 the done count is 4. For `n` of 2 the done count is 1
- `GET /jobs` returns 200 and an array of those job objects, in creation order
- A `POST /jobs` body with a missing `n`, a non-integer `n`, or `n` < 2 returns 400 and stores no job
- An unknown id returns 404 and `{ "error": "not found" }`
- Optional `holdMs` on `POST /jobs` is an integer >= 0. The worker waits that many milliseconds, then counts primes. With `WORKERS=2`, two jobs submitted with `holdMs` of 200 run on two different worker thread ids at the same time
- Every JSON response uses `Content-Type: application/json`
- Routes and JSON bodies are handled by Express. `package.json` depends on `express`, and the server no longer uses a hand-written path matcher or body reader for these routes

## Out of scope

- No new routes and no change to the JSON fields above
- No `cluster` module and no extra processes sharing the port
- No database, files, Redis, authentication, or accounts
- No request body other than `n` and `holdMs`
- No replacement of `node:worker_threads`
