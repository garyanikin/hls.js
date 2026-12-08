/* eslint-env node */
/**
 * Builds a UMD bundle for Node from a TS entry plus the repo's source, with
 * the full-build feature constants (same as the unit tests). Shared by the
 * PES pool fixture generator and benchmark.
 */
'use strict';

const path = require('path');
const rollup = require('rollup');
const alias = require('@rollup/plugin-alias');
const { buildRollupConfig, BUILD_TYPE, FORMAT } = require('../build-config');

async function buildNodeBundle({ entryFile, outputFile, demuxSrcDir }) {
  const config = buildRollupConfig({
    type: BUILD_TYPE.full,
    format: FORMAT.umd,
    minified: false,
    sourcemap: false,
    input: entryFile,
    outputFile,
  });
  if (demuxSrcDir) {
    // Redirect the demuxer sources the PR touches (tsdemuxer plus the audio
    // and video parsers) to another checkout, e.g. the merge base with
    // master when generating golden fixtures.
    config.plugins.unshift(
      alias({
        entries: [
          {
            find: /^.*\/src\/demux\/tsdemuxer$/,
            replacement: path.join(demuxSrcDir, 'tsdemuxer.ts'),
          },
          {
            find: /^.*\/src\/demux\/audio\//,
            replacement: `${path.join(demuxSrcDir, 'audio')}/`,
          },
          {
            find: /^.*\/src\/demux\/video\//,
            replacement: `${path.join(demuxSrcDir, 'video')}/`,
          },
        ],
      }),
    );
  }
  const bundle = await rollup.rollup(config);
  await bundle.write(config.output);
}

module.exports = { buildNodeBundle };
