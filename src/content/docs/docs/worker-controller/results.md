---
title: "Results"
sidebar:
  order: 4
---
## Qwen/Qwen3-8B, TP=2, 2× V100S-32GB

| Phase | Standard vLLM | Worker Controller | Saving |
|---|---|---|---|
| Spawn overhead | 1.49 s | **0.00 s** | 1.49 s |
| Distributed init | 0.78 s | **0.15 s** | 0.63 s |
| Weights load | 6.87 s | 7.16 s | −0.29 s |
| **Engine total** | **11.72 s** | **9.46 s** | **2.26 s (−19.3%)** |
| Non-weight executor time | 3.00 s | 0.61 s | **−79.7%** |

**Setup controls:** `--enforce-eager`, `--gpu-memory-utilization 0.8`, `--num-gpu-blocks-override 1`, `VLLM_SKIP_KERNEL_WARMUP=1`, models pre-staged in `/dev/shm`, `fastsafetensors` loader. n = 10 baseline runs and 9 Worker Controller runs, reported with 95% CIs.

## Per-phase comparison

![Per-phase engine initialisation time, mean with 95% confidence intervals](/img/docs/worker-controller/timing-per-phase.png)

![Stacked engine initialisation breakdown](/img/docs/worker-controller/timing-stacked.png)

## Full timing breakdown

| Phase | Standard vLLM (s) | Worker Controller (s) | Saving (s) |
|---|---|---|---|
| Executor total | 9.87 | 7.77 | 2.10 |
| Overhead | 0.06 | 0.00 | 0.06 |
| Model loading subtotal | 9.81 | 7.77 | 2.04 |
| Spawn overhead | 1.49 | 0.00 | 1.49 |
| Dist init | 0.78 | 0.15 | 0.63 |
| Weights load | 6.87 | 7.16 | −0.29 |
| Runner init | 0.07 | 0.05 | 0.02 |
| Config + cleanup | 0.60 | 0.40 | 0.20 |
| RPC overhead | 0.00 | 0.01 | −0.01 |
| KV cache init total | 0.01 | 0.01 | 0.00 |
| Allocation + warmup | 0.00 | 0.00 | 0.00 |
| Other init | 1.84 | 1.67 | 0.17 |
| **Engine total** | **11.72** | **9.46** | **2.26** |

## Measuring things properly

- **Profile first, then decide.** The design came from a per-phase timing breakdown, not from a guess.
- **Isolate what you are measuring.** I turned off CUDA graphs, minimised the KV cache, skipped kernel warmup and pre-staged the weights in `/dev/shm`. That removed noise unrelated to my change.
- **Sanity-check bottlenecks with first principles.** The measured PCIe H2D bandwidth is about 12.3 GB/s, so 8 GB *should* take about 0.65 s, yet weight loading took 6.87 s. So loading is **not PCIe-bound** on this server. That is a useful finding and points to future work.
- **Report the honest framing.** 19.3% end-to-end looks modest because weight loading dominates. The **79.7%** reduction in non-weight time is the real effect of the change. A good write-up shows both and explains why.
- Use repeated runs with confidence intervals, not single numbers. Show both per-phase and stacked charts.

## Limitations and future work

- **Model weight caching and prefetching:** loading weights into GPU memory still dominates start-up time.
- **Direct worker attachment:** attach engines straight to workers and skip the ProxyExecutor relay hop.
- **Pull requests:** address maintainer feedback on the PRs to `vllm` and `vhive-serverless/vllm` to bring the feature upstream.
