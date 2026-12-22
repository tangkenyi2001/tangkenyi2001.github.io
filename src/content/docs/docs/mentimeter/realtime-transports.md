---
title: "Real-time transports"
sidebar:
  order: 2
---
Companion to [the Mentimeter clone](/docs/mentimeter/overview). This explains how each option works **at the wire level**, what it costs the server, and why SSE was the right fit for live poll results.

## 0. The problem every option is solving

HTTP/1.1 is **request → response**. The client asks and the server answers. The server cannot speak first. For live poll results we need the opposite: *the server knows a vote happened and must tell the browser*.

Every technique below is a different answer to one question: **how does the server get data to a client that didn't just ask for it?**

| Technique | Core trick |
|---|---|
| Short polling | Don't push at all. The client keeps asking. |
| Long polling | The client asks, and the server *waits* to answer until there is news. |
| SSE | The client asks once, and the server never finishes the response. It keeps writing to it. |
| WebSockets | Use HTTP only to say hello, then change the connection into a different, two-way protocol. |
| Webhooks | Reverse the roles. The server makes an HTTP request *to* the client. |

## 1. Short polling

### How it works
```
Client                                   Server
  │── GET /api/polls/7/results ─────────▶│
  │◀──────────── 200 {votes...} ─────────│
  │      (wait N seconds)                │
  │── GET /api/polls/7/results ─────────▶│
  │◀──────────── 200 {same votes} ───────│   ← nothing changed, wasted
  │      (wait N seconds)                │
```
```js
setInterval(async () => render(await fetch(`/api/polls/${id}/results`).then(r => r.json())), 2000);
```

### What it costs
- **Latency:** a vote is seen on average **N/2** seconds later, and at worst **N**. To make it feel live you must shrink N, which raises the load.
- **Load is set by viewers and interval, not by how many votes happen:**
  `requests/sec = viewers / N`. 10,000 viewers polling every 2 s is **5,000 req/s, even if nobody votes.**
- **Bytes per check:** every poll is a full HTTP request and response: request line, headers (cookies, user-agent, accept…), response headers and body. That is often **0.5–2 KB just to learn "no change"**. Each request also hits your controller, the service and probably Postgres (`computeResults` runs an aggregate query).
- You can soften it with `ETag` / `If-None-Match` → `304 Not Modified`, which skips the body, but you still pay for the request.

### Server state
None. Every request stands alone, so it is trivially scalable behind any load balancer. **That is its real strength.**

### When it's right
The data changes slowly (dashboards, job status every 30 s), you have few clients, or the network blocks everything else. It is also the best fallback.

## 2. Long polling

### How it works
```
Client                                   Server
  │── GET /results?since=v41 ───────────▶│
  │                                      │  (holds the request open… no response yet)
  │                                      │  … vote arrives → v42
  │◀──────────── 200 {v42, votes} ───────│
  │── GET /results?since=v42 ───────────▶│  ← client immediately re-asks
  │                                      │  (holds… 30 s timeout, nothing happened)
  │◀──────────── 204 No Content ─────────│
  │── GET /results?since=v42 ───────────▶│
```

