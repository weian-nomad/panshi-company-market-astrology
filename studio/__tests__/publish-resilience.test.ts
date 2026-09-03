import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  calculateRenderContentHash,
  verifyEditionArtifacts,
} from "@/studio/artifact-integrity";
import {
  appendAudit,
  claimNextPublishableEdition,
  deleteYouTubeAuthorizedData,
  getEdition,
  getStudioDb,
  listAudit,
  quarantineEdition,
  saveEdition,
  setEditionFailed,
  setEditionPublishRetry,
  setEditionUploadCompletion,
  setEditionUploaded,
  setEditionUploadSession,
  updateEditionPublishingControls,
  type StoredEdition,
} from "@/studio/store";
import {
  assertEditionChannel,
  metadataForEdition,
  parseResumableRange,
  parseYouTubeVisibility,
  probeResumableUploadSession,
} from "@/studio/youtube";

const root = mkdtempSync(join(tmpdir(), "panshi-publish-resilience-"));
process.env.YOUTUBE_CHANNEL_ID = "UC-test-channel";
process.env.YOUTUBE_VISIBILITY = "public";

function useDatabase(name: string) {
  process.env.STUDIO_DB_PATH = join(root, `${name}.db`);
}

function editionInput(tradeDate: string) {
  return {
    tradeDate,
    status: "ready" as const,
    title: `${tradeDate}｜今日五盤`,
    description: "test",
    manifest: { schemaVersion: 1 },
    qc: { passed: true },
    contentHash: "a".repeat(64),
    videoPath: "/tmp/video.mp4",
    thumbnailPath: "/tmp/thumbnail.png",
    publishAt: null,
    channelId: "UC-test-channel",
    visibilityOverride: null,
    requestedVisibility: null,
    actualVisibility: null,
    legalReviewId: null,
    approvedAt: null,
    approvedBy: null,
    youtubeVideoId: null,
    youtubeUrl: null,
    error: null,
  };
}

test("claim, stale reclaim, and terminal writes are lease-safe", { concurrency: false }, () => {
  useDatabase("leases");
  const tradeDate = "2026-07-13";
  const base = new Date("2026-07-13T10:00:00.000Z");
  saveEdition(editionInput(tradeDate));

  const first = claimNextPublishableEdition({ now: base, maxAttempts: 5, staleAfterMs: 60_000 });
  assert.equal(first?.status, "uploading");
  assert.equal(first?.publishAttempts, 1);
  assert.equal(first?.requestedVisibility, "public");
  assert.ok(first?.publishClaimToken);
  assert.equal(
    claimNextPublishableEdition({ now: base, maxAttempts: 5, staleAfterMs: 60_000 }),
    null,
  );

  const sessionUrl = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=private-marker";
  const session = setEditionUploadSession(
    tradeDate,
    first!.publishClaimToken!,
    sessionUrl,
    8_388_608,
  );
  assert.equal(session?.uploadSessionUrl, sessionUrl);
  assert.equal(session?.uploadSize, 8_388_608);

  const retry = setEditionPublishRetry(
    tradeDate,
    first!.publishClaimToken!,
    `request failed at ${sessionUrl}`,
    { now: base, maxAttempts: 5, baseDelayMs: 1_000 },
  );
  assert.equal(retry?.status, "publish_retry");
  assert.equal(retry?.publishRetryAt, "2026-07-13T10:00:01.000Z");
  assert.doesNotMatch(retry?.error || "", /private-marker/);
  assert.equal(
    claimNextPublishableEdition({
      now: new Date("2026-07-13T10:00:00.999Z"),
      maxAttempts: 5,
      staleAfterMs: 60_000,
    }),
    null,
  );

  const originalVisibility = process.env.YOUTUBE_VISIBILITY;
  let second: StoredEdition | null = null;
  try {
    process.env.YOUTUBE_VISIBILITY = "private";
    second = claimNextPublishableEdition({
      now: new Date("2026-07-13T10:00:01.000Z"),
      maxAttempts: 5,
      staleAfterMs: 60_000,
    });
  } finally {
    process.env.YOUTUBE_VISIBILITY = originalVisibility;
  }
  assert.equal(second?.publishAttempts, 2);
  assert.equal(second?.requestedVisibility, "public");
  assert.notEqual(second?.publishClaimToken, first?.publishClaimToken);
  assert.equal(second?.uploadSessionUrl, sessionUrl);

  getStudioDb().prepare(
    "UPDATE studio_editions SET updated_at = ? WHERE trade_date = ?",
  ).run("2026-07-13T09:00:00.000Z", tradeDate);
  const reclaimed = claimNextPublishableEdition({
    now: new Date("2026-07-13T10:02:00.000Z"),
    maxAttempts: 5,
    staleAfterMs: 60_000,
  });
  assert.equal(reclaimed?.publishAttempts, 3);
  assert.notEqual(reclaimed?.publishClaimToken, second?.publishClaimToken);
  assert.equal(reclaimed?.uploadSessionUrl, sessionUrl);

  const completed = setEditionUploadCompletion(
    tradeDate,
    reclaimed!.publishClaimToken!,
    "video-current",
  );
  assert.equal(completed?.youtubeVideoId, "video-current");

  assert.equal(
    setEditionUploaded(
      tradeDate,
      second!.publishClaimToken!,
      "video-old",
      "https://www.youtube.com/watch?v=video-old",
      "public",
    ),
    null,
  );
  const uploaded = setEditionUploaded(
    tradeDate,
    reclaimed!.publishClaimToken!,
    "video-current",
    "https://www.youtube.com/watch?v=video-current",
    "public",
  );
  assert.equal(uploaded?.status, "scheduled");
  assert.equal(uploaded?.actualVisibility, "public");
  assert.equal(uploaded?.uploadSessionUrl, null);
  assert.equal(uploaded?.uploadSize, null);
  assert.equal(uploaded?.publishClaimToken, null);

  setEditionFailed(tradeDate, "late worker failure");
  assert.equal(getEdition(tradeDate)?.status, "scheduled");
  assert.equal(
    setEditionPublishRetry(tradeDate, reclaimed!.publishClaimToken!, "late retry"),
    null,
  );

  appendAudit(tradeDate, "redaction_probe", "test", {
    uploadSessionUrl: sessionUrl,
    publishClaimToken: reclaimed!.publishClaimToken,
  });
  const auditJson = listAudit(tradeDate).map((item) => item.details_json).join("\n");
  assert.doesNotMatch(auditJson, /private-marker/);
  assert.doesNotMatch(auditJson, new RegExp(reclaimed!.publishClaimToken!));
});

