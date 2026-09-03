import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspectRender } from "@/studio/render";

// This suite unit-tests `inspectRender` directly (never through
// `renderDailyVideo`/Remotion). It intercepts the real ffprobe/ffmpeg calls
// by pointing FFPROBE_PATH/FFMPEG_PATH (read by studio/config.ts) at tiny
// stub executables that read a per-test control file and print back
// caller-controlled ffprobe JSON / ebur128 loudness text. This keeps the
// real comparison logic in studio/render.ts under test — only the external
// binaries are faked, per AUDIT-panshi-2026-07-17.md 工作包 E spec item 2.

const stubRoot = mkdtempSync(join(tmpdir(), "panshi-render-qc-stubs-"));

const ffprobeStubPath = join(stubRoot, "fake-ffprobe.mjs");
writeFileSync(
  ffprobeStubPath,
  [
    "#!/usr/bin/env node",
    "import { readFileSync } from \"node:fs\";",
    "const args = process.argv.slice(2);",
    "const path = args[args.length - 1];",
    "const control = JSON.parse(readFileSync(process.env.STUDIO_TEST_CONTROL_FILE, \"utf8\"));",
    "const probe = control.probes[path];",
    "if (!probe) {",
    "  process.stderr.write(`no stub ffprobe JSON registered for ${path}\\n`);",
    "  process.exit(1);",
    "}",
    "process.stdout.write(JSON.stringify(probe));",
    "",
  ].join("\n"),
);
chmodSync(ffprobeStubPath, 0o755);

const ffmpegStubPath = join(stubRoot, "fake-ffmpeg.mjs");
writeFileSync(
  ffmpegStubPath,
  [
    "#!/usr/bin/env node",
    "import { readFileSync } from \"node:fs\";",
    "const args = process.argv.slice(2);",
    "const control = JSON.parse(readFileSync(process.env.STUDIO_TEST_CONTROL_FILE, \"utf8\"));",
    "const isLoudnessPass = args.includes(\"ebur128=peak=true\");",
    "if (isLoudnessPass) {",
    "  const { integratedLoudnessLufs, truePeakDbfs } = control.loudness;",
    "  process.stderr.write(",
    "    `[Parsed_ebur128_0 @ 0x0] Summary:\\n\\n  Integrated loudness:\\n    I:         ${integratedLoudnessLufs} LUFS\\n    Threshold:  -30.0 LUFS\\n\\n  True peak:\\n    Peak:        ${truePeakDbfs} dBFS\\n`,",
    "  );",
    "  process.exit(0);",
    "} else {",
    "  process.exit(control.decodeExit ?? 0);",
    "}",
    "",
  ].join("\n"),
);
chmodSync(ffmpegStubPath, 0o755);

type VideoProbeOverrides = {
  width?: number;
  height?: number;
  frameRate?: string;
  pixFmt?: string;
  codecName?: string;
  formatName?: string;
  duration?: string;
  includeAudio?: boolean;
  audioCodecName?: string;
  audioSampleRate?: string;
};

function videoProbe(overrides: VideoProbeOverrides = {}) {
  const streams: Record<string, unknown>[] = [
    {
      codec_type: "video",
      codec_name: overrides.codecName ?? "h264",
      width: overrides.width ?? 1080,
      height: overrides.height ?? 1920,
      r_frame_rate: overrides.frameRate ?? "30/1",
      pix_fmt: overrides.pixFmt ?? "yuv420p",
    },
  ];
  if (overrides.includeAudio ?? true) {
    streams.push({
      codec_type: "audio",
      codec_name: overrides.audioCodecName ?? "aac",
      sample_rate: overrides.audioSampleRate ?? "48000",
    });
  }
  return {
    streams,
    format: {
      duration: overrides.duration ?? "89.00",
      format_name: overrides.formatName ?? "mov,mp4,m4a,3gp,3g2,mj2",
    },
  };
}

