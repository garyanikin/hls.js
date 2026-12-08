import { expect } from 'chai';
import baseFixtures from './pes-pool-fixtures';
import {
  ADTS_FRAME,
  avcAU,
  concat,
  demuxAndFlush,
  demuxDirect,
  fakeSlice,
  fixtureScenarios,
  HEVC_IDR,
  HEVC_PPS,
  HEVC_SPS,
  HEVC_VPS,
  ID3_PID,
  IDR,
  KLV_PID,
  klvPayload,
  makeDemuxer,
  mutate,
  pat,
  PES_AUDIO_SID,
  PES_ID3_SID,
  PES_VIDEO_SID,
  pesPackets,
  pmt,
  pmtWithId3,
  pmtWithKlv,
  PPS,
  runFixtureScenarios,
  runScenario,
  SAMPLE_PTS,
  scenarioMulti,
  scenarioOverflow,
  scenarioParts,
  scenarioSingle,
  scenarioSplitNal,
  SEI_NAL,
  snapshot,
  SPS,
  videoTrack,
} from './tsdemuxer-scenarios';
import { ChunkMetadata } from '../../../src/types/transmuxer';
import type { DemuxerResult } from '../../../src/types/demuxer';

function poolArrayBuffers(demuxer: any): ArrayBufferLike[] {
  const buffers: ArrayBufferLike[] = [];
  const keys = ['videoPesPool', 'audioPesPool', 'id3PesPool'];
  for (let k = 0; k < keys.length; k++) {
    const pool = demuxer[keys[k]] as any;
    for (let i = 0; i < pool.free.length; i++) {
      buffers.push(pool.free[i].buffer);
    }
    for (let i = 0; i < pool.busy.length; i++) {
      buffers.push(pool.busy[i].buffer);
    }
  }
  return buffers;
}

function sumPoolBytes(demuxer: any): number {
  const buffers = poolArrayBuffers(demuxer);
  let bytes = 0;
  for (let i = 0; i < buffers.length; i++) {
    bytes += buffers[i].byteLength;
  }
  return bytes;
}