test("publish errors stop after a finite retry budget", { concurrency: false }, () => {
  useDatabase("retry-budget");
  const tradeDate = "2026-07-14";
  saveEdition(editionInput(tradeDate));
  let now = new Date("2026-07-14T10:00:00.000Z");

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const claim = claimNextPublishableEdition({ now, maxAttempts: 3, staleAfterMs: 60_000 });
    assert.equal(claim?.publishAttempts, attempt);
    const outcome = setEditionPublishRetry(
      tradeDate,
      claim!.publishClaimToken!,
      "temporary failure",
      { now, maxAttempts: 3, baseDelayMs: 1_000 },
    );
    if (attempt < 3) {
      assert.equal(outcome?.status, "publish_retry");
      now = new Date(outcome!.publishRetryAt!);
    } else {
      assert.equal(outcome?.status, "failed");
      assert.equal(outcome?.publishRetryAt, null);
    }
  }

  assert.equal(
    claimNextPublishableEdition({
      now: new Date("2026-07-15T10:00:00.000Z"),
      maxAttempts: 3,
      staleAfterMs: 60_000,
    }),
    null,
  );
  assert.throws(
    () => saveEdition(editionInput(tradeDate)),
    /locked in status failed/,
    "a generator rerun must not erase terminal publication state",
  );
});

test("local generation failures remain repairable before publication", { concurrency: false }, () => {
  useDatabase("generation-repair");
  const tradeDate = "2026-07-15";
  saveEdition(editionInput(tradeDate));
  assert.equal(setEditionFailed(tradeDate, "render failed")?.status, "failed");
  assert.equal(saveEdition(editionInput(tradeDate)).status, "ready");
});

test("operator controls are editable before upload and lock when publishing begins", { concurrency: false }, () => {
  useDatabase("publishing-controls");
  const tradeDate = "2026-07-18";
  saveEdition(editionInput(tradeDate));
  const updated = updateEditionPublishingControls({
    tradeDate,
    title: "調整後標題",
    description: "調整後說明",
    visibility: "unlisted",
    actor: "test-operator",
  });
  assert.equal(updated.title, "調整後標題");
  assert.equal(updated.description, "調整後說明");
  assert.equal(updated.visibilityOverride, "unlisted");
  assert.equal(updated.requestedVisibility, null);
  assert.throws(
    () => saveEdition(editionInput(tradeDate)),
    /locked/,
  );

  const claimed = claimNextPublishableEdition({
    now: new Date("2026-07-18T10:00:00.000Z"),
    maxAttempts: 5,
    staleAfterMs: 60_000,
  });
  assert.equal(claimed?.requestedVisibility, "unlisted");
  assert.throws(
    () => updateEditionPublishingControls({
      tradeDate,
      title: "不能再改",
      description: "已進入上傳",
      visibility: "private",
      actor: "test-operator",
    }),
    /不能再變更/,
  );
});