type ThumbnailProbeOverrides = { width?: number; height?: number; codecName?: string };

function thumbnailProbe(overrides: ThumbnailProbeOverrides = {}) {
  return {
    streams: [
      {
        codec_type: "video",
        codec_name: overrides.codecName ?? "png",
        width: overrides.width ?? 1080,
        height: overrides.height ?? 1920,
      },
    ],
    format: { format_name: "png_pipe" },
  };
}

type Loudness = { integratedLoudnessLufs: number; truePeakDbfs: number };

type FixtureOptions = {
  video?: ReturnType<typeof videoProbe>;
  thumbnail?: ReturnType<typeof thumbnailProbe>;
  loudness?: Loudness;
  decodeExit?: number;
  sceneCount?: number;
  speechRate?: number;
  expectedDurationSeconds?: number;
  videoBytes?: number;
  thumbnailBytes?: number;
};

async function runInspect(options: FixtureOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "panshi-render-qc-case-"));
  const videoPath = join(dir, "video.mp4");
  const thumbnailPath = join(dir, "thumbnail.png");
  writeFileSync(videoPath, Buffer.alloc(options.videoBytes ?? 200_000));
  writeFileSync(thumbnailPath, Buffer.alloc(options.thumbnailBytes ?? 50_000));

  const control = {
    probes: {
      [videoPath]: options.video ?? videoProbe(),
      [thumbnailPath]: options.thumbnail ?? thumbnailProbe(),
    },
    loudness: options.loudness ?? { integratedLoudnessLufs: -16, truePeakDbfs: -3 },
    decodeExit: options.decodeExit ?? 0,
  };
  writeFileSync(join(dir, "control.json"), JSON.stringify(control));

  process.env.STUDIO_TEST_CONTROL_FILE = join(dir, "control.json");
  process.env.FFPROBE_PATH = ffprobeStubPath;
  process.env.FFMPEG_PATH = ffmpegStubPath;

  return inspectRender(
    videoPath,
    thumbnailPath,
    options.sceneCount ?? 7,
    options.speechRate ?? 1,
    options.expectedDurationSeconds ?? 89,
  );
}

test("happy path: every gate passing yields qc.passed === true with no issues", async () => {
  const qc = await runInspect();
  assert.equal(qc.passed, true);
  assert.deepEqual(qc.issues, []);
  assert.equal(qc.width, 1080);
  assert.equal(qc.height, 1920);
  assert.equal(qc.videoCodec, "h264");
  assert.equal(qc.audioCodec, "aac");
  assert.equal(qc.hasAudio, true);
  assert.equal(qc.fps, 30);
  assert.equal(qc.pixelFormat, "yuv420p");
  assert.equal(qc.audioSampleRate, 48_000);
  assert.equal(qc.integratedLoudnessLufs, -16);
  assert.equal(qc.truePeakDbfs, -3);
  assert.equal(qc.thumbnailWidth, 1080);
  assert.equal(qc.thumbnailHeight, 1920);
  assert.equal(qc.decoded, true);
  assert.equal(qc.sceneCount, 7);
  assert.equal(qc.speechRate, 1);
});

test("render.ts:288 — video width/height mismatch fails with only the size issue", async () => {
  const qc = await runInspect({ video: videoProbe({ width: 1079 }) });
  assert.equal(qc.passed, false);
  assert.deepEqual(qc.issues, ["影片尺寸不是 1080 × 1920。"]);
});

test("render.ts:294 — fps deviating beyond 30±0.01 fails with only the fps issue", async () => {
  // 2997/100 = 29.97fps, |29.97 - 30| = 0.03 > 0.01.
  const qc = await runInspect({ video: videoProbe({ frameRate: "2997/100" }) });
  assert.equal(qc.passed, false);
  assert.deepEqual(qc.issues, ["影片影格率不是 30fps。"]);
});

