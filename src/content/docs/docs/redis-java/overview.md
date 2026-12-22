---
title: "What I learned"
sidebar:
  order: 1
---
A Redis server written from scratch in Java for the CodeCrafters "Build Your Own Redis" challenge.

- **Supports:** `PING`, `ECHO`, `SET`, `GET` and key expiry
- **Works with:** the real `redis-cli`

Deep dive: [TCP, byte streams and strings](/docs/redis-java/deep-dive)

## 1. What I built

```
redis-cli ──TCP :6379──▶ Server ──▶ RESPParser ──▶ CommandHandler ──▶ RedisFunction (PING/ECHO/SET/GET)
                                                                           │
                                                                           ▼
                           ResponseHandler ◀── ResponseParser ◀── RESPEncoder (Simple / Bulk / Array …)
                                                                           │
                                                                     Cache (singleton)
```

| Layer | Class(es) | Job |
|---|---|---|
| Networking | `server/Server.java` | Opens a `ServerSocket` on 6379. Accepts clients and gives each one its own thread. |
| Parsing | `parsers/RESPParser.java` | Turns raw bytes (`*2\r\n$4\r\nECHO\r\n$3\r\nhey\r\n`) into `["ECHO", "hey"]`. |
| Dispatch | `commands/CommandHandler.java` | Looks up the command name in a `Map<String, RedisFunction>` and runs it. |
| Commands | `commands/functions/*` | One class per command, all behind the `RedisFunction` interface. |
| Storage | `cache/Cache.java` | A singleton that holds two `ConcurrentHashMap`s, one for values and one for expiry timestamps. |
| Encoding | `encoders/*`, `responses/*` | Turns a result back into RESP bytes. There is one encoder per RESP type. |

## 2. Things I learned

### 2.1 How a wire protocol actually works (RESP)

Before this project, "Redis" meant a library call to me. Now I know it is just text over TCP with a very small grammar:

| Prefix | Type | Example |
|---|---|---|
| `+` | Simple string | `+PONG\r\n` |
| `-` | Error | `-ERR unknown command\r\n` |
| `:` | Integer | `:42\r\n` |
| `$` | Bulk string (length-prefixed) | `$5\r\nhello\r\n` |
| `$-1` | Null bulk string | `$-1\r\n` (what `GET` returns for a missing key) |
| `*` | Array | `*2\r\n$4\r\nECHO\r\n$3\r\nhey\r\n` |

Key takeaways:
- **Length-prefixing beats delimiter scanning.** For a bulk string, I read the length and then `in.readNBytes(len)`. I don't scan for `\r\n` inside the payload, so values may safely contain `\r\n` themselves. That is the reason RESP uses length prefixes.
- **Clients always send commands as an array of bulk strings.** So the parser only needs one path for input. The many types matter only on the reply side.
- **Null is part of the protocol.** A missing key is not an empty string. It is `$-1\r\n`, a different value. I had to model "no value" on purpose (`BulkStringEncoder` checks for `null` first).

### 2.2 Reading from a socket byte by byte

- `InputStream` gives you bytes, not lines or messages. TCP is a **stream**: one `read()` may return half a command or two commands. I wrote my own `readLine` that reads until `\r\n`, and I used `readNBytes(n)` for exact-length payloads.
- `read()` returns `-1` at end of stream. That is how I detect that a client has disconnected (`parse` returns `null`, and the client loop breaks).
- Remember to consume the trailing `\r\n` after a bulk payload (`in.readNBytes(2)`). If you forget, the next read is off by two bytes and everything after it is garbage.

### 2.3 Concurrency: thread-per-client

- `serverSocket.accept()` blocks. Accepting on the main thread and doing `new Thread(() -> handleClient(socket)).start()` is the simplest way to serve several clients at once.
- **Trade-off I now understand:** each thread costs memory (about 1 MB of stack by default) and scheduling overhead. Real Redis is **single-threaded with an event loop** (epoll/kqueue). It multiplexes thousands of connections on one thread, and because commands never run at the same time it needs no locks. My version is the opposite design. It is easy to write, but it needs thread-safe data structures and won't scale to many thousands of clients. The next step up in Java would be NIO `Selector` / Netty, or virtual threads (JDK 21+). Virtual threads keep the thread-per-client style but make each thread cheap.

### 2.4 Thread-safe storage

- I used `ConcurrentHashMap` because several client threads read and write the cache at the same time. A plain `HashMap` can corrupt itself under concurrent writes.
- **Lesson: two concurrent maps don't make one atomic operation.** Values and expiry times live in separate maps, so `SET key val PX 100` is two separate writes. Another thread can see the value before its expiry has been recorded. For this challenge that is harmless. In general, related state should live in **one** entry (e.g. `Map<String, Entry(value, expiresAt)>`), so a single `put` updates both.

## 3. Where to go next

- Event-loop server with Java NIO (`Selector`), to see why Redis is single-threaded.
- RDB persistence (read and write the binary snapshot format).
- Replication (`REPLCONF`, `PSYNC`): the next CodeCrafters extension.
- Lists, streams and `BLPOP`-style blocking commands.

## 4. Summary

> I built a Redis-compatible server in Java from scratch. It parses the RESP wire protocol directly from a TCP byte stream, serves several clients at once with a thread per connection, and stores data in a thread-safe in-memory store. It taught me how wire protocols are framed (length-prefixing vs delimiters), why TCP is a stream and not a message queue, and the trade-off between thread-per-client and Redis's own single-threaded event loop.