test("OAuth revocation deletes authorized identifiers and stops queued uploads", { concurrency: false }, () => {
  useDatabase("authorized-data-deletion");
  const tradeDate = "2026-07-19";
  saveEdition(editionInput(tradeDate));
  assert.equal(claimNextPublishableEdition({
    now: new Date("2026-07-19T10:00:00.000Z"),
    maxAttempts: 5,
    staleAfterMs: 60_000,
  })?.requestedVisibility, "public");
  appendAudit(tradeDate, "authorized-data-probe", "test", { youtubeVideoId: "video-id" });
  const deletion = deleteYouTubeAuthorizedData();
  const edition = getEdition(tradeDate);
  assert.equal(deletion.editionsUpdated, 1);
  assert.ok(deletion.auditRowsDeleted >= 1);
  assert.equal(edition?.status, "quarantined");
  assert.equal(edition?.channelId, null);
  assert.equal(edition?.visibilityOverride, null);
  assert.equal(edition?.requestedVisibility, null);
  assert.equal(edition?.actualVisibility, null);
  assert.equal(edition?.youtubeVideoId, null);
  assert.equal(edition?.uploadSessionUrl, null);
  assert.deepEqual(listAudit(tradeDate), []);
});

test("OAuth revocation never rewrites published editions or unrelated audit history", { concurrency: false }, () => {
  useDatabase("authorized-data-deletion-scope");
  const publishedDate = "2026-07-22";
  const pendingDate = "2026-07-23";

  saveEdition(editionInput(publishedDate));
  const publishClaim = claimNextPublishableEdition({
    now: new Date("2026-07-22T10:00:00.000Z"),
    maxAttempts: 5,
    staleAfterMs: 60_000,
  });
  assert.equal(publishClaim?.tradeDate, publishedDate);
  const uploaded = setEditionUploaded(
    publishedDate,
    publishClaim!.publishClaimToken!,
    "video-published",
    "https://www.youtube.com/watch?v=video-published",
    "public",
  );
  assert.equal(uploaded?.status, "scheduled");
  assert.equal(uploaded?.channelRevokedAt, null);

  saveEdition(editionInput(pendingDate));
  const pendingClaim = claimNextPublishableEdition({
    now: new Date("2026-07-23T10:00:00.000Z"),
    maxAttempts: 5,
    staleAfterMs: 60_000,
  });
  assert.equal(pendingClaim?.tradeDate, pendingDate);
  appendAudit(pendingDate, "pending-probe", "test", { note: "queued" });
  const publishedAuditBefore = listAudit(publishedDate);
  assert.ok(publishedAuditBefore.length >= 1);

  const deletion = deleteYouTubeAuthorizedData();
  assert.equal(deletion.editionsUpdated, 1);
  assert.equal(deletion.terminalEditionsMarked, 1);
  assert.ok(deletion.auditRowsDeleted >= 1);

  // A revoked grant must not destroy the trade_date -> video ID mapping of an
  // edition that is already live, nor unlock it for regeneration.
  const published = getEdition(publishedDate);
  assert.equal(published?.status, "scheduled");
  assert.equal(published?.youtubeVideoId, "video-published");
  assert.equal(published?.youtubeUrl, "https://www.youtube.com/watch?v=video-published");
  assert.equal(published?.actualVisibility, "public");
  assert.equal(published?.error, null);
  assert.equal(published?.updatedAt, uploaded?.updatedAt);
  assert.ok(published?.channelRevokedAt);
  assert.throws(
    () => saveEdition(editionInput(publishedDate)),
    /locked in status scheduled/,
  );

  const pending = getEdition(pendingDate);
  assert.equal(pending?.status, "quarantined");
  assert.equal(pending?.youtubeVideoId, null);
  assert.equal(pending?.channelId, null);
  assert.equal(pending?.requestedVisibility, null);

  // Audit history survives for the published trade date and only the isolated
  // trade date loses its rows.
  assert.deepEqual(
    listAudit(publishedDate).map((row) => row.action),
    publishedAuditBefore.map((row) => row.action),
  );
  assert.deepEqual(listAudit(pendingDate), []);

  // Idempotent: a second revocation keeps the first marker and deletes nothing.
  const repeat = deleteYouTubeAuthorizedData();
  assert.equal(repeat.editionsUpdated, 0);
  assert.equal(repeat.terminalEditionsMarked, 0);
  assert.equal(repeat.auditRowsDeleted, 0);
  assert.equal(getEdition(publishedDate)?.channelRevokedAt, published?.channelRevokedAt);
  assert.equal(listAudit(publishedDate).length, publishedAuditBefore.length);
});

