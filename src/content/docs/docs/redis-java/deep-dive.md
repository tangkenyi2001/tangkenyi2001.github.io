---
title: "TCP, byte streams and strings"
sidebar:
  order: 2
---
Companion to [Redis in Java](/docs/redis-java/overview). This follows a command from `redis-cli` through the kernel, into my Java server as raw bytes, through `RESPParser` into `String`s, and back out again. Code references are to `codecrafters-redis-java/src/main/java/`.

## 1. The layers a command passes through

```
redis-cli                                                   my Java server
─────────                                                   ──────────────
"SET fruit apple"                                           List<String> ["SET","fruit","apple"]
      │ encode to RESP bytes                                       ▲ RESPParser (bytes → Strings)
      ▼                                                            │
write(fd, bytes) ──▶ kernel send buffer                     InputStream.read()  (JVM → read() syscall)
                         │ TCP: segments, seq numbers, ACKs        ▲
                         ▼                                         │
                     IP packets ──▶ loopback / NIC ──▶ ... ──▶ kernel receive buffer
```

My code only ever sees the top layer: **a sequence of bytes, in order, with no gaps and no duplicates.** Everything below (splitting into packets, retransmitting lost ones, putting them back in order) is TCP's job, done by the OS kernel.

## 2. A TCP connection, start to finish