### What it costs
- **Latency:** close to instant for the *first* event. But after each response there is a **gap** while the client sends its next request (one round trip plus TCP or TLS setup if the connection wasn't kept alive). Events in that gap must not be lost, so you need a **cursor/version** (`since=v42`) and the server must be able to answer "what changed since v42?". That is extra state you have to design.
- **Bursts:** if 50 votes arrive in a second, each viewer goes through respond → re-request → respond… Every event costs a full HTTP round trip.
- **Timeouts:** proxies and load balancers kill idle requests (Nginx's `proxy_read_timeout` defaults to 60 s). The server must answer with "nothing" before that, and the client re-asks.
- **Request overhead:** each re-poll is a full HTTP request with all its headers.

### Correction to my own design notes
My HLD/SSE doc says long polling "opens a thread per client". That is true only for the old **blocking** servlet model. With **Servlet 3.0 async** (`DeferredResult` / `CompletableFuture` in Spring MVC), the container thread goes back to the pool while the request waits. Tomcat's NIO connector tracks the open socket with a selector, not a thread. **`SseEmitter` uses exactly the same async mechanism**, so threads aren't what makes long polling worse than SSE. The real costs are the **re-request round trips, the repeated headers and the cursor bookkeeping**.

### When it's right
You need near-real-time but SSE and WebSockets are blocked (old corporate proxies). Historically: Comet, early Facebook chat, and Socket.IO's fallback transport.

## 3. Server-Sent Events (SSE): what Mentimeter uses

### How it works
One ordinary HTTP GET whose response **never ends**:

```
GET /api/polls/7/stream HTTP/1.1
Accept: text/event-stream

HTTP/1.1 200 OK
Content-Type: text/event-stream
Cache-Control: no-cache
Transfer-Encoding: chunked

: heartbeat                                  ← comment line (my 25 s heartbeat)

event: vote                                  ← event name (my "vote")
data: {"totalResponses":12,"options":[...]}  ← payload
                                             ← blank line = "dispatch this event"
event: vote
data: {"totalResponses":13,"options":[...]}

...connection stays open...
```

### The wire format, line by line
| Line | Meaning |
|---|---|
| `data: ...` | The payload. Several `data:` lines are joined with `\n`. |
| `event: name` | Event type. The browser fires `addEventListener(name)`. If missing, it fires `onmessage`. |
| `id: 42` | The browser remembers it and sends `Last-Event-ID: 42` when it reconnects, so you can resume. |
| `retry: 5000` | Tells the browser how long to wait before reconnecting. |
| `: anything` | A comment, ignored by the browser. **Perfect for heartbeats.** |
| *(empty line)* | Ends the event. |

Framing costs a few dozen bytes per event (`event: vote\ndata: ` + `\n\n`). Compare that to roughly 1 KB of headers per short-poll request.

### On the client (my `frontend/poll-project/src/api.js`)
```js
const source = new EventSource(`${BASE_URL}/polls/${pollId}/stream`);
source.addEventListener("vote", (event) => onResults(JSON.parse(event.data)));
```
`EventSource` handles parsing, dispatch **and automatic reconnection** (the default wait is a few seconds, depending on the browser, and can be set with `retry:`). I wrote no retry or backoff code.

### On the server (Spring)
`SseEmitter` is a Servlet async response. The controller returns it, the request thread is released, and later *any* thread can call `emitter.send(...)`. That is how the Redis listener thread pushes to browsers it never received a request from. Under the hood each `send` writes an HTTP chunk and flushes it.

### The proxy has to cooperate (my `deploy/nginx.conf`)
```nginx
location /api/polls/ {
    proxy_http_version 1.1;          # chunked streaming + keep-alive to the upstream
    proxy_set_header Connection '';  # don't forward "Connection: close"
    proxy_buffering off;             # ← critical: otherwise Nginx holds events in a buffer
    proxy_cache off;
    proxy_read_timeout 1h;           # don't kill a quiet stream after 60 s
}
```
If you forget `proxy_buffering off`, the symptom is "SSE works locally but on the server events arrive in bursts, or only when the connection closes". The heartbeat also helps here: it keeps every intermediate hop (Nginx, cloud load balancers, corporate proxies) from treating the stream as idle.

### Limits worth knowing
- **Server → client only.** Votes still go up over `POST`. That is fine because that is the shape of my data.
- **Text only** (UTF-8). Binary data must be base64-encoded.
- **HTTP/1.1 limit of 6 connections per origin per browser.** Each SSE stream permanently uses one. A presenter with 7 tabs open to the same site will see the 7th tab hang. **HTTP/2 fixes this**: all streams share one TCP connection, with about 100 concurrent streams by default. My droplet serves plain HTTP/1.1 on port 80, so enabling TLS and `http2` in Nginx would remove the limit.
- **`EventSource` can't set custom headers** (e.g. `Authorization: Bearer ...`). It sends cookies, or you put a token in the query string. That matters once polls become private.
- **Resume isn't automatic.** I don't emit `id:` lines yet, and Redis Pub/Sub doesn't replay. So after a reconnect the client misses votes until the next one arrives. Cheap fixes: send the current results as the first event on subscribe, or emit `id: <version>` and use `Last-Event-ID`.
- **Each open stream is an open socket** (a file descriptor, kernel buffers, an Nginx connection slot). This, not CPU, is what limits a box to some number of concurrent viewers.

## 4. WebSockets

### How it works: an HTTP handshake, then a different protocol
```
GET /ws HTTP/1.1
Host: example.com
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==
Sec-WebSocket-Version: 13

HTTP/1.1 101 Switching Protocols
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=
```
- `Sec-WebSocket-Accept = base64( SHA-1( key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11" ) )`. It proves the server really speaks WebSocket and isn't a confused HTTP server. It is **not** security.
- After the `101`, **it's no longer HTTP.** The same TCP connection now carries WebSocket **frames** in both directions at any time.

### The frame format (RFC 6455)
```
 0               1               2               3
|F|R|R|R| opcode|M| payload len |  extended length (16 or 64 bit) ...
|I|S|S|S|  (4)  |A|     (7)     |
|N|V|V|V|       |S|             |  masking key (4 bytes, client→server only) | payload ...
```
| Field | Meaning |
|---|---|
| FIN | Last fragment of a message (big messages can be split) |
| opcode | `0x1` text, `0x2` binary, `0x8` close, `0x9` ping, `0xA` pong, `0x0` continuation |
| MASK + key | **Client → server frames must be XOR-masked** with a random 4-byte key. This stops attackers from writing bytes that look like HTTP and poisoning caching proxies along the path. |
| length | 7 bits; 126 means "read a 16-bit length next", 127 means "read a 64-bit length" |

So the overhead is **2–14 bytes per message**. That is the cheapest per message of all the options, and it supports **binary**.

### What you take on with WebSockets
- **No automatic reconnect.** You write the reconnect, backoff, "resubscribe to poll 7" and "what did I miss?" logic yourself (or use a library such as Socket.IO or STOMP).
- **Heartbeats are your job.** Protocol-level ping/pong exists, but browsers don't expose it to JavaScript, so apps often send their own `{"type":"ping"}` messages. It is the same dead-connection problem I solved for SSE, with more code.
- **Your own message protocol.** A WebSocket is just a pipe for messages. You decide what `{"type":"subscribe","poll":7}` means, how to route it and how to report errors. In Spring that usually means **STOMP over WebSocket** (`@MessageMapping`, `/topic/poll.7`) plus a broker relay.
- **Proxy config.** Nginx needs `proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`. Some corporate proxies still break the upgrade.
- **Auth and CSRF.** The browser sends cookies on the handshake but doesn't enforce CORS on WebSockets. You must check the `Origin` header yourself.
- **Scaling is the same problem as SSE.** Instance A holds the socket and the vote lands on instance B. You still need the **Redis pub/sub fan-out**. WebSockets don't make horizontal scaling easier.

### When it's right
Truly two-way, high-frequency, low-latency traffic: chat, multiplayer games, collaborative editors (cursors), trading screens, or a quiz where clients send answers on the same channel and timing matters.

## 5. Webhooks (and why they don't fit browsers)

```
Your server ── POST https://their-server.com/hooks/vote {payload} ──▶ Their server
```
The *receiver* must have a public, reachable HTTP endpoint. A browser tab doesn't: it sits behind NAT, has no listening port and isn't a server. Webhooks are for **server-to-server** events (Stripe payment succeeded, a GitHub push). The hard parts are retries with backoff, idempotency keys, signature checks (HMAC) and replay protection.

## 6. Side-by-side

| | Short polling | Long polling | **SSE** | WebSocket | Webhook |
|---|---|---|---|---|---|
| Direction | client pulls | client pulls (server delays) | **server → client** | both | server → server |
| Latency | N/2 on average | ≈ 1 round trip + re-request gap | **≈ instant** | ≈ instant | ≈ instant |
| Overhead per update | full HTTP request + response | full HTTP request + response | **~20–40 bytes** | 2–14 bytes | full HTTP request |
| Load when idle | **high** (viewers ÷ N req/s) | low | low (heartbeat only) | low (pings) | none |
| Open connections | none held | 1 per waiting client | 1 per viewer | 1 per client | none |
| Reconnect | n/a | manual loop | **built into browser** | **manual** | sender retries |
| Resume after a gap | next poll | needs a cursor | `id:` + `Last-Event-ID` | manual | sender retries |
| Binary | yes | yes | no (text) | **yes** | yes |
| Works through plain HTTP infra | ✅ | ✅ (watch timeouts) | ✅ (disable buffering) | needs Upgrade support | ✅ |
| Server complexity | lowest | medium (cursors, timeouts) | **low** | high | medium (retries, signatures) |
| Browser API | `fetch` | `fetch` loop | `EventSource` | `WebSocket` | n/a |

## 7. How this maps onto the server's resources

What actually limits you is usually **connections, not CPU**:

| Resource | Short poll | Long poll / SSE / WS |
|---|---|---|
| File descriptors (`ulimit -n`, default often 1024) | brief | **one per viewer, held** |
| Nginx `worker_connections` (default 512–768) | brief | one (or two, counting the upstream) per viewer |
| Kernel socket buffers | brief | per connection, held |
| Request threads (Tomcat, default 200) | one per in-flight request | **not held** with async servlets / SSE |
| CPU per update | controller + DB per poll | serialise once, write N times |

That is why 10k viewers is a **connection-count problem** and why the fix is more instances plus raised limits, not a faster CPU.

## 8. Why SSE was right for Mentimeter (and when I'd switch)

**SSE fits because:**
1. Results flow only server → client, and votes are naturally separate `POST`s with normal status codes, validation and error handling.
2. It is plain HTTP: the same Nginx, CORS, cookies and logs. No protocol upgrade.
3. The browser reconnects for free.
4. Server code is a ~35-line `PollEventService`, a map of emitters.
5. Updates are infrequent and small (a vote every few hundred ms at most), so WebSocket's 2-byte framing advantage doesn't matter.

**I'd move to WebSockets if** voters and presenter needed the same live channel: presenter controls ("next question", "lock voting"), live chat or Q&A upvotes, timed quiz answers where request overhead affects fairness, or binary payloads.

**I'd fall back to long or short polling** for clients on networks that block streaming. Many production systems use SSE or WebSockets with a polling fallback.

## 9. Quick answers

- **"Why not WebSockets?"** My data flows one way. SSE gives push latency over plain HTTP with built-in reconnect, and votes stay as ordinary POSTs. WebSockets would add a custom message protocol, manual reconnect and resubscribe, and proxy upgrade config, with no benefit.
- **"Does SSE hold a thread per client?"** Not in Spring MVC. `SseEmitter` uses Servlet async, so the request thread is released. What each client holds is a socket, a file descriptor and buffers, which is why connection limits are what you scale against.
- **"How do you detect a dead SSE client?"** You can't until you write. I send a comment heartbeat every 25 s and clean up on the failed `send()`. Because of TCP buffering the first write to a dead socket can succeed, so detection takes up to two cycles.
- **"How do you scale SSE across instances?"** Each instance holds only its own connections. Votes go through Redis Pub/Sub on per-poll channels, so every instance with viewers for that poll gets the event and pushes it locally. No sticky sessions are needed.
- **"What's the HTTP/1.1 gotcha?"** Six connections per origin, and each SSE stream uses one for good. Serve over HTTP/2.

## 10. Experiments to try

```bash
# Watch the raw SSE stream (-N = no buffering)
curl -N http://localhost:8080/api/polls/7/stream

# Feel short polling's cost: count requests
watch -n 2 'curl -s -o /dev/null -w "%{size_header}+%{size_download} bytes\n" localhost:8080/api/polls/7/results'

# Watch a WebSocket handshake + frames: open DevTools → Network → WS → Messages
# Watch your SSE events: DevTools → Network → stream request → EventStream tab
```
