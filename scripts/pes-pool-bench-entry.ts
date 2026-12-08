// Entry for scripts/bench-pes-pool.js: synthetic MPEG-TS workloads run
// through the demuxer with a Uint8Array allocation counter installed around
// the demux calls only (workload synthesis happens before counting starts).
// The script bundles this entry twice: once against this checkout (pooled
// demuxer) and once against the merge-base checkout (unpatched demuxer), and
// runs the same prepared workloads through both.
import {
  ADTS_FRAME,
  avcAU,
  concat,
  demuxDirect,
  fakeSlice,
  IDR,
  makeDemuxer,
  num,
  pat,
  PES_AUDIO_SID,
  PES_VIDEO_SID,
  pesPackets,
  pmt,
  PPS,
  SAMPLE_PTS,
  SPS,
  videoTrack,
} from '../tests/unit/demuxer/tsdemuxer-scenarios';

const AUD = num(9, 240);
const VIDEO_PID = 256;
const AUDIO_PID = 257;
// 30 fps at 90 kHz
const VIDEO_FRAME_STEP = 3000;
// 1024 samples per AAC frame at 48 kHz = 1024/48000 s
const AUDIO_FRAME_STEP = 1920;

export interface WorkloadStats {
  name: string;
  pesPayloadBytes: number;
  backingAllocs: number;
  backingBytes: number;
  viewAllocs: number;
  elapsedMs: number;
}

export interface Workload {
  name: string;
  mode: 'llhls' | 'vod' | 'keyframes';
  chunks: Uint8Array[];
  pesPayloadBytes: number;
}

interface Counts {
  backingAllocs: number;
  backingBytes: number;
  viewAllocs: number;
}

/** Audio PES payload plus next CC for the audio PID. */
function audioPes(
  pts: number,
  ccStart: number,
): {
  packets: Uint8Array[];
  nextCc: number;
  payloadBytes: number;
} {
  const packets = pesPackets(
    AUDIO_PID,
    PES_AUDIO_SID,
    pts,
    new Uint8Array(ADTS_FRAME),
    ccStart,
  );
  return {
    packets,
    nextCc: (ccStart + packets.length) & 0x0f,
    payloadBytes: ADTS_FRAME.length,
  };
}

/** Video PES payload plus next CC for the video PID. */
function videoPes(
  pts: number,
  au: Uint8Array,
  ccStart: number,
): { packets: Uint8Array[]; nextCc: number } {
  const packets = pesPackets(VIDEO_PID, PES_VIDEO_SID, pts, au, ccStart);
  return { packets, nextCc: (ccStart + packets.length) & 0x0f };
}

// ---------------------------------------------------------------------------
// Workloads
// ---------------------------------------------------------------------------

/**
 * LL-HLS-like short parts on one demuxer instance: 600 parts of 200 ms, six
 * video frames (~8 KB each) plus one AAC frame per part, demuxed with
 * flush=true and the track samples cleared after each part the way the
 * remuxer consumes them. This is the flow the pool is built for.
 */
function buildLlhlsParts(): Workload {
  const FRAMES_PER_PART = 6;
  const PART_COUNT = 600;
  const SLICE_LEN = 8 * 1024;
  const chunks: Uint8Array[] = [];
  let payloadBytes = 0;
  let videoCc = 0;
  let audioCc = 0;
  for (let part = 0; part < PART_COUNT; part++) {
    const pieces: Uint8Array[] = [];
    if (part === 0) {
      pieces.push(pat(0), pmt(0));
    }
    for (let frame = 0; frame < FRAMES_PER_PART; frame++) {
      const pts =
        SAMPLE_PTS + (part * FRAMES_PER_PART + frame) * VIDEO_FRAME_STEP;
      const au =
        part === 0 && frame === 0
          ? avcAU(
              AUD,
              new Uint8Array(SPS),
              new Uint8Array(PPS),
              new Uint8Array(IDR),
              fakeSlice(0x41, SLICE_LEN),
            )
          : avcAU(AUD, fakeSlice(0x41, SLICE_LEN));
      const video = videoPes(pts, au, videoCc);
      videoCc = video.nextCc;
      pieces.push(...video.packets);
      payloadBytes += au.byteLength;
    }
    const audio = audioPes(
      SAMPLE_PTS + part * FRAMES_PER_PART * VIDEO_FRAME_STEP,
      audioCc,
    );
    audioCc = audio.nextCc;
    pieces.push(...audio.packets);
    payloadBytes += audio.payloadBytes;
    chunks.push(concat(...pieces));
  }
  return {
    name: 'llhls-parts',
    mode: 'llhls',
    chunks,
    pesPayloadBytes: payloadBytes,
  };
}