function expectNotAliasingPool(buf: Uint8Array, demuxer: any, what: string) {
  expect(
    poolArrayBuffers(demuxer).includes(buf.buffer),
    `${what} aliases a pooled PES buffer`,
  ).to.be.false;
}
describe('TSDemuxer PES scratch pool', function () {
  describe('differential: pooled vs allocate-always baseline', function () {
    const scenarios = fixtureScenarios();
    for (let i = 0; i < scenarios.length; i++) {
      const scenario = scenarios[i];
      it(`matches baseline output for ${scenario.name}`, function () {
        const pooled = runScenario(makeDemuxer(true, {}, true), scenario);
        const baseline = runScenario(makeDemuxer(false), scenario);
        // Guard against both sides degenerating to empty output.
        expect(pooled.videoTrack.samples.length).to.equal(
          scenario.videoSamples,
        );
        expect(pooled.audioTrack.samples.length).to.equal(
          scenario.audioSamples,
        );
        expect(snapshot(pooled)).to.deep.equal(snapshot(baseline));
      });
    }

    it('matches baseline output on mutated inputs', function () {
      const bases: Uint8Array[] = [
        scenarioSingle(),
        scenarioMulti(),
        ...scenarioParts(),
        ...scenarioOverflow(),
        ...scenarioSplitNal(),
      ];
      for (let seed = 1; seed <= 60; seed++) {
        const base = bases[seed % bases.length];
        const mutated = mutate(base, seed);
        const pooled = demuxAndFlush(makeDemuxer(true, {}, true), [mutated]);
        const baseline = demuxAndFlush(makeDemuxer(false), [mutated]);
        expect(
          snapshot(pooled),
          `mismatch on mutated input, seed=${seed}`,
        ).to.deep.equal(snapshot(baseline));
      }
    });

    it('matches baseline output when demux is called with flush=true', function () {
      // VOD path: a single demux(flush=true) call. The pending sample must
      // survive the recycle at the top of extractRemainingSamples, which
      // parses the trailing PES into a recycled buffer before the pass end.
      const chunk1 = scenarioSplitNal()[0];
      const pooled = demuxDirect(makeDemuxer(true, {}, true), chunk1);
      const baseline = demuxDirect(makeDemuxer(false), chunk1);
      expect(pooled.videoTrack.samples.length).to.equal(1);
      expect(snapshot(pooled)).to.deep.equal(snapshot(baseline));
    });
  });

  describe('golden fixtures from the unpatched base demuxer', function () {
    it('matches the merge-base demuxer output', function () {
      const actual = runFixtureScenarios((usePool) =>
        makeDemuxer(usePool, {}, usePool),
      );
      const names = Object.keys(baseFixtures);
      for (let i = 0; i < names.length; i++) {
        const name = names[i];
        expect(actual[name], `fixture ${name}`).to.deep.equal(
          baseFixtures[name],
        );
      }
    });
  });

  describe('retained-view sites', function () {
    it('detaches the pending video sample between parts', function () {
      const demuxer = makeDemuxer(true, {}, true);
      // Two complete video PES packets in one part: the second one's PUSI
      // triggers the inline parse of the first, which stays pending because
      // the demux loop parses with endOfSegment=false.
      const chunk1 = concat(
        pat(0),
        pmt(0),
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS,
          avcAU(new Uint8Array(SPS), new Uint8Array(PPS), new Uint8Array(IDR)),
          0,
        ),
        // Deliberately smaller than the first PES payload so best-fit hands
        // the same pooled buffer to this one on flush, forcing the reuse
        // hazard the detach protects against.
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS + 90000,
          avcAU(fakeSlice(0x41, 64)),
          1,
        ),
      );
      demuxer.demux(
        chunk1,
        0,
        new ChunkMetadata(0, 0, 0, chunk1.length, -1, false),
        false,
        false,
      );
      const pending = (demuxer as any).videoParser.VideoSample;
      expect(pending, 'pending sample').to.exist;
      expect(videoTrack(demuxer).samples.length).to.equal(0);
      for (let i = 0; i < pending.units.length; i++) {
        expectNotAliasingPool(
          pending.units[i].data,
          demuxer,
          'pending video unit',
        );
      }
      expectNotAliasingPool(videoTrack(demuxer).sps[0], demuxer, 'track.sps');

      // The flush recycles the buffer that backed the first PES and parses
      // the second PES into it; the detached pending sample must survive
      // byte-for-byte.
      const flushed = demuxer.flush(
        20,
        new ChunkMetadata(0, 1, 1, 0, -1, false),
      ) as DemuxerResult;
      expect(flushed.videoTrack.samples.length).to.equal(2);
      const [keySample, sliceSample] = flushed.videoTrack.samples as any[];
      expect(keySample.key).to.equal(true);
      expect(sliceSample.key).to.equal(false);
      expect(Array.from(keySample.units[0].data)).to.deep.equal(
        Array.from(IDR),
      );
      expect(Array.from(sliceSample.units[0].data)).to.deep.equal(
        Array.from(new Uint8Array(64).fill(0x41)),
      );
    });

    it('detaches the overflowing AAC frame', function () {
      const demuxer = makeDemuxer(true, {}, true);
      const split = 100;
      // The second PES triggers the inline parse of the first; the split
      // frame opens the overflow, which the detach copies at pass end.
      const chunk1 = concat(
        pat(0),
        pmt(0),
        ...pesPackets(
          257,
          PES_AUDIO_SID,
          SAMPLE_PTS,
          new Uint8Array(ADTS_FRAME.slice(0, split)),
          0,
        ),
        ...pesPackets(
          257,
          PES_AUDIO_SID,
          SAMPLE_PTS,
          new Uint8Array(ADTS_FRAME.slice(split)),
          1,
        ),
      );
      demuxer.demux(
        chunk1,
        0,
        new ChunkMetadata(0, 0, 0, chunk1.length, -1, false),
        false,
        false,
      );
      const overflow = (demuxer as any).aacOverFlow;
      expect(overflow, 'aacOverFlow').to.exist;
      expect(overflow.missing).to.equal(ADTS_FRAME.length - split);
      expectNotAliasingPool(overflow.sample.unit, demuxer, 'aacOverFlow unit');

      // The next part completes the frame into the detached copy, then a
      // following full frame must parse intact.
      const chunk2 = concat(
        ...pesPackets(
          257,
          PES_AUDIO_SID,
          SAMPLE_PTS + 90000,
          new Uint8Array(ADTS_FRAME),
          0,
        ),
      );
      const result = demuxer.demux(
        chunk2,
        10,
        new ChunkMetadata(0, 1, 1, chunk2.length, -1, false),
        false,
        false,
      );
      // The second part's demux already completed the split frame; the flush
      // parses the trailing full frame.
      expect(result.audioTrack.samples.length).to.equal(1);
      // ADTS samples carry the payload without the 7-byte frame header;
      // the remuxer adds it back when muxing.
      expect(Array.from(result.audioTrack.samples[0].unit)).to.deep.equal(
        Array.from(ADTS_FRAME.slice(7)),
      );
      const flushed = demuxer.flush(
        20,
        new ChunkMetadata(0, 2, 2, 0, -1, false),
      ) as DemuxerResult;
      expect(flushed.audioTrack.samples.length).to.equal(2);
      expect(Array.from(flushed.audioTrack.samples[1].unit)).to.deep.equal(
        Array.from(ADTS_FRAME.slice(7)),
      );
    });

    it('keeps avc sps/pps stable across buffer recycling', function () {
      const demuxer = makeDemuxer(true, {}, true);
      const chunk1 = concat(
        pat(0),
        pmt(0),
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS,
          avcAU(new Uint8Array(SPS), new Uint8Array(PPS), new Uint8Array(IDR)),
          0,
        ),
      );
      demuxAndFlush(demuxer, [chunk1]);
      const sps = Array.from(videoTrack(demuxer).sps![0]);
      const pps = Array.from(videoTrack(demuxer).pps![0]);
      expect(sps).to.deep.equal(SPS);
      expect(pps).to.deep.equal(PPS);
      expectNotAliasingPool(videoTrack(demuxer).sps![0], demuxer, 'track.sps');
      expectNotAliasingPool(videoTrack(demuxer).pps![0], demuxer, 'track.pps');

      // Second pass with different bytes recycles the buffers (remuxers
      // clear samples after consuming them); parameter sets must survive.
      videoTrack(demuxer).samples = [];
      const chunk2 = concat(
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS + 90000,
          avcAU(fakeSlice(0x41, 300)),
          0,
        ),
      );
      demuxAndFlush(demuxer, [chunk2]);
      expect(Array.from(videoTrack(demuxer).sps![0])).to.deep.equal(sps);
      expect(Array.from(videoTrack(demuxer).pps![0])).to.deep.equal(pps);
      expectNotAliasingPool(videoTrack(demuxer).sps![0], demuxer, 'track.sps');
    });

    it('keeps hevc vps stable and preserves initVPS identity', function () {
      const demuxer = makeDemuxer(true, {}, true);
      // Two PES packets: the second triggers the inline parse of the first,
      // which stays pending (endOfSegment=false), so the initVPS identity
      // that SPS change-detection relies on is live after the demux call.
      const chunk1 = concat(
        pat(0),
        pmt(0, 0x24),
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS,
          avcAU(
            new Uint8Array(HEVC_VPS),
            new Uint8Array(HEVC_SPS),
            new Uint8Array(HEVC_PPS),
            new Uint8Array(HEVC_IDR),
          ),
          0,
        ),
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS + 90000,
          avcAU(fakeSlice(0x26, 40)),
          1,
        ),
      );
      demuxer.demux(
        chunk1,
        0,
        new ChunkMetadata(0, 0, 0, chunk1.length, -1, false),
        false,
        false,
      );
      const parser = (demuxer as any).videoParser;
      const vps = videoTrack(demuxer).vps[0];
      expect(vps).to.exist;
      expect(Array.from(vps)).to.deep.equal(HEVC_VPS);
      expect(parser.initVPS, 'vps[0] === initVPS identity').to.equal(vps);
      expectNotAliasingPool(vps, demuxer, 'track.vps[0]');
      expectNotAliasingPool(videoTrack(demuxer).sps[0], demuxer, 'track.sps');

      // The flush recycles the first PES buffer and parses the second PES
      // into it; the detached pending access unit must survive intact.
      const flushed = demuxer.flush(
        20,
        new ChunkMetadata(0, 1, 1, 0, -1, false),
      ) as DemuxerResult;
      expect(flushed.videoTrack.samples.length).to.equal(2);
      const keySample = flushed.videoTrack.samples[0] as any;
      expect(keySample.key).to.equal(true);
      expect(Array.from(keySample.units[0].data)).to.deep.equal(
        Array.from(HEVC_SPS),
      );

      // A later pass without parameter sets recycles buffers again; the vps
      // copy on the track must survive unchanged.
      videoTrack(demuxer).samples = [];
      const chunk2 = concat(
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS + 180000,
          avcAU(fakeSlice(0x26, 200)),
          0,
        ),
      );
      demuxAndFlush(demuxer, [chunk2]);
      expect(Array.from(videoTrack(demuxer).vps[0])).to.deep.equal(HEVC_VPS);
    });

    it('copies SEI payloads into samples', function () {
      const demuxer = makeDemuxer(true, {}, true);
      const chunk1 = concat(
        pat(0),
        pmt(0),
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS,
          avcAU(
            new Uint8Array(SPS),
            new Uint8Array(PPS),
            new Uint8Array(SEI_NAL),
            new Uint8Array(IDR),
          ),
          0,
        ),
      );
      const result = demuxAndFlush(demuxer, [chunk1]);
      const samples = result.textTrack.samples as any[];
      expect(samples.length).to.be.greaterThan(0);
      let checked = 0;
      const fields = ['bytes', 'userDataBytes'];
      for (let i = 0; i < samples.length; i++) {
        const sample = samples[i];
        for (let f = 0; f < fields.length; f++) {
          const field = fields[f];
          const data = sample[field] as Uint8Array | undefined;
          if (data) {
            checked++;
            expectNotAliasingPool(data, demuxer, `SEI ${field}`);
          }
        }
      }
      expect(checked).to.be.greaterThan(0);
    });

    it('detaches id3 metadata samples from the pooled buffers', function () {
      const demuxer = makeDemuxer(true, {}, true);
      const chunk = (cc: number, fill: number) =>
        concat(
          pat(cc),
          pmtWithId3(cc + 1),
          ...pesPackets(
            ID3_PID,
            PES_ID3_SID,
            SAMPLE_PTS,
            new Uint8Array(60).fill(fill),
            cc + 2,
          ),
        );
      demuxAndFlush(demuxer, [chunk(0, 0x42)]);
      const id3Track = (demuxer as any)._id3Track;
      expect(id3Track.samples.length).to.equal(1);
      // What an application listener may keep from FRAG_PARSING_METADATA.
      const retained = id3Track.samples[0].data.slice();
      expect(retained).to.deep.equal(new Uint8Array(60).fill(0x42));
      // The remuxer clears id3Track.samples and hands these sample objects
      // out; the next pass reopens the id3 pool and reuses the buffer.
      id3Track.samples = [];
      demuxAndFlush(demuxer, [chunk(1, 0x43)]);
      expect(retained).to.deep.equal(
        new Uint8Array(60).fill(0x42),
        'sample data must not be rewritten by pool reuse',
      );
    });

    it('detaches klv metadata samples from the pooled buffers', function () {
      const demuxer = makeDemuxer(true, { enableEmsgKLVMetadata: true }, true);
      // Two KLV PES per chunk: the first parses at the second's PUSI. The
      // trailing PES is dropped by the demuxer (upstream #8038 — trailing
      // KLV is never parsed at flush), so only one sample lands per pass.
      const chunk = (cc: number, fillA: number, fillB: number) =>
        concat(
          pat(cc),
          pmtWithKlv(cc + 1),
          ...pesPackets(
            KLV_PID,
            PES_ID3_SID,
            SAMPLE_PTS,
            klvPayload(fillA),
            cc + 2,
          ),
          ...pesPackets(
            KLV_PID,
            PES_ID3_SID,
            SAMPLE_PTS + 90000,
            klvPayload(fillB),
            cc + 3,
          ),
        );
      demuxAndFlush(demuxer, [chunk(0, 0x55, 0x66)]);
      const id3Track = (demuxer as any)._id3Track;
      expect(id3Track.samples.length).to.equal(1);
      const retained = id3Track.samples[0].data.slice();
      expect(retained).to.deep.equal(klvPayload(0x55));
      id3Track.samples = [];
      demuxAndFlush(demuxer, [chunk(1, 0x77, 0x88)]);
      expect(retained).to.deep.equal(
        klvPayload(0x55),
        'sample data must not be rewritten by pool reuse',
      );
    });
  });

  describe('pool bounds and recycle gate', function () {
    it('caps the pool at the buffer count limit', function () {
      const demuxer = makeDemuxer(true);
      // 140 audio PES packets: 139 parsed inline, 1 at flush. The count cap
      // (128) must trim the pool while all frames still parse.
      const pesList: Uint8Array[] = [];
      for (let i = 0; i < 140; i++) {
        pesList.push(
          ...pesPackets(
            257,
            PES_AUDIO_SID,
            SAMPLE_PTS + i * 90000,
            new Uint8Array(ADTS_FRAME),
            i & 0x0f,
          ),
        );
      }
      const chunk = concat(pat(0), pmt(0), ...pesList);
      const result = demuxer.demux(
        chunk,
        0,
        new ChunkMetadata(0, 0, 0, chunk.length, -1, false),
        false,
        false,
      );
      expect(result.audioTrack.samples.length).to.equal(139);
      // The remuxer consumes the samples; the flush then parses the trailing
      // PES — the gate opens and the count cap trims the recycled buffers.
      result.audioTrack.samples = [];
      const flushed = demuxer.flush(
        0,
        new ChunkMetadata(0, 1, 1, 0, -1, false),
      ) as DemuxerResult;
      expect(flushed.audioTrack.samples.length).to.equal(1);
      expect(poolArrayBuffers(demuxer).length).to.be.at.most(128);
    });

    it('never holds more than the byte budget, even mid-pass', function () {
      const demuxer = makeDemuxer(true);
      // 40 video PES packets of ~150 KB would total ~5.8 MB; the pool must
      // never track more than 4 MB (free plus busy), so the overflow PES
      // buffers become plain untracked allocations while all frames parse.
      const pesList: Uint8Array[] = [];
      for (let i = 0; i < 40; i++) {
        pesList.push(
          ...pesPackets(
            256,
            PES_VIDEO_SID,
            SAMPLE_PTS + i * 90000,
            avcAU(fakeSlice(0x41, 150000)),
            i & 0x0f,
          ),
        );
      }
      const chunk = concat(pat(0), pmt(0), ...pesList);
      const result = demuxer.demux(
        chunk,
        0,
        new ChunkMetadata(0, 0, 0, chunk.length, -1, false),
        false,
        false,
      );
      // 38 pushed inline; the 39th stays pending and the flush pushes it
      // together with the trailing PES.
      expect(result.videoTrack.samples.length).to.equal(38);
      const midPassBytes = sumPoolBytes(demuxer);
      expect(midPassBytes).to.be.at.most(4 * 1024 * 1024);
      expect(midPassBytes).to.be.greaterThan(0);
      // The remuxer consumes the samples; the flush recycles the tracked
      // buffers and the bound must keep holding on the free list too.
      result.videoTrack.samples = [];
      const flushed = demuxer.flush(
        0,
        new ChunkMetadata(0, 1, 1, 0, -1, false),
      ) as DemuxerResult;
      expect(flushed.videoTrack.samples.length).to.equal(2);
      expect(sumPoolBytes(demuxer)).to.be.at.most(4 * 1024 * 1024);
    });

    it('does not recycle buffers while samples still reference them', function () {
      const demuxer = makeDemuxer(true);
      const chunk1 = concat(
        pat(0),
        pmt(0),
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS,
          avcAU(new Uint8Array(SPS), new Uint8Array(PPS), new Uint8Array(IDR)),
          0,
        ),
      );
      demuxAndFlush(demuxer, [chunk1]);
      expect(videoTrack(demuxer).samples.length).to.equal(1);
      const before = Array.from(videoTrack(demuxer).samples[0].units[0].data);
      const pooledBuffers = poolArrayBuffers(demuxer).length;
      expect(pooledBuffers).to.equal(1);

      // A second pass with the previous samples still live (the remuxer has
      // not cleared them) must not recycle the buffers backing them, and the
      // pool must stay untouched: with the gate closed, parsing degrades to
      // allocate-always.
      const chunk2 = concat(
        ...pesPackets(
          256,
          PES_VIDEO_SID,
          SAMPLE_PTS + 90000,
          avcAU(fakeSlice(0x41, 200)),
          0,
        ),
      );
      demuxAndFlush(demuxer, [chunk2]);
      expect(
        Array.from(videoTrack(demuxer).samples[0].units[0].data),
      ).to.deep.equal(before);
      expect(poolArrayBuffers(demuxer).length).to.equal(pooledBuffers);
    });

    it('clears the pools on resetInitSegment, resetContiguity, and destroy', function () {
      // Simulates the remuxer consuming samples: only then does the recycle
      // gate open for the next pass.
      const clearSamples = () => {
        videoTrack(demuxer).samples = [];
        (demuxer as any)._audioTrack.samples = [];
      };
      const demuxer = makeDemuxer(true);
      demuxAndFlush(demuxer, [scenarioSingle()]);
      expect(poolArrayBuffers(demuxer).length).to.be.greaterThan(0);
      clearSamples();

      demuxer.resetInitSegment(
        undefined,
        'mp4a.40.2',
        'avc1.42c01f',
        0,
        null,
        new ChunkMetadata(0, 0, 0, 0, -1, false),
      );
      expect(poolArrayBuffers(demuxer).length).to.equal(0);

      demuxAndFlush(demuxer, [scenarioSingle()]);
      expect(poolArrayBuffers(demuxer).length).to.be.greaterThan(0);
      clearSamples();
      demuxer.resetContiguity();
      expect(poolArrayBuffers(demuxer).length).to.equal(0);

      demuxAndFlush(demuxer, [scenarioSingle()]);
      expect(poolArrayBuffers(demuxer).length).to.be.greaterThan(0);
      demuxer.destroy();
      expect(poolArrayBuffers(demuxer).length).to.equal(0);
    });
  });
});
