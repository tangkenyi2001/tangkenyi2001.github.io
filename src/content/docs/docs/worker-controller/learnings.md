---
title: "What I learned"
sidebar:
  order: 5
---
## LLM serving fundamentals

- **Throughput vs latency** is the central tension. Latency is split into **TTFT** (time to first token) and **ITL** (inter-token latency).
- **KV cache:** decoding is autoregressive. Caching each layer's K and V tensors avoids recomputing attention over every earlier token at each step.
- **PagedAttention** (vLLM) manages the KV cache in fixed-size blocks, like OS virtual memory pages. This cuts fragmentation and lets more requests share the GPU.
- **Continuous batching** (Orca) adds and removes requests from a running batch at each iteration. It doesn't wait for the whole batch to finish.
- **Tensor parallelism** splits a model across GPUs. Every rank must take part in NCCL collectives, so **the slowest worker sets the start time** for the whole distributed engine.
- **The research landscape has gaps.** Most work optimises *steady-state throughput* (vLLM, SGLang, Orca) or *weight transfer* (Safetensors, ServerlessLLM's `O_DIRECT` loading, 6–10× faster). Almost nothing targets the *process initialisation* in between. Finding that gap was what made this a project.

## Research and open-source process

- **Ruiqi Lai** offered technical advice throughout and provisioned the GPU resources. Reading and discussing papers such as *ServerlessLLM* and *PagedAttention* with him, and learning about disaggregated inference before the project officially started, gave me a strong foundation.
- **Think independently.** Ruiqi challenged my assumptions and helped me reason through design trade-offs without spoon-feeding, which pushed me to take ownership of the technical direction.
- **Aim higher.** Prof. Dmitrii Ustiugov pushed me not to settle for the bare minimum, to hold my work to a higher bar and to justify my design choices clearly.
- **Upstreaming is its own skill.** I contributed Jupyter benchmark notebooks to a ServerlessLLM model-loading PR into **SGLang**. That taught me reproducible evidence and how maintainers judge PRs, and I applied it when raising PRs to `vllm` and `vhive-serverless/vllm`.
- **Position the work as complementary.** The Worker Controller *stacks with* faster loaders (ServerlessLLM) and throughput frameworks (vLLM/SGLang). It doesn't compete with them, and that is a stronger story.

## Summary

For my final year project, I profiled vLLM's engine start-up and found that 19.4% of engine initialisation time went to model-agnostic worker setup (process spawn, library imports, CUDA context) that was repeated on every scale-out. I designed a Worker Controller that keeps a warm pool of pre-initialised GPU workers with lazy `load_model`/`unload_model`, connected to engines that are created on demand through a proxy/remote executor over IPC queues. It doesn't change vLLM's scheduler or attention code. On Qwen3-8B with 2-way tensor parallelism, it removed the spawn overhead entirely (1.49 s → 0 s), cut non-weight start time by 79.7%, and reduced end-to-end engine start by 19.3%. I raised PRs upstream.