test("OAuth revocation strips the revoked channel from editions outside the publish queue", { concurrency: false }, () => {
  useDatabase("authorized-data-deletion-outside-queue");
  const isolatedDate = "2026-07-24";
  const draftingDate = "2026-07-25";

  saveEdition(editionInput(isolatedDate));
  const isolated = quarantineEdition(isolatedDate, "operator isolated this edition", "test-operator");
  assert.equal(isolated.status, "quarantined");
  // Manual isolation deliberately keeps the channel binding, so revocation is
  // the only thing that can take it away.
  assert.equal(isolated.channelId, "UC-test-channel");

  // `drafting` is a generator-side state that never reaches the queue; it must
  // not be able to hold the revoked channel either.
  saveEdition({ ...editionInput(draftingDate), status: "drafting" });
  assert.equal(getEdition(draftingDate)?.channelId, "UC-test-channel");

  const deletion = deleteYouTubeAuthorizedData();

  for (const tradeDate of [isolatedDate, draftingDate]) {
    const row = getEdition(tradeDate);
    assert.equal(row?.channelId, null, `${tradeDate} still names the revoked channel`);
    assert.equal(row?.youtubeVideoId, null, `${tradeDate} still names a video`);
    assert.equal(row?.youtubeUrl, null, `${tradeDate} still names a video URL`);
    assert.equal(row?.visibilityOverride, null);
    assert.equal(row?.requestedVisibility, null);
    assert.equal(row?.actualVisibility, null);
    assert.equal(row?.uploadSessionUrl, null);
    assert.ok(row?.channelRevokedAt, `${tradeDate} lost the record of the revocation`);
  }

  // Cleaning an isolated edition must not re-open it, nor overwrite the reason
  // an operator recorded for isolating it.
  assert.equal(getEdition(isolatedDate)?.status, "quarantined");
  assert.equal(getEdition(isolatedDate)?.error, "operator isolated this edition");
  assert.equal(getEdition(draftingDate)?.status, "drafting");

  // Whole-table invariant, not just the rows this test wrote.
  assert.deepEqual(
    getStudioDb().prepare(
      `SELECT trade_date FROM studio_editions
       WHERE channel_id IS NOT NULL OR youtube_video_id IS NOT NULL
          OR youtube_url IS NOT NULL`,
    ).all(),
    [],
  );

  assert.equal(deletion.editionsUpdated, 0, "neither edition is queued for publication");
  assert.equal(deletion.terminalEditionsMarked, 0, "neither edition references an uploaded video");
  assert.equal(deletion.unpublishedEditionsScrubbed, 2);

  const revokedAtBefore = getEdition(isolatedDate)?.channelRevokedAt;
  const repeat = deleteYouTubeAuthorizedData();
  assert.equal(repeat.unpublishedEditionsScrubbed, 0);
  assert.equal(getEdition(isolatedDate)?.channelRevokedAt, revokedAtBefore);
});

test("OAuth revocation only marks editions that were really bound to the channel", { concurrency: false }, () => {
  useDatabase("authorized-data-deletion-binding");
  const unboundDate = "2026-07-26";
  const boundDate = "2026-07-27";

  // A generation failure never reaches YouTube: generate-daily stores it with a
  // null channel_id.
  saveEdition({
    ...editionInput(unboundDate),
    status: "failed",
    channelId: null,
    error: "render failed",
  });
  // Bound at generation time, but no upload ever completed.
  saveEdition({ ...editionInput(boundDate), status: "failed", error: "render failed" });

  const deletion = deleteYouTubeAuthorizedData();

  const unbound = getEdition(unboundDate);
  assert.equal(unbound?.status, "failed");
  assert.equal(unbound?.error, "render failed");
  assert.equal(
    unbound?.channelRevokedAt,
    null,
    "a local generation failure was never bound to the revoked channel",
  );

  const bound = getEdition(boundDate);
  assert.equal(bound?.status, "failed");
  assert.equal(bound?.channelId, null);
  assert.equal(bound?.error, "render failed");
  assert.ok(bound?.channelRevokedAt);

  assert.equal(deletion.terminalEditionsMarked, 0, "no edition references an uploaded video");
  assert.equal(
    deletion.unpublishedEditionsScrubbed,
    1,
    "only the bound edition had anything to clear",
  );

  // Regeneration is a new, unbound edition: the marker must not survive and
  // misreport the fresh row as revoked.
  const regenerated = saveEdition(editionInput(boundDate));
  assert.equal(regenerated.status, "ready");
  assert.equal(regenerated.channelId, "UC-test-channel");
  assert.equal(regenerated.channelRevokedAt, null);
});

test("OAuth revocation keeps the video reference of an isolated edition that did upload", { concurrency: false }, () => {
  useDatabase("authorized-data-deletion-isolated-upload");
  const tradeDate = "2026-07-28";
  saveEdition(editionInput(tradeDate));
  // Reachable state: the upload worker recorded a video ID, the retry budget ran
  // out (`failed`), then an operator isolated the edition. Written directly
  // because replaying that path costs a full retry cycle and the point here is
  // the revocation behaviour, not how the row got there.
  getStudioDb().prepare(
    `UPDATE studio_editions
     SET status = 'quarantined', youtube_video_id = ?, youtube_url = ?,
         actual_visibility = 'public', publish_attempt_count = 3
     WHERE trade_date = ?`,
  ).run("video-orphan", "https://www.youtube.com/watch?v=video-orphan", tradeDate);

  const deletion = deleteYouTubeAuthorizedData();
  assert.equal(deletion.terminalEditionsMarked, 1);
  assert.equal(deletion.unpublishedEditionsScrubbed, 0);

  // The video exists on the channel. Erasing the mapping would leave nothing
  // pointing at it, so the reference survives with only the marker added.
  const row = getEdition(tradeDate);
  assert.equal(row?.status, "quarantined");
  assert.equal(row?.youtubeVideoId, "video-orphan");
  assert.equal(row?.youtubeUrl, "https://www.youtube.com/watch?v=video-orphan");
  assert.equal(row?.actualVisibility, "public");
  assert.ok(row?.channelRevokedAt);
});

