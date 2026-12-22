---
title: "Proposed Solution"
sidebar:
  order: 2
---
An extension to vLLM that keeps a **warm pool** of GPU worker processes. I took the idea from **AWS EC2 Warm Pools**.

```
                 POST /engines                            /v1/completions
External client ─────────────▶ Worker Controller        ◀───────── clients
                                    │                         │
                               ProxyEngine              API server (:8001+)
                                    │                         │
                               ProxyExecutor ◀── IPC queues ── RemoteExecutor
                                    │
                    ┌───────────────┼───────────────┐
                GPU Worker 1    GPU Worker 2    GPU Worker 3   (warm, CUDA ready, no model)
                    │               │
               ModelRunner     ModelRunner   (created lazily on load_model)
```

![Worker Controller deep dive](/img/docs/portfolio-website/worker-controller/deep-dive.png)

![High level architecture](/img/docs/portfolio-website/worker-controller/high-level-architecture.png)

## Idle and active states

**Idle:** workers are fully initialised with a dummy configuration and hold no model weights.

![Worker Controller in the idle state](/img/docs/worker-controller/state-idle.png)

**Active:** allocated workers create their model runner and load the requested model. The rest stay in the idle pool.

![Worker Controller with a loaded model](/img/docs/worker-controller/state-active.png)

**Lifecycle:** bootstrap the warm pool → `POST /engines` (reserve ranks, spawn the API server, `load_model`) → serve → `DELETE` (kill the API server, `unload_model`, free the VRAM, return the ranks to the pool).