/**
 * VOD path: a fresh demuxer per 6 s segment — PAT/PMT plus 180 video frames
 * (~8 KB each) and 264 AAC frames, demuxed with flush=true in one call.
 * Nothing survives between segments, so the pool can only add overhead here.
 */
function buildVodSegment(): Workload {
  const SEGMENT_COUNT = 20;
  const FRAMES_PER_SEGMENT = 180;
  const AUDIO_PER_SEGMENT = 264;
  const SLICE_LEN = 8 * 1024;
  const chunks: Uint8Array[] = [];
  let payloadBytes = 0;
  for (let segment = 0; segment < SEGMENT_COUNT; segment++) {
    const pieces: Uint8Array[] = [pat(0), pmt(0)];
    let videoCc = 0;
    let audioCc = 0;
    for (let frame = 0; frame < FRAMES_PER_SEGMENT; frame++) {
      const pts =
        SAMPLE_PTS + (segment * FRAMES_PER_SEGMENT + frame) * VIDEO_FRAME_STEP;
      const au =
        frame === 0
          ? avcAU(
              AUD,
              new Uint8Array(SPS),
              new Uint8Array(PPS),
              new Uint8Array(IDR),
              fakeSlice(0x41, SLICE_LEN),
            )
          : avcAU(AUD, fakeSlice(0x41, SLICE_LEN));
      const video = videoPes(pts, au, videoCc);
      videoCc = video.nextCc;
      pieces.push(...video.packets);
      payloadBytes += au.byteLength;
    }
    for (let frame = 0; frame < AUDIO_PER_SEGMENT; frame++) {
      const pts =
        SAMPLE_PTS + (segment * AUDIO_PER_SEGMENT + frame) * AUDIO_FRAME_STEP;
      const audio = audioPes(pts, audioCc);
      audioCc = audio.nextCc;
      pieces.push(...audio.packets);
      payloadBytes += audio.payloadBytes;
    }
    chunks.push(concat(...pieces));
  }
  return {
    name: 'vod-segment',
    mode: 'vod',
    chunks,
    pesPayloadBytes: payloadBytes,
  };
}

/**
 * High-bitrate keyframe parts on one demuxer instance: 30 one-second parts,
 * each an ~800 KB keyframe plus three ~200 KB delta frames and one AAC
 * frame. Exercises reuse of the largest buffers in the pool.
 */
function buildKeyframeParts(): Workload {
  const PART_COUNT = 30;
  const KEYFRAME_LEN = 800 * 1024;
  const DELTA_LEN = 200 * 1024;
  const chunks: Uint8Array[] = [];
  let payloadBytes = 0;
  let videoCc = 0;
  let audioCc = 0;
  for (let part = 0; part < PART_COUNT; part++) {
    const pieces: Uint8Array[] = [];
    if (part === 0) {
      pieces.push(pat(0), pmt(0));
    }
    const partPts = SAMPLE_PTS + part * 6 * VIDEO_FRAME_STEP;
    const keyframeAu =
      part === 0
        ? avcAU(
            AUD,
            new Uint8Array(SPS),
            new Uint8Array(PPS),
            new Uint8Array(IDR),
            fakeSlice(0x41, KEYFRAME_LEN),
          )
        : avcAU(AUD, new Uint8Array(IDR), fakeSlice(0x41, KEYFRAME_LEN));
    const keyframe = videoPes(partPts, keyframeAu, videoCc);
    videoCc = keyframe.nextCc;
    pieces.push(...keyframe.packets);
    payloadBytes += keyframeAu.byteLength;
    for (let frame = 1; frame < 4; frame++) {
      const au = avcAU(AUD, fakeSlice(0x41, DELTA_LEN));
      const video = videoPes(partPts + frame * VIDEO_FRAME_STEP, au, videoCc);
      videoCc = video.nextCc;
      pieces.push(...video.packets);
      payloadBytes += au.byteLength;
    }
    const audio = audioPes(partPts, audioCc);
    audioCc = audio.nextCc;
    pieces.push(...audio.packets);
    payloadBytes += audio.payloadBytes;
    chunks.push(concat(...pieces));
  }
  return {
    name: 'keyframe-parts',
    mode: 'keyframes',
    chunks,
    pesPayloadBytes: payloadBytes,
  };
}

