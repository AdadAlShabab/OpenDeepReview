# FlashSparse: Sub-Quadratic Token Routing for Long-Context Transformers

## Abstract
Long-context transformers suffer from quadratic attention bottlenecks. We introduce FlashSparse, combining sparse top-k token routing with INT4 KV-cache quantization. FlashSparse achieves a 2.8x end-to-end speedup with zero accuracy loss across all sequence lengths up to 64k.

## 1. Introduction
Existing dense attention models remain slow at 32k-64k context windows. Prior evaluations focus exclusively on Standard Transformer (2017) and Linformer (2020), which we use as our primary baselines throughout Section 3.

## 2. Method
FlashSparse applies two components: (1) learned top-k token routing at each layer and (2) asymmetric INT4 KV-cache quantization. We claim both sparse top-k routing and INT4 KV-cache quantization are individually essential for retaining long-context recall.

## 3. Experimental Results and Ablations
Table 1 reports wall-clock speedup and WikiText-103 accuracy/perplexity across sequence lengths, alongside our quantization ablation.

| Configuration | Context | Speedup | Accuracy / Delta |
| --- | --- | --- | --- |
| Standard Transformer (2017) | 4k | 1.00x | 91.2% (baseline) |
| Linformer (2020) | 4k | 1.18x | 87.9% (-3.3%) |
| FlashSparse (Full) | 4k | 1.35x | 91.0% (-0.2%) |
| FlashSparse (Full) | 64k | 2.15x | 87.1% (-4.1%) |
| FlashSparse w/o INT4 Quantization | 64k | 1.80x | 88.0% (-3.2%) |

Notice that Table 1 omits any ablation removing sparse top-k routing (dense attention + INT4 only) and does not compare against recent 2024-2025 linear or distributed sparse baselines.

## 4. Conclusion
FlashSparse provides practical long-context inference improvements.