# Curated Evidence Artifacts

Experiment commands write raw output to this directory, but raw artifacts are local by default. Live-platform transcripts and screenshots can contain third-party program content, names, faces, signed media locations, or very large event logs; they are not automatically suitable for a public repository.

The public allowlist contains only artifacts required by the dated validation report and reviewed for credentials and reusable signed URLs:

- `true-sync-vod-probe.json`: controlled synthetic VOD end-to-end metrics;
- `true-sync-vod-probe.png`: controlled synthetic VOD overlay screenshot;
- `true-sync-vod-latency-spike-probe.json`: controlled provider/network long-tail evidence;
- `media-clock-soak-600s.json`: controlled ten-minute media-clock results;
- `bilibili-vod-capability-probe.json`: sanitized public capability metadata without a reusable signed media URL.

Do not expand this allowlist merely because a probe generated a file. Before publishing an artifact, verify its necessity, size, copyright/privacy exposure, credentials, cookies, authorization headers, query signatures, account state, and whether aggregate metrics would prove the same claim with less data.

The commands and acceptance rules are documented in [`dev-docs/testing.md`](../dev-docs/testing.md); conclusions and limitations are recorded in the [dated validation report](../dev-docs/experiments/2026-08-03-product-core-validation.md).
