---
title: "What I learned"
sidebar:
  order: 1
---
A live audience-polling app: create a poll, share it, and watch the results update as people vote.

- **Goal:** build a real-time system that handles many voters with low latency
- **Stack:** Spring Boot, PostgreSQL, Redis Pub/Sub, SSE, React
- **Hosting:** Nginx on a single DigitalOcean droplet

Deep dive: [Real-time transports](/docs/mentimeter/realtime-transports)

## Built with JuniorDevSG mentoring

I built this project as a mentee in the **Code Mentoring Programme (Batch 7)** run by Junior Developers Singapore and Women Devs Singapore, from 14 July to 22 September 2026.

![Presenting my work during the mentoring programme](/img/docs/mentimeter/juniordevsg-presenting.jpg)

I got to present my work and learn from the experience of senior engineers. I really enjoyed hearing about different corners of the tech industry, such as what it's like at SMEs, meeting new people and seeing the new things they're working on.

![With the group at JuniorDevSG Mentoring Batch 7](/img/docs/mentimeter/juniordevsg-group.jpg)

## 1. Architecture

```
Browser ──HTTPS──▶ Nginx ──┬──▶ static React build
                           └──▶ /api/* ──▶ Spring Boot (:8080) ──┬──▶ Postgres (source of truth)
                                                                  └──▶ Redis Pub/Sub (fan-out signal)
```

**Vote path:** `POST /api/polls/{id}/responses/{type}` → `ResponseService` saves the vote in a transaction → `PollResultsService` recomputes the aggregates → `PollVoteProducer` publishes to `poll-vote-events:{pollId}` → 201.

**Push path:** each instance's `PollEventService` keeps `Map<pollId, List<SseEmitter>>` for *its own* connected viewers. It subscribes to a poll's Redis channel only while it has at least one local viewer, and on each message it pushes a `vote` SSE event to those viewers.

## 2. What I learned

### 2.1 Choosing the real-time transport: SSE over the alternatives

I compared every option against the *actual shape of the data*. Results only flow server → client, and votes go up over a normal POST.

| Option | Why not / why |
|---|---|
| Short polling | Latency is bounded by the interval, and most requests are wasted when nothing has changed |
| Long polling | Holds a thread per client anyway, then tears it down and repeats |
| Webhooks | Need a publicly reachable endpoint, which a browser isn't. They are for server-to-server |
| WebSockets | Full duplex is overkill, and I would manage connections and framing myself |
| **SSE ✅** | One-way push over plain HTTP (`text/event-stream`), works with normal proxies, and the browser's `EventSource` reconnects for free |

**Lesson:** match the tool to the data flow, not to what sounds most powerful.

### 2.2 Scaling out turns this into a pub/sub problem

- With one instance, an in-memory subscriber list works. With two, a vote on instance B never reaches a viewer connected to instance A, because the instances don't know about each other.
- Wiring the instances to each other directly gets worse as instances come and go. **Pub/sub** fixes this: publishers and subscribers only know the broker. A vote is a *broadcast*, not a targeted message.
- This is what makes "add more instances" a valid scaling strategy at all. No sticky sessions are needed, because any instance can serve any viewer.

### 2.3 Kafka → Redis: the right tool is the one whose default fits

- **I started with Kafka** and hit a conceptual wall. A consumer group *load-balances* partitions, so each message goes to **one** member (competing consumers). I needed every instance to get every message. The workaround was a random unique group id per instance, a "group of one". It worked, but it fought the tool.
- **Redis Pub/Sub broadcasts natively.** Every subscriber to a channel gets every message. It is also much lighter to run: no partitions, consumer groups, managed service or SASL/TLS, and it runs next to Postgres.
- **I accepted the trade-off on purpose:** Redis Pub/Sub has no persistence, so a subscriber that disconnects briefly misses messages. That is fine because **Postgres is the source of truth**. The pub/sub message is only a "something changed" signal, never data that can't be recovered.
- **Selective subscription only became practical on Redis.** At first every instance received every vote for every poll and discarded most of them. On Kafka, per-poll subscription would have meant a topic per poll or partition reassignment on every connect. On Redis, `SUBSCRIBE`/`UNSUBSCRIBE` per poll channel is cheap and instant. A design that wasn't worth attempting on one broker was trivial on the other.

### 2.4 The hard bug was cleanup, not subscribing

This is where I learned the most, and **only testing against the real deployed droplet showed it**. Testing on localhost hid it.
1. `SseEmitter(Long.MAX_VALUE)` never times out, and nothing writes to an idle connection. A client that disconnected silently would leak its emitter *and* its Redis subscription forever.
   → **Fix:** an `@Scheduled` heartbeat every 25 s sends an SSE comment, which forces a write on idle connections so dead ones fail.
2. My first cleanup relied on `SseEmitter`'s `onError`/`onCompletion` callbacks. They **didn't reliably fire** when the failure came from my own `send()`. Calling `emitter.complete()` afterwards threw `IllegalStateException`, because Spring had already closed the async context.
   → **Fix:** stop trusting the callback chain and call `unsubscribe(pollId, emitter)` **directly in the `catch`** of both `sendHeartbeat` and `notifyVote`.
