// Entry for scripts/generate-pes-pool-fixtures.js: bundled together with the
// demuxer sources of a target checkout (see the script) and run under Node to
// emit golden fixtures for tests/unit/demuxer/pes-pool-fixtures.ts.
import {
  makeDemuxer,
  runFixtureScenarios,
} from '../tests/unit/demuxer/tsdemuxer-scenarios';

export function generateFixtures() {
  // The target checkout's demuxer is unpatched; passing usePool through keeps
  // makeDemuxer's stubbing harmless either way.
  return runFixtureScenarios((usePool) => makeDemuxer(usePool));
}