const RESUMABLE_SESSION_URL =
  "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=session-1";

/**
 * Drives the real path publish-ready.ts takes when the upload body succeeds and
 * post-upload verification (visibility/thumbnail re-check) then fails: the video
 * ID is persisted while the row is still `uploading`, and the retry moves it to
 * `publish_retry` with that ID intact.
 */
function uploadThenFailVerification(tradeDate: string, videoId: string, now: Date) {
  saveEdition(editionInput(tradeDate));
  const claim = claimNextPublishableEdition({ now, maxAttempts: 5, staleAfterMs: 60_000 });
  assert.equal(claim?.tradeDate, tradeDate);
  const claimToken = claim!.publishClaimToken!;
  assert.ok(setEditionUploadSession(tradeDate, claimToken, RESUMABLE_SESSION_URL, 4_096));
  const completed = setEditionUploadCompletion(tradeDate, claimToken, videoId);
  assert.equal(completed?.status, "uploading");
  assert.equal(completed?.youtubeVideoId, videoId);
  const retried = setEditionPublishRetry(
    tradeDate,
    claimToken,
    "post-upload visibility check failed",
    { now, maxAttempts: 5, baseDelayMs: 1_000 },
  );
  assert.equal(retried?.status, "publish_retry");
  assert.equal(retried?.youtubeVideoId, videoId, "the retry must keep the uploaded video ID");
  return retried!;
}

test("OAuth revocation keeps the video of a queued edition whose upload already finished", { concurrency: false }, () => {
  useDatabase("authorized-data-deletion-queued-upload");
  const tradeDate = "2026-07-29";
  const videoId = "video-queued";
  uploadThenFailVerification(tradeDate, videoId, new Date("2026-07-29T10:00:00.000Z"));

  const deletion = deleteYouTubeAuthorizedData();
  assert.equal(deletion.editionsUpdated, 1);
  assert.equal(deletion.queuedVideoReferencesKept, 1);
  assert.equal(deletion.queuedEditionsScrubbed, 0);
  assert.equal(deletion.terminalEditionsMarked, 0);
  assert.equal(deletion.unpublishedEditionsScrubbed, 0);

  // The video is live on the channel. Deleting the only trade_date -> video ID
  // mapping would leave it orphaned, so the pointer survives even though the
  // edition is pulled out of the publish queue.
  const row = getEdition(tradeDate);
  assert.equal(row?.youtubeVideoId, videoId);
  assert.equal(row?.youtubeUrl, `https://www.youtube.com/watch?v=${videoId}`);
  assert.equal(row?.status, "quarantined");
  assert.equal(row?.channelId, null);
  assert.equal(row?.visibilityOverride, null);
  assert.equal(row?.requestedVisibility, null);
  assert.equal(row?.actualVisibility, null);
  assert.equal(row?.uploadSessionUrl, null);
  assert.equal(row?.uploadSize, null);
  assert.equal(row?.publishRetryAt, null);
  assert.equal(row?.publishClaimToken, null);
  assert.ok(row?.channelRevokedAt);

  // A second revocation is a no-op: the edition is no longer queued and already
  // carries the marker.
  const repeat = deleteYouTubeAuthorizedData();
  assert.equal(repeat.editionsUpdated, 0);
  assert.equal(repeat.terminalEditionsMarked, 0);
  assert.equal(repeat.unpublishedEditionsScrubbed, 0);
  assert.equal(getEdition(tradeDate)?.youtubeVideoId, videoId);
});

test("OAuth revocation still scrubs queued editions that never uploaded", { concurrency: false }, () => {
  useDatabase("authorized-data-deletion-queued-no-video");
  const claimedDate = "2026-07-30";
  const readyDate = "2026-07-31";

  saveEdition(editionInput(claimedDate));
  const claim = claimNextPublishableEdition({
    now: new Date("2026-07-30T10:00:00.000Z"),
    maxAttempts: 5,
    staleAfterMs: 60_000,
  });
  assert.equal(claim?.tradeDate, claimedDate);
  assert.equal(claim?.youtubeVideoId, null);
  // Never claimed, so it still sits in `ready` with the channel binding.
  saveEdition(editionInput(readyDate));
  appendAudit(readyDate, "queued-probe", "test", { note: "queued" });

  const deletion = deleteYouTubeAuthorizedData();
  assert.equal(deletion.editionsUpdated, 2);
  assert.equal(deletion.queuedEditionsScrubbed, 2, "keeping a video must not loosen this branch");
  assert.equal(deletion.queuedVideoReferencesKept, 0);
  assert.ok(deletion.auditRowsDeleted >= 1);

  for (const tradeDate of [claimedDate, readyDate]) {
    const row = getEdition(tradeDate);
    assert.equal(row?.status, "quarantined", `${tradeDate} stayed in the publish queue`);
    assert.equal(row?.channelId, null, `${tradeDate} still names the revoked channel`);
    assert.equal(row?.youtubeVideoId, null);
    assert.equal(row?.youtubeUrl, null);
    assert.equal(row?.visibilityOverride, null);
    assert.equal(row?.requestedVisibility, null);
    assert.equal(row?.actualVisibility, null);
    assert.equal(row?.uploadSessionUrl, null);
    assert.equal(row?.uploadSize, null);
    assert.equal(row?.publishRetryAt, null);
    assert.equal(row?.publishClaimToken, null);
    assert.ok(row?.channelRevokedAt);
    assert.match(row!.error!, /影片識別資料已刪除/);
    assert.deepEqual(listAudit(tradeDate), []);
  }
});