3. **TCP detail I saw for myself:** a write to a connection that *just* died can still succeed. It lands in the kernel send buffer before the RST is processed, and only the *next* write fails. So cleanup takes **up to two heartbeats (about 50 s)**, not one.
4. Concurrency details: `ConcurrentHashMap` + `CopyOnWriteArrayList` (lots of reads while iterating, few writes). `synchronized` around "first viewer → subscribe" and "last viewer → unsubscribe", so a viewer joining and another leaving at the same moment can't race. I subscribe to Redis **before** returning the emitter, so no event published after that point is missed.

### 2.5 Data modelling for several poll types

- I modelled the base `Poll` / `Response` tables plus **1:1 subtype tables** (`MCQPoll`, `RatingPoll`, `WordCloudPoll`, `MCQResponse`, …) using the **shared primary-key/foreign-key pattern**: the subtype's PK *is* the FK. The database itself guarantees at most one config row per poll.
- Variable-length children get their own table (`MCQOption` is 1:many with `Poll`).
- `Response.user` is nullable, so anonymous voting is allowed.
- `@Enumerated(EnumType.STRING)`: the default `ORDINAL` silently corrupts data if the enum is reordered.
- Every association is `LAZY`, and fetching is done explicitly.

### 2.6 Spring Boot in depth

The main points:
- **Dependency injection** through constructor injection, stereotypes (`@Service`, `@Component`), and `@Bean` vs `@Component`.
- **Layering:** controller → service → repository, with **DTOs** at the edge so entities are never exposed. **Bean validation**, plus a `@RestControllerAdvice` global exception handler that maps exceptions to 404/409/400 with a consistent error body.
- **JPA traps:** the N+1 problem (fix with `JOIN FETCH` / `@EntityGraph`, spot it with `show-sql`). `LazyInitializationException` (map to DTOs inside the transaction). `ddl-auto=update` is fine for development but never for production (use Flyway or Liquibase).
- **`@Transactional` works through proxies.** So self-invocation, `private` methods, objects created with `new`, and swallowed exceptions all silently skip the transaction. It rolls back on unchecked exceptions only, by default.
- **I found the dual-write problem in my own code.** `ResponseService` publishes to Redis *inside* the transaction. If the commit fails after the publish, viewers have seen a vote that doesn't exist. Fixes: `@TransactionalEventListener(phase = AFTER_COMMIT)`, or for real robustness the **transactional outbox** pattern.
- **HikariCP pool sizing:** the total is `instances × pool size`, and it must stay under Postgres's `max_connections`.
- Passwords are hashed with `BCryptPasswordEncoder`. CORS is set up for local, ngrok and the droplet.

### 2.7 Deploying it myself

- One droplet with no containers. Nginx serves the React build and reverse-proxies `/api/`. The Spring Boot jar runs as a **systemd** service under a dedicated no-login system user. Secrets live in `/etc/mentimeter/backend.env` (mode 640). TLS comes from certbot. A `deploy.sh` script builds, copies and restarts.
- Config through environment variables with defaults (`${REDIS_HOST:localhost}`), so moving to managed Postgres or Redis later is just a config change.

### 2.8 Load testing beats guessing

| Test | Load | Result |
|---|---|---|
| Create poll (Postgres write + publish) | 500 req, 25 concurrent | 100% OK, 122 req/s, p50 178 ms, p99 511 ms |
| Read poll | 1000 req, 50 concurrent | 100% OK, 265 req/s, p50 148 ms, p99 481 ms |
| SSE push latency (vote → viewer update) | 10 probes | 100% delivered, median 83 ms, max 202 ms |

(Measured with `hey` and a custom `sse_latency.py`, while still on Kafka. These haven't been re-run since the move to Redis.)

**Lessons:**
- Real numbers turned "should be fine" into evidence, and turned "where would it break?" into an ordered list.
- **10k viewers is a connection problem, not a throughput problem.** Thousands of SSE connections held open hit Nginx `worker_connections`, `ulimit -n` and the per-JVM limits long before CPU runs out.
- My scaling plan, in order of impact: multiple instances behind a load balancer (the SSE design already supports it) → move Postgres off the box → tune Nginx and OS limits → incremental counters instead of a full recompute per vote → managed or replicated Redis.
- Requests per second and concurrent connections need *different* load-test tools. Holding N SSE connections open is not the same as firing N requests.

## 3. Known gaps and next steps

- **One vote per user** (an HLD requirement) isn't enforced yet. A unique constraint on `(poll_id, user_id)` would do it, with care for anonymous voters.
- **Publish-after-commit / outbox**, to fix the dual-write problem above.
- The **local fan-out loop is synchronous** on the Redis listener thread, so one slow client delays everyone on that instance. Use an executor or per-emitter queues.
- **Full re-aggregation on every vote.** Use incremental counters for viral polls.
- Redis is a **single point of failure** on the same box as everything else.
- Poll expiry enforcement and scoped/private polls (HLD future steps).

## 4. Summary

> I built a real-time polling app with Spring Boot, Postgres and React, and deployed it on a DigitalOcean droplet behind Nginx. Live results stream over Server-Sent Events. Redis Pub/Sub fans each vote out across backend instances, with per-poll channel subscriptions that are added and removed as viewers connect and disconnect. I migrated from Kafka after realising consumer groups load-balance and don't broadcast. Testing on the deployed server, I debugged leaked SSE connections: I added heartbeats and explicit cleanup, after finding that Spring's error callbacks weren't reliable and that TCP lets the first write to a dead socket succeed. Load tests showed a median 83 ms vote-to-screen latency, and I documented a bottleneck-by-bottleneck path to 10k concurrent viewers.
