---
title: "Background"
sidebar:
  order: 1
---
:::note
This project, conducted as my Final Year Project at NTU, re-engineers the vLLM worker-controller architecture. My goal was to reduce cold start latency in large language model inference. You can view the repository [here](https://github.com/tangkenyi2001/vllm/tree/48e819ed4553ac0f3bd57db1956b43eba401a08d/vllm/worker_controller)
:::

## Outcome

I designed and built a **pre-warmed Worker Controller** for vLLM. On the measured setup, it cut end-to-end engine initialisation time by **19.3%** (11.72 s → 9.46 s) and the non-weight-loading executor time by **79.7%** (3.00 s → 0.61 s). PRs were raised to upstream `vllm` and to `vhive-serverless/vllm`.

## The problem in one picture

When a new model is requested (a scale-out event), stock vLLM does all of this **in order** before it can serve a single token:

```
T_startup = t_spawn + t_lib + t_cuda + t_nccl + t_weights
            └──────── model-agnostic ───────┘   └ model-specific ┘
```

| Phase | What happens | Measured (baseline) |
|---|---|---|
| `t_spawn` | Start a fresh Python interpreter (`spawn`), deserialise the config, set up IPC pipes | **1.49 s** |
| `t_lib` | Import `torch`, `transformers`, vLLM | (inside the spawn and init phases) |
| `t_cuda` + `t_nccl` | Create the CUDA context, the NCCL communicators and the tensor-parallel process groups | **0.78 s** |
| `t_weights` | Copy the weights from storage to GPU memory | **6.87 s** |

**The key insight:** the first four phases do not depend on which model will be loaded. vLLM still repeats them on every scale-out, because it ties the **worker process lifecycle** to the **model lifecycle**. The GPU sits idle and the user waits.

## Current vLLM implementation

![Current vLLM implementation](/img/docs/portfolio-website/worker-controller/api_layer.png)

![Changing models in stock vLLM](/img/docs/portfolio-website/worker-controller/change_model.png)