### 2.1 Listening (`server/Server.java`)
```java
serverSocket = new ServerSocket(6379);   // socket() + bind(:6379) + listen(backlog=50)
serverSocket.setReuseAddress(true);
```
- `bind` claims port 6379. `listen` tells the kernel to start accepting connections for it.
- The **backlog** (Java's default is 50) is the kernel's queue of *fully connected* clients waiting for my code to call `accept()`.
- `setReuseAddress(true)` (`SO_REUSEADDR`) lets me restart the server straight away. Without it, the port can stay unavailable for up to a couple of minutes while old connections sit in **`TIME_WAIT`**. Note: it only takes effect if set *before* `bind`. `new ServerSocket(port)` binds in the constructor, so the correct form is `new ServerSocket()` → `setReuseAddress(true)` → `bind(new InetSocketAddress(port))`.

### 2.2 The three-way handshake, done by the kernel
```
client                         server kernel
  │── SYN (seq=x) ───────────────▶│
  │◀────────── SYN-ACK (seq=y, ack=x+1)
  │── ACK (ack=y+1) ─────────────▶│   → connection is ESTABLISHED, placed in the backlog queue
```
**My Java code doesn't take part.** By the time `accept()` returns, the connection already exists. `accept()` just takes it off the queue.

### 2.3 `accept()` returns a *new* socket
```java
Socket clientSocket = serverSocket.accept();
new Thread(() -> handleClient(clientSocket)).start();
```
- The listening socket keeps listening. Each `accept()` creates a **new socket with its own file descriptor**.
- A common misconception: every client connection is *also* on server port 6379. The kernel tells them apart by the **4-tuple** `(client IP, client port, server IP, server port)`. Each `redis-cli` gets a random ephemeral client port (e.g. 54312), which makes its tuple unique.
- Look for yourself: `lsof -nP -iTCP:6379` shows one `LISTEN` line plus one `ESTABLISHED` line per client.

### 2.4 Closing
| Event | What happens | What my `read()` sees |
|---|---|---|
| Client closes cleanly | It sends **FIN** ("I'm done sending") | `read()` returns **-1** (end of stream) |
| Client crashes or is killed | Its kernel usually sends FIN or **RST** | `-1`, or an `IOException: Connection reset` |
| Network cable pulled | Nothing arrives at all | `read()` **blocks forever** (unless you set `setSoTimeout` or TCP keepalive) |

The side that closes first ends up in `TIME_WAIT`. My server never calls `clientSocket.close()`, so each disconnected client leaks a file descriptor. That is a fix for my to-do list (try-with-resources around the socket).

## 3. "TCP is a stream, not messages": the most important idea

TCP guarantees **order and completeness of bytes**. It does **not** keep the boundaries of your `write()` calls. The sender writes:

```
write("*1\r\n$4\r\nPING\r\n")      write("*1\r\n$4\r\nPING\r\n")
```
The receiver's `read()` calls might return:

```
"*1\r\n$4\r\nPI"   "NG\r\n*1\r\n$4\r\nPING\r\n"     ← split in the middle, then merged
```

Why it happens:
- **Segmentation:** big writes are split to fit the MSS (around 1460 bytes on Ethernet, around 16–64 KB on loopback).
- **Nagle's algorithm:** the sender's kernel may wait briefly and combine small writes into one segment. (`socket.setTcpNoDelay(true)` turns it off.)
- **Receive buffer:** whatever has arrived sits in the kernel buffer. One `read()` takes as much as is available, which might be half a command or three commands.
- **Pipelining:** `redis-cli --pipe` and client libraries deliberately send many commands without waiting for replies.

**So the *protocol* must define message boundaries.** There are only three ways to do it:
1. **Delimiters**: read until a special byte sequence (`\r\n`). Used by HTTP headers and RESP's type lines.
2. **Length prefix**: say up front how many bytes follow (`$5\r\n` + 5 bytes). Used by RESP bulk strings, HTTP `Content-Length`, Kafka and gRPC frames.
3. **Fixed size**: every message is N bytes.

RESP mixes 1 and 2. My parser works with partial and merged reads **because it never assumes one `read()` equals one command**. It pulls bytes one at a time, or exactly N at a time, from the stream until the grammar says the command is complete. Pipelined commands are simply handled in order as the `while(true)` loop calls `parse` again.

## 4. Kernel buffers, blocking and backpressure

Each socket has two kernel buffers:

```
            my process                     kernel
  out.write(bytes) ──────▶ [ send buffer    ] ──TCP──▶ network
  in.read()        ◀────── [ receive buffer ] ◀──TCP── network
```

- **`read()` blocks** while the receive buffer is empty. My client thread sleeps in the kernel, using no CPU, until bytes arrive or the connection closes. That is why each client needs its own thread in my design: a blocked thread can't serve anyone else.
- **`write()` usually returns immediately.** It copies bytes into the send buffer, and the kernel transmits them later. "Write succeeded" means **"queued locally"**, not "delivered". This is exactly why, in Mentimeter, the first SSE write to a dead client *succeeded*: it only filled a local buffer.
- **`write()` blocks when the send buffer is full.** This happens when the peer isn't reading and its receive window (advertised in every ACK) has dropped to 0. That is **TCP flow control**, built-in backpressure. A slow client can stall a thread that writes to it.
- `flush()` on a raw `SocketOutputStream` does nothing (there is no Java-level buffer). It matters only when you wrap the stream in `BufferedOutputStream`. Keeping it in `ResponseHandler` is harmless and protects you if you add buffering later.

## 5. From the kernel into Java: `InputStream`

### 5.1 `read()` returns an `int`, not a `byte`. Why?
```java
int b = in.read();   // 0..255 for a byte, or -1 for end-of-stream
```
A Java `byte` is **signed**: -128 to 127. If `read()` returned a `byte`, the value `0xFF` (255) would be -1 and couldn't be told apart from "end of stream". So `read()` returns the byte as an **unsigned value in an int** (0–255) and keeps -1 as the sentinel. That is why my loop is `while ((b = in.read()) != -1)`.

The trap the other way round: `byte[] buf` holds signed values, so `buf[i]` for `0xE9` is `-23`. To get the unsigned value use `buf[i] & 0xFF` → 233.

### 5.2 Every `read()` on a raw socket stream is a system call
`socket.getInputStream()` is unbuffered. My `readLine` calls `in.read()` once per byte, and **each call goes into the kernel**. For `*3\r\n$3\r\nSET\r\n...` that is dozens of syscalls per command. The fix is one line:
```java
InputStream in = new BufferedInputStream(clientSocket.getInputStream());  // create ONCE per client
```
Now one syscall pulls up to 8 KB into a Java array, and later `read()`s are just array lookups. (Create it **once**, outside the loop. A new buffered wrapper on each loop would throw away bytes already read ahead, such as a pipelined second command.)

### 5.3 `readNBytes(n)` hides the partial-read loop
`in.read(buf)` may return fewer bytes than asked for (only what has arrived so far). `readNBytes(n)` (Java 11+) loops internally until it has exactly `n` bytes or reaches EOF. That is exactly right for a length-prefixed payload:
```java
parsedCommands.add(new String(in.readNBytes(commandLen), StandardCharsets.UTF_8));
in.readNBytes(2);   // consume the trailing \r\n
```

## 6. Bytes → characters → `String`

### 6.1 Bytes have no meaning until you choose an encoding
The byte `0x41` is only "A" because we agree to use **ASCII**. An **encoding** (charset) maps between bytes and characters:

| Encoding | Bytes per char | Covers | "A" | "é" | "😀" |
|---|---|---|---|---|---|
| ASCII | 1 (7-bit) | 128 chars | `41` | — | — |
| ISO-8859-1 (Latin-1) | 1 | 256 chars | `41` | `E9` | — |
| **UTF-8** | 1–4 | all of Unicode | `41` | `C3 A9` | `F0 9F 98 80` |
| UTF-16 (Java's internal `char`) | 2 or 4 | all of Unicode | `0041` | `00E9` | `D83D DE00` (surrogate pair) |

UTF-8 is designed so **ASCII bytes are valid UTF-8 and mean the same thing**, and every byte of a multi-byte character is ≥ `0x80`. So a `\r` (`0x0D`) or `\n` (`0x0A`) byte can **never** appear inside a multi-byte character. That makes scanning for `\r\n` in raw bytes safe even if the payload is UTF-8.

### 6.2 What my parser actually does
Two different conversions are used for two different parts of the message.

**Header lines (`*2`, `$4`): `(char) b`, one byte at a time:**
```java
char c = (char) b;          // b is 0..255
readString.append(c);
```
Casting 0–255 straight to a `char` maps byte N to Unicode code point N. That is exactly **Latin-1 decoding**. For RESP's control lines (only `*`, `$`, `+`, digits, `\r`, `\n`, all ASCII) it gives the right answer. It would garble multi-byte UTF-8 (`C3 A9` → two characters `Ã©`), but control lines never contain any.

**Payloads (`ECHO`, `hey`, values): decode a whole length-prefixed chunk as UTF-8:**
```java
new String(in.readNBytes(commandLen), StandardCharsets.UTF_8);
```
That is correct: the payload is read as **N bytes first**, then decoded. RESP lengths count **bytes**, not characters.

**Numbers are text too:** `$4` → `readLine` gives `"$4"` → `substring(1)` = `"4"` → `Integer.parseInt` turns the digit character `'4'` (byte `0x34`) into the int 4. The digit's value is `byte - 0x30` (`'0'` = 48). Binary protocols such as Kafka's would send 4 as raw big-endian bytes `00 00 00 04` and read it with `DataInputStream.readInt()`. RESP chose text so a human can type it into `telnet`.

### 6.3 Byte-by-byte trace of `ECHO hey`
`redis-cli ECHO hey` sends 23 bytes:

```
offset: 00 01 02 03 04 05 06 07 08 09 10 11 12 13 14 15 16 17 18 19 20 21 22
hex:    2A 32 0D 0A 24 34 0D 0A 45 43 48 4F 0D 0A 24 33 0D 0A 68 65 79 0D 0A
char:   *  2  \r \n $  4  \r \n E  C  H  O  \r \n $  3  \r \n h  e  y  \r \n
```

| Step | Code | Bytes used | Result |
|---|---|---|---|
| 1 | `readLine` (header) | 00–03 | `"*2"` → `commandCount = 2` |
| 2 | `readLine` | 04–07 | `"$4"` → `commandLen = 4` |
| 3 | `readNBytes(4)` → UTF-8 | 08–11 | `"ECHO"` |
| 4 | `readNBytes(2)` | 12–13 | `\r\n` discarded |
| 5 | `readLine` | 14–17 | `"$3"` → 3 |
| 6 | `readNBytes(3)` → UTF-8 | 18–20 | `"hey"` |
| 7 | `readNBytes(2)` | 21–22 | `\r\n` discarded |
| → | | | `["ECHO", "hey"]` |

How my `readLine` handles `\r\n`: on `\r` it sets `flag = true` and does **not** append it. On `\n` with `flag` set it stops. So the returned line has no line ending. (Side effect: a lone `\r` not followed by `\n` is silently dropped. That never happens in valid RESP headers.)

## 7. `String` → bytes on the way back (and a real bug)

```java
// responses/ResponseHandler.java
out.write(response.getBytes(StandardCharsets.UTF_8));
```
Encoding as UTF-8 is correct. The problem is **upstream, in how the length is computed**:

```java
// encoders/BulkStringEncoder.java
parsedString.append('$');
parsedString.append(response.get(0).length());   // ← counts UTF-16 chars, not bytes!
```

`String.length()` counts **UTF-16 code units**. RESP's `$N` must be the **UTF-8 byte count**:

| Value | `String.length()` | UTF-8 bytes | What my server sends | What the client does |
|---|---|---|---|---|
| `"hey"` | 3 | 3 | `$3\r\nhey\r\n` ✅ | fine |
| `"café"` | 4 | **5** (`63 61 66 C3 A9`) | `$4\r\ncafé\r\n` ❌ | reads 4 bytes `caf\xC3`, then expects `\r\n` but sees `A9 0D`. **Protocol error**, and the stream is out of sync from then on |
| `"😀"` | **2** (surrogate pair) | **4** | `$2\r\n😀\r\n` ❌ | same failure |

Try it: `redis-cli SET k café` then `redis-cli GET k`.

**Fix:** encode first, then measure the bytes:
```java
byte[] payload = value.getBytes(StandardCharsets.UTF_8);
out.write(("$" + payload.length + "\r\n").getBytes(StandardCharsets.US_ASCII));
out.write(payload);
out.write("\r\n".getBytes(StandardCharsets.US_ASCII));
```
Better still, make encoders produce `byte[]` instead of `String`, so the byte/char confusion can't happen. (`ArrayEncoder` has the same `length()` problem, and is also missing the `\r\n` after the length.)

### 7.1 The deeper lesson: Redis is *binary-safe*, my server isn't
Real Redis values are arbitrary **bytes**: JPEGs, protobufs, compressed blobs. Redis never decodes them. My server turns every payload into a Java `String` with UTF-8, so any byte sequence that isn't valid UTF-8 (e.g. `FF FE`) becomes the replacement character `U+FFFD` (`EF BF BD`) and **the data is silently corrupted**. Storing values as `byte[]` (wrapped in a key class with `equals`/`hashCode` based on the bytes) would make it binary-safe. **Rule of thumb: decode at the edges only where you *know* the data is text.**

## 8. The whole round trip: `redis-cli SET fruit apple PX 100`

1. `redis-cli` connects. The kernels do SYN / SYN-ACK / ACK. My `accept()` returns and a thread starts `handleClient`.
2. The client writes 52 bytes: `*5\r\n$3\r\nSET\r\n$5\r\nfruit\r\n$5\r\napple\r\n$2\r\nPX\r\n$3\r\n100\r\n`. They land in the server's kernel receive buffer.
3. The thread, blocked in `read()`, wakes up. `RESPParser` reads `*5` → 5 elements, each a `$N` line plus N bytes decoded as UTF-8 → `["SET","fruit","apple","PX","100"]`.
4. `CommandHandler` looks up `"SET"` → `SetFunction` sees `args.size() > 2`, `"PX"` → `Long.parseLong("100")` → `expiresAt = now + 100`.
5. `Cache.set` writes both `ConcurrentHashMap`s. It returns `["SIMPLE","OK"]`.
6. `SimpleEncoder` → `"+OK\r\n"` → `getBytes(UTF_8)` → `2B 4F 4B 0D 0A` → `out.write` copies them into the kernel send buffer and returns at once.
7. The kernel sends a segment. The client's kernel ACKs it. `redis-cli` reads `+OK\r\n` and prints `OK`.
8. The thread loops back into `parse` → blocks in `read()` waiting for the next command.
9. The client exits → FIN → `read()` returns -1 → `readLine` returns `""` → `parse` returns `null` → the loop breaks.

## 9. Experiments to make this concrete

```bash
# Talk RESP by hand — no redis-cli
printf '*1\r\n$4\r\nPING\r\n' | nc localhost 6379             # → +PONG

# Pipelining: two commands in ONE write — proves the parser handles merged reads
printf '*1\r\n$4\r\nPING\r\n*2\r\n$4\r\nECHO\r\n$2\r\nhi\r\n' | nc localhost 6379

# Split one command across two writes with a pause — proves it handles partial reads
(printf '*2\r\n$4\r\nEC'; sleep 1; printf 'HO\r\n$2\r\nhi\r\n') | nc localhost 6379

# See exact bytes
printf '*2\r\n$4\r\nECHO\r\n$3\r\nhey\r\n' | xxd
redis-cli ECHO café | xxd                                       # see the multi-byte é

# See the connections and their states
lsof -nP -iTCP:6379
netstat -an | grep 6379                                         # LISTEN / ESTABLISHED / TIME_WAIT

# Watch the handshake, data and FIN on loopback (macOS)
sudo tcpdump -i lo0 -nn -X port 6379
```

## 10. Takeaways

- **TCP is a reliable, ordered byte stream with no message boundaries.** Framing (delimiters or length prefixes) is the application protocol's job.
- **`accept()` gives a new socket per client.** All of them share server port 6379 and are told apart by the 4-tuple.
- **`write()` success means "queued in the kernel"**, not "delivered". Dead peers are found on a later write or read.
- **`read()` returns an int** so 0–255 and the -1 EOF sentinel don't collide with Java's signed `byte`.
- **Buffer socket streams.** An unbuffered `read()` is one syscall per byte.
- **Lengths on the wire are byte counts.** `String.length()` counts UTF-16 units, and mixing them up breaks any non-ASCII value.
- **Binary-safe means never decoding what you don't need to.** Keep values as `byte[]`.