test("OAuth revocation leaves no reusable channel binding and no lost video pointer", { concurrency: false }, () => {
  useDatabase("authorized-data-deletion-invariants");
  const publishedDate = "2026-08-03";
  const queuedUploadedDate = "2026-08-04";
  const readyDate = "2026-08-05";
  const isolatedDate = "2026-08-06";
  const draftingDate = "2026-08-07";
  const unboundFailedDate = "2026-08-08";

  saveEdition(editionInput(publishedDate));
  const publishClaim = claimNextPublishableEdition({
    now: new Date("2026-08-03T10:00:00.000Z"),
    maxAttempts: 5,
    staleAfterMs: 60_000,
  });
  assert.equal(publishClaim?.tradeDate, publishedDate);
  const published = setEditionUploaded(
    publishedDate,
    publishClaim!.publishClaimToken!,
    "video-published",
    "https://www.youtube.com/watch?v=video-published",
    "public",
  );
  assert.equal(published?.status, "scheduled");

  uploadThenFailVerification(
    queuedUploadedDate,
    "video-retrying",
    new Date("2026-08-04T10:00:00.000Z"),
  );
  saveEdition(editionInput(readyDate));
  saveEdition(editionInput(isolatedDate));
  quarantineEdition(isolatedDate, "operator isolated this edition", "test-operator");
  saveEdition({ ...editionInput(draftingDate), status: "drafting" });
  saveEdition({
    ...editionInput(unboundFailedDate),
    status: "failed",
    channelId: null,
    error: "render failed",
  });

  type InvariantRow = {
    trade_date: string;
    status: string;
    channel_id: string | null;
    youtube_video_id: string | null;
    youtube_url: string | null;
    visibility_override: string | null;
    requested_visibility: string | null;
    actual_visibility: string | null;
    upload_session_url: string | null;
    upload_size: number | null;
    publish_retry_at: string | null;
    publish_claim_token: string | null;
  };
  const readAll = () => getStudioDb().prepare(
    `SELECT trade_date, status, channel_id, youtube_video_id, youtube_url,
            visibility_override, requested_visibility, actual_visibility,
            upload_session_url, upload_size, publish_retry_at, publish_claim_token
     FROM studio_editions ORDER BY trade_date ASC`,
  ).all() as unknown as InvariantRow[];

  const before = readAll();
  const videoPointersBefore = before
    .filter((row) => row.youtube_video_id !== null || row.youtube_url !== null)
    .map((row) => [row.trade_date, row.youtube_video_id, row.youtube_url]);
  assert.deepEqual(videoPointersBefore, [
    [publishedDate, "video-published", "https://www.youtube.com/watch?v=video-published"],
    [queuedUploadedDate, "video-retrying", "https://www.youtube.com/watch?v=video-retrying"],
  ]);

  deleteYouTubeAuthorizedData();
  const after = readAll();
  assert.equal(after.length, before.length);

  // Invariant 1: every video pointer that existed before still exists, unchanged.
  // Nothing on the channel is left orphaned by the revocation.
  assert.deepEqual(
    after
      .filter((row) => row.youtube_video_id !== null || row.youtube_url !== null)
      .map((row) => [row.trade_date, row.youtube_video_id, row.youtube_url]),
    videoPointersBefore,
  );

  // Invariant 2: the retained publication record is the only row still able to
  // name the revoked channel; every other row lost its channel binding.
  assert.deepEqual(
    after.filter((row) => row.channel_id !== null).map((row) => row.trade_date),
    [publishedDate],
    "only the completed publication record may keep the channel it published to",
  );

  // Invariant 3: no row anywhere keeps a reusable transfer credential — not even
  // the retained publication record, which lost them when the upload completed.
  for (const row of after) {
    assert.equal(row.upload_session_url, null, `${row.trade_date} kept a resumable session`);
    assert.equal(row.publish_claim_token, null, `${row.trade_date} kept a publish lease`);
    assert.equal(row.upload_size, null, `${row.trade_date} kept an upload size`);
    assert.equal(row.publish_retry_at, null, `${row.trade_date} kept a retry schedule`);
  }

  // Invariant 4: visibility settings only survive as the recorded outcome of the
  // completed publication.
  for (const row of after) {
    if (row.trade_date === publishedDate) {
      assert.equal(row.status, "scheduled");
      assert.equal(row.actual_visibility, "public");
      continue;
    }
    assert.equal(row.visibility_override, null, `${row.trade_date} kept an override`);
    assert.equal(row.requested_visibility, null, `${row.trade_date} kept a requested visibility`);
    assert.equal(row.actual_visibility, null, `${row.trade_date} kept an actual visibility`);
  }

  // Every queued edition left the queue; nothing outside it was re-opened.
  const statuses = new Map(after.map((row) => [row.trade_date, row.status]));
  assert.equal(statuses.get(queuedUploadedDate), "quarantined");
  assert.equal(statuses.get(readyDate), "quarantined");
  assert.equal(statuses.get(isolatedDate), "quarantined");
  assert.equal(statuses.get(draftingDate), "drafting");
  assert.equal(statuses.get(unboundFailedDate), "failed");
});

