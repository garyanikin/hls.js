/* eslint-env node */
/**
 * Benchmarks the PES buffer pool in the TS demuxer against the unpatched
 * demuxer at the merge base with master.
 *
 * Builds scripts/pes-pool-bench-entry.ts twice — once against this checkout
 * (pooled demuxer) and once against a base checkout (unpatched demuxer) —
 * then runs the same synthetic workloads through both. A Uint8Array
 * allocation counter is installed around the demux calls only: workload
 * synthesis is not counted. Reported numbers are demuxer-side allocations
 * (including detach, parameter-set, and metadata copies) and elapsed time;
 * the counter is a V8-level approximation and runs are single-shot.
 *
 * Usage:
 *   node scripts/bench-pes-pool.js [path-to-base-checkout]
 *
 * `path-to-base-checkout` defaults to ../hls.js-base relative to this
 * checkout (a worktree at the merge base of the PR branch and upstream
 * master).
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildNodeBundle } = require('./pes-pool-node-bundle');

const MB = 1024 * 1024;

function fmtBytes(bytes) {
  if (bytes >= MB) {
    return `${(bytes / MB).toFixed(2)} MB`;
  }
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function fmtInt(n) {
  return n.toLocaleString('en-US');
}

async function build(entryFile, outputFile, demuxSrcDir) {
  await buildNodeBundle({ entryFile, outputFile, demuxSrcDir });
  return require(outputFile);
}

async function main() {
  const checkout = path.resolve(process.argv[2] || '../hls.js-base');
  const demuxSrc = path.join(checkout, 'src', 'demux');
  if (!fs.existsSync(path.join(demuxSrc, 'tsdemuxer.ts'))) {
    throw new Error(`no src/demux/tsdemuxer.ts under ${checkout}`);
  }
  const entryFile = path.join(__dirname, 'pes-pool-bench-entry.ts');
  const pooledFile = path.join(
    os.tmpdir(),
    `pes-pool-bench-pooled-${process.pid}.js`,
  );
  const baseFile = path.join(
    os.tmpdir(),
    `pes-pool-bench-base-${process.pid}.js`,
  );

  try {
    const pooled = await build(entryFile, pooledFile);
    const base = await build(entryFile, baseFile, demuxSrc);

    // Workloads are synthesized once (outside the allocation counter) and
    // shared between both variants.
    const workloads = pooled.prepareWorkloads();
    const pooledStats = pooled.runWorkloads(workloads, true);
    const baseStats = base.runWorkloads(workloads, false);

    const total = {
      pooledAllocs: 0,
      pooledBytes: 0,
      baseAllocs: 0,
      baseBytes: 0,
    };
    for (let i = 0; i < workloads.length; i++) {
      const p = pooledStats[i];
      const b = baseStats[i];
      total.pooledAllocs += p.backingAllocs;
      total.pooledBytes += p.backingBytes;
      total.baseAllocs += b.backingAllocs;
      total.baseBytes += b.backingBytes;
      const reuse =
        b.backingBytes > 0 ? 1 - p.backingBytes / b.backingBytes : 0;
      console.log(`${workloads[i].name}`);
      console.log(`  PES payload in:  ${fmtBytes(p.pesPayloadBytes)}`);
      console.log(
        `  pooled:          ${fmtInt(p.backingAllocs)} allocs, ${fmtBytes(
          p.backingBytes,
        )} (${fmtInt(p.viewAllocs)} views), ${p.elapsedMs.toFixed(1)} ms`,
      );
      console.log(
        `  unpooled:        ${fmtInt(b.backingAllocs)} allocs, ${fmtBytes(
          b.backingBytes,
        )} (${fmtInt(b.viewAllocs)} views), ${b.elapsedMs.toFixed(1)} ms`,
      );
      console.log(
        `  backing-bytes reduction vs unpooled: ${(reuse * 100).toFixed(1)}%`,
      );
    }
    const byteReduction = 1 - total.pooledBytes / total.baseBytes;
    console.log(`totals (${workloads.length} workloads)`);
    console.log(
      `  pooled:   ${fmtInt(total.pooledAllocs)} allocs, ${fmtBytes(
        total.pooledBytes,
      )}`,
    );
    console.log(
      `  unpooled: ${fmtInt(total.baseAllocs)} allocs, ${fmtBytes(
        total.baseBytes,
      )}`,
    );
    console.log(
      `  backing-bytes reduction vs unpooled: ${(byteReduction * 100).toFixed(
        1,
      )}%`,
    );
  } finally {
    fs.rmSync(pooledFile, { force: true });
    fs.rmSync(baseFile, { force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