export function prepareWorkloads(): Workload[] {
  return [buildLlhlsParts(), buildVodSegment(), buildKeyframeParts()];
}

// ---------------------------------------------------------------------------
// Allocation counting
// ---------------------------------------------------------------------------

/**
 * Runs `fn` with a counting proxy installed as the global Uint8Array.
 * Backing-store allocations (new buffers, including copies made via slice)
 * are counted with their byte length; views over an existing ArrayBuffer
 * (subarray, and buffer constructors) are counted separately without bytes.
 * TypedArray.prototype.slice/subarray resolve their species constructor via
 * the instance's .constructor, so that property is pointed at the counter
 * for the duration of the run to catch those constructions as well.
 */
function countAllocations<T>(fn: () => T): { result: T; counts: Counts } {
  const RealUint8Array = Uint8Array;
  const counts: Counts = { backingAllocs: 0, backingBytes: 0, viewAllocs: 0 };
  const counter = new Proxy(RealUint8Array, {
    construct(target, args, newTarget) {
      const array = Reflect.construct(target, args, newTarget) as Uint8Array;
      const isView =
        args.length > 0 &&
        (args[0] instanceof ArrayBuffer ||
          (typeof SharedArrayBuffer !== 'undefined' &&
            args[0] instanceof SharedArrayBuffer));
      if (isView) {
        counts.viewAllocs++;
      } else {
        counts.backingAllocs++;
        counts.backingBytes += array.byteLength;
      }
      return array;
    },
    get(target, prop, receiver) {
      return prop === Symbol.species
        ? counter
        : Reflect.get(target, prop, receiver);
    },
  }) as unknown as typeof Uint8Array;

  const savedConstructor = RealUint8Array.prototype.constructor;
  const savedGlobal = (globalThis as any).Uint8Array;
  try {
    RealUint8Array.prototype.constructor = counter as any;
    (globalThis as any).Uint8Array = counter;
    return { result: fn(), counts };
  } finally {
    RealUint8Array.prototype.constructor = savedConstructor;
    (globalThis as any).Uint8Array = savedGlobal;
  }
}

function runWorkload(workload: Workload, usePool: boolean): WorkloadStats {
  const { result: elapsedNs, counts } = countAllocations(() => {
    const start = process.hrtime.bigint();
    if (workload.mode === 'vod') {
      for (let i = 0; i < workload.chunks.length; i++) {
        const demuxer = makeDemuxer(usePool);
        demuxDirect(demuxer, workload.chunks[i]);
        demuxer.destroy();
      }
    } else {
      const demuxer = makeDemuxer(usePool);
      for (let i = 0; i < workload.chunks.length; i++) {
        demuxDirect(demuxer, workload.chunks[i]);
        // The remuxer replaces track.samples with an empty array when it
        // consumes them; do the same here so the next part can recycle.
        videoTrack(demuxer).samples = [];
        (demuxer as any)._audioTrack.samples = [];
      }
      demuxer.destroy();
    }
    return Number(process.hrtime.bigint() - start);
  });
  return {
    name: workload.name,
    pesPayloadBytes: workload.pesPayloadBytes,
    backingAllocs: counts.backingAllocs,
    backingBytes: counts.backingBytes,
    viewAllocs: counts.viewAllocs,
    elapsedMs: elapsedNs / 1e6,
  };
}

export function runWorkloads(
  workloads: Workload[],
  usePool: boolean,
): WorkloadStats[] {
  return workloads.map((workload) => runWorkload(workload, usePool));
}