test("queue claim searches SQLite directly beyond the newest 30 rows", { concurrency: false }, () => {
  useDatabase("deep-queue");
  const dates = Array.from({ length: 35 }, (_, index) => {
    const date = new Date(Date.UTC(2026, 4, 1 + index));
    return date.toISOString().slice(0, 10);
  });
  for (const date of dates) saveEdition(editionInput(date));
  const claimed = claimNextPublishableEdition({
    now: new Date("2026-07-20T10:00:00.000Z"),
    maxAttempts: 5,
    staleAfterMs: 60_000,
  });
  assert.equal(claimed?.tradeDate, dates[0]);
});

test("legacy SQLite databases migrate without losing queued editions", { concurrency: false }, () => {
  const path = join(root, "legacy.db");
  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE studio_editions (
      trade_date TEXT PRIMARY KEY, status TEXT NOT NULL, title TEXT NOT NULL,
      description TEXT NOT NULL, manifest_json TEXT NOT NULL, qc_json TEXT NOT NULL,
      content_hash TEXT NOT NULL, video_path TEXT, thumbnail_path TEXT, publish_at TEXT,
      channel_id TEXT, legal_review_id TEXT, approved_at TEXT, approved_by TEXT,
      youtube_video_id TEXT, youtube_url TEXT, error TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `);
  legacy.prepare(
    `INSERT INTO studio_editions (
       trade_date, status, title, description, manifest_json, qc_json, content_hash,
       video_path, thumbnail_path, channel_id, created_at, updated_at
     ) VALUES (?, 'ready', 'legacy', 'legacy', '{}', '{"passed":true}', ?, ?, ?, ?, ?, ?)`,
  ).run(
    "2026-07-15",
    "a".repeat(64),
    "/tmp/video.mp4",
    "/tmp/thumbnail.png",
    "UC-test-channel",
    "2026-07-15T00:00:00.000Z",
    "2026-07-15T00:00:00.000Z",
  );
  legacy.close();

  process.env.STUDIO_DB_PATH = path;
  const migrated = getEdition("2026-07-15");
  assert.equal(migrated?.publishAttempts, 0);
  assert.equal(migrated?.uploadSessionUrl, null);
  assert.equal(migrated?.visibilityOverride, null);
  assert.equal(migrated?.requestedVisibility, null);
  assert.equal(migrated?.actualVisibility, null);
  const columns = getStudioDb().prepare("PRAGMA table_info(studio_editions)").all() as Array<{ name: string }>;
  assert.ok(columns.some((column) => column.name === "upload_session_url"));
  assert.ok(columns.some((column) => column.name === "publish_claim_token"));
  assert.ok(columns.some((column) => column.name === "visibility_override"));
  assert.ok(columns.some((column) => column.name === "requested_visibility"));
  assert.ok(columns.some((column) => column.name === "actual_visibility"));
  assert.ok(columns.some((column) => column.name === "channel_revoked_at"));
  assert.equal(
    claimNextPublishableEdition({
      now: new Date("2026-07-15T10:00:00.000Z"),
      maxAttempts: 5,
      staleAfterMs: 60_000,
    })?.status,
    "uploading",
  );
  getStudioDb().prepare(
    "UPDATE studio_editions SET actual_visibility = 'corrupt' WHERE trade_date = ?",
  ).run("2026-07-15");
  assert.throws(() => getEdition("2026-07-15"), /unsupported YouTube visibility/);
});

test("invalid persisted visibility fails closed instead of defaulting to public", { concurrency: false }, () => {
  useDatabase("invalid-persisted-visibility");
  const tradeDate = "2026-07-21";
  saveEdition(editionInput(tradeDate));
  assert.throws(
    () => getStudioDb().prepare(
      "UPDATE studio_editions SET visibility_override = 'corrupt' WHERE trade_date = ?",
    ).run(tradeDate),
    /constraint/i,
  );
});

test("artifact integrity binds files, QC, manifest, and output realpaths", { concurrency: false }, async () => {
  const outputRoot = join(root, "artifacts");
  const editionRoot = join(outputRoot, "2026-07-16");
  mkdirSync(editionRoot, { recursive: true });
  const videoPath = join(editionRoot, "daily.mp4");
  const thumbnailPath = join(editionRoot, "daily.png");
  writeFileSync(videoPath, Buffer.from("rendered-video"));
  writeFileSync(thumbnailPath, Buffer.from("rendered-thumbnail"));
  const qc: Record<string, unknown> = {
    passed: true,
    renderEngine: "remotion-4",
    sceneCount: 7,
    durationSeconds: 88,
    speechRate: 1.37,
  };
  const content = { script: "bound content" };
  const narrations = Array.from({ length: 7 }, (_, index) => `scene-${index}`);
  const contentHash = await calculateRenderContentHash({
    content,
    narrations,
    qc,
    videoPath,
    thumbnailPath,
  });
  const edition: StoredEdition = {
    ...editionInput("2026-07-16"),
    manifest: { content, sceneNarrations: narrations },
    qc,
    contentHash,
    videoPath,
    thumbnailPath,
    uploadSessionUrl: null,
    uploadSize: null,
    publishAttempts: 0,
    publishRetryAt: null,
    publishClaimToken: null,
    channelRevokedAt: null,
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T00:00:00.000Z",
  };

  const verified = await verifyEditionArtifacts(edition, {
    outputRoot,
    inspect: async () => ({ passed: true, issues: [] }),
  });
  assert.equal(verified.videoSize, Buffer.byteLength("rendered-video"));

  writeFileSync(videoPath, Buffer.from("tampered-video"));
  await assert.rejects(
    verifyEditionArtifacts(edition, {
      outputRoot,
      inspect: async () => ({ passed: true, issues: [] }),
    }),
    /no longer matches/,
  );

  writeFileSync(videoPath, Buffer.from("rendered-video"));
  const outsidePath = join(root, "outside.mp4");
  writeFileSync(outsidePath, Buffer.from("rendered-video"));
  await assert.rejects(
    verifyEditionArtifacts({ ...edition, videoPath: outsidePath }, {
      outputRoot,
      inspect: async () => ({ passed: true, issues: [] }),
    }),
    /inside STUDIO_OUTPUT_ROOT/,
  );

  await assert.rejects(
    verifyEditionArtifacts(edition, {
      outputRoot,
      inspect: async () => ({ passed: false, issues: ["not an MP4 container"] }),
    }),
    /Current media inspection failed/,
  );
});

test("resumable probes never guess progress and visibility cannot fall back", { concurrency: false }, async () => {
  assert.equal(parseResumableRange(null, 100), null);
  assert.equal(parseResumableRange("bytes=0-39", 100), 40);
  assert.throws(() => parseResumableRange("bytes=40-80", 100), /invalid/);

  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(null, { status: 308 });
    const active = await probeResumableUploadSession(
      "token",
      "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=hidden",
      100,
    );
    assert.deepEqual(active, { kind: "active", offset: 0, rangeConfirmed: false });

    globalThis.fetch = async () => new Response(JSON.stringify({ id: "existing-video" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    const complete = await probeResumableUploadSession(
      "token",
      "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=hidden",
      100,
    );
    assert.equal(complete.kind, "complete");
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(parseYouTubeVisibility("private"), "private");
  assert.throws(() => parseYouTubeVisibility(undefined), /unsupported visibility/);
});

test("channel binding fails closed", { concurrency: false }, () => {
  const edition = {
    ...editionInput("2026-07-17"),
    uploadSessionUrl: null,
    uploadSize: null,
    publishAttempts: 0,
    publishRetryAt: null,
    publishClaimToken: null,
    channelRevokedAt: null,
    createdAt: "2026-07-17T00:00:00.000Z",
    updatedAt: "2026-07-17T00:00:00.000Z",
  } satisfies StoredEdition;
  assert.throws(() => assertEditionChannel(edition, null), /required/);
  assert.throws(() => assertEditionChannel(edition, "UC-other"), /does not match/);
  assert.doesNotThrow(() => assertEditionChannel(edition, "UC-test-channel"));
});

test("upload metadata discloses synthetic media via status.containsSyntheticMedia", { concurrency: false }, () => {
  // metadataForEdition() builds the exact video resource object that
  // uploadReadyEdition() hands to initiateResumableUpload() as `metadata`,
  // which JSON.stringify()s it verbatim into the resumable-upload-session
  // POST body (see studio/youtube.ts). No mutation happens in between, so
  // asserting on this return value is asserting on the literal wire body
  // YouTube receives — including that `status` (and therefore
  // `containsSyntheticMedia`) is present at all, not just truthy somewhere.
  const edition = {
    ...editionInput("2026-07-22"),
    manifest: { schemaVersion: 1, tags: ["盤勢", "AI"] },
    uploadSessionUrl: null,
    uploadSize: null,
    publishAttempts: 0,
    publishRetryAt: null,
    publishClaimToken: null,
    channelRevokedAt: null,
    createdAt: "2026-07-22T00:00:00.000Z",
    updatedAt: "2026-07-22T00:00:00.000Z",
  } satisfies StoredEdition;

  const metadata = metadataForEdition(edition, "24");
  const status = metadata.resource.status as Record<string, unknown>;
  assert.equal(
    status.containsSyntheticMedia,
    true,
    "YouTube videos.insert metadata must disclose AI-generated content via status.containsSyntheticMedia",
  );
});
