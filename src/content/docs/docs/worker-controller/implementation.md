---
title: "Technical Implementation"
sidebar:
  order: 3
---
## Core components

| Component | Role |
|---|---|
| **Worker Controller** (`worker_controller.py`) | A long-lived control-plane daemon (FastAPI). It handles `POST /engines` and `DELETE /engines/{uuid}`, and spawns one API server process per engine. |
| **Resource Allocator** | An in-memory hashmap: GPU rank → Free/Assigned, `engine_uuid` → ranks, plus port assignment so engines don't collide. |
| **Dummy configs** (`DummyModelConfig`, `DummyVllmConfig`) | Placeholder configs that satisfy vLLM's config interface. Workers can then start *before* any model is known. |
| **Dynamic GPU worker** (`gpu_worker.py`) | Extends `WorkerBase`. It exposes `load_model` and `unload_model` RPCs, so weights can be swapped without restarting the process. |
| **ProxyExecutor** | Owned by the controller. It keeps a registry of engine → ranks → IPC queues, polls each engine's request queue, broadcasts calls to that engine's ranks, collects the results and sends them back. |
| **RemoteExecutor** | Used by each engine. It implements vLLM's normal `Executor` interface but forwards `collective_rpc` over IPC queues. **The rest of the vLLM engine doesn't know anything changed.** |

## Reading and changing a large real-world codebase

- I mapped vLLM's architecture before touching it: **control plane** (API server → `LLMEngine` → scheduler → `Executor`) vs **data plane** (`GPUWorker` → `ModelRunner`), connected by a shared-memory message queue (`rpc_broadcast_mq`).
- I learned how `VllmConfig` (with `ModelConfig`, `ParallelConfig`, `CacheConfig`) flows into every layer. That told me *where* the model name gets locked in too early.
- **Least-invasive change wins.** The `RemoteExecutor` implements the existing `Executor` interface, so the engine, scheduler and PagedAttention stay **unmodified**. That made the change reviewable and possible to upstream. A fork that rewrites the internals never gets merged.
- **Placeholders beat refactors.** Dummy configs let me satisfy constructor contracts without changing vLLM's config system everywhere.

## Systems and OS concepts made concrete

- **Process creation cost.** Python's `spawn` start method means a fresh interpreter, re-imported libraries and a pickled config. That costs about 1.5 s on its own.
- **CUDA contexts** are per process and created by a blocking driver call. That is why a *process* that already holds a context is valuable.
- **IPC design.** I used per-engine request and response queues, and a proxy that polls and relays. I learned the cost of extra hops: each call now goes engine → RemoteExecutor → ProxyExecutor → workers. I measured it and it was negligible next to the savings. I also found that **some state can't be pre-warmed**: the TP, PP and DP sub-groups depend on the model's parallelism config, which is why distributed init fell to 0.15 s and not to zero.
- **GPU memory hygiene.** `unload_model` must drop the model runner, the weight tensors *and* the KV cache references, then call CUDA memory cleanup. Otherwise the "free" worker still holds VRAM.
- **The warm-pool trade-off.** Keeping GPUs warm costs idle capacity and buys lower latency. That is the same economics as EC2 Warm Pools and serverless provisioned concurrency.