test("render.ts:294 — fps just inside the 0.01 tolerance still passes", async () => {
  // 6001/200 = 30.005fps, |30.005 - 30| = 0.005, comfortably under the 0.01
  // tolerance without landing on a boundary value that floating-point
  // arithmetic can push to either side.
  const qc = await runInspect({ video: videoProbe({ frameRate: "6001/200" }) });
  assert.equal(qc.passed, true);
  assert.deepEqual(qc.issues, []);
});

test("render.ts:295 — pix_fmt other than yuv420p fails with only the pixel-format issue", async () => {
  const qc = await runInspect({ video: videoProbe({ pixFmt: "yuv444p" }) });
  assert.equal(qc.passed, false);
  assert.deepEqual(qc.issues, ["影片像素格式不是 yuv420p。"]);
});

test("render.ts:297-299 — LUFS exactly at the -20 floor still passes (inclusive boundary)", async () => {
  const qc = await runInspect({ loudness: { integratedLoudnessLufs: -20, truePeakDbfs: -3 } });
  assert.equal(qc.passed, true);
  assert.deepEqual(qc.issues, []);
});

test("render.ts:297-299 — LUFS exactly at the -12 ceiling still passes (inclusive boundary)", async () => {
  const qc = await runInspect({ loudness: { integratedLoudnessLufs: -12, truePeakDbfs: -3 } });
  assert.equal(qc.passed, true);
  assert.deepEqual(qc.issues, []);
});

test("render.ts:297-299 — LUFS below -20 (too quiet) fails with only the loudness issue", async () => {
  const qc = await runInspect({ loudness: { integratedLoudnessLufs: -20.5, truePeakDbfs: -3 } });
  assert.equal(qc.passed, false);
  assert.deepEqual(qc.issues, ["整體口播響度不在 -20 至 -12 LUFS 的可用範圍。"]);
});

test("render.ts:297-299 — LUFS above -12 (too loud) fails with only the loudness issue", async () => {
  const qc = await runInspect({ loudness: { integratedLoudnessLufs: -11.5, truePeakDbfs: -3 } });
  assert.equal(qc.passed, false);
  assert.deepEqual(qc.issues, ["整體口播響度不在 -20 至 -12 LUFS 的可用範圍。"]);
});

test("render.ts:300 — true peak exactly at -1 dBFS still passes (inclusive boundary)", async () => {
  const qc = await runInspect({ loudness: { integratedLoudnessLufs: -16, truePeakDbfs: -1 } });
  assert.equal(qc.passed, true);
  assert.deepEqual(qc.issues, []);
});

test("render.ts:300 — true peak above -1 dBFS fails with only the true-peak issue", async () => {
  const qc = await runInspect({ loudness: { integratedLoudnessLufs: -16, truePeakDbfs: -0.5 } });
  assert.equal(qc.passed, false);
  assert.deepEqual(qc.issues, ["音軌 true peak 高於 -1 dBFS。"]);
});

test("render.ts:301-303 — thumbnail size mismatch fails with only the thumbnail-size issue", async () => {
  const qc = await runInspect({ thumbnail: thumbnailProbe({ width: 1079 }) });
  assert.equal(qc.passed, false);
  assert.deepEqual(qc.issues, ["縮圖尺寸不是 1080 × 1920。"]);
});

test(
  "sceneCount !== 7 passes through untouched: inspectRender itself never gates on scene count " +
    "(render.ts:244 toMediaBundle is the actual seven-scene invariant guard, enforced earlier in " +
    "renderDailyVideo before inspectRender ever runs; toMediaBundle is unexported and render.ts is " +
    "read-only for this work package, so it is documented here rather than invoked directly)",
  async () => {
    const qc = await runInspect({ sceneCount: 5 });
    assert.equal(qc.sceneCount, 5);
    assert.equal(qc.passed, true);
    assert.deepEqual(qc.issues, []);
  },
);
