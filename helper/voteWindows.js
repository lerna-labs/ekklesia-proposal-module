/**
 * Per-vote calendar checks for proposals and comments.
 * Boundary semantics: reject after end with `now > endDate`; reject before start with `now < startDate`
 * (same style as routes/api/v0/comments.js and routes/api/v0/proposals.js).
 */

/**
 * Draft create / draft-only PUT: only block after submission period ends (drafts allowed before submission opens).
 * @param {import("mongoose").LeanDocument|null|undefined} vote
 * @param {Date} [now]
 * @returns {string|null}
 */
export function getDraftOnlySubmissionBlockMessage(vote, now = new Date()) {
  if (vote?.submissionEndDate && now > new Date(vote.submissionEndDate)) {
    return "The submission period for this vote has ended (submissionEndDate).";
  }
  return null;
}

/**
 * POST live or draft→live: must fall inside [submissionStartDate, submissionEndDate].
 * @param {import("mongoose").LeanDocument|null|undefined} vote
 * @param {Date} [now]
 * @returns {string|null}
 */
export function getLiveSubmissionWindowBlockMessage(vote, now = new Date()) {
  if (vote?.submissionStartDate && now < new Date(vote.submissionStartDate)) {
    return "Submission is not open yet for this vote (submissionStartDate).";
  }
  if (vote?.submissionEndDate && now > new Date(vote.submissionEndDate)) {
    return "The submission period for this vote has ended (submissionEndDate).";
  }
  return null;
}

/**
 * Minutes after `submissionEndDate` a stored draft on a vote that requires a deposit can still go
 * live, for a vote without `depositOptions.lateGoLiveMinutes`. Also the schema's default.
 */
export const DEFAULT_LATE_GO_LIVE_MINUTES = 30;

/** The largest `depositOptions.lateGoLiveMinutes` a vote accepts. */
export const MAX_LATE_GO_LIVE_MINUTES = 1440;

/**
 * The vote's late go-live period in minutes. Lean reads skip schema defaults, so the default is
 * applied here.
 * @param {import("mongoose").LeanDocument|null|undefined} vote
 * @returns {number}
 */
export function lateGoLiveMinutesOf(vote) {
  return vote?.depositOptions?.lateGoLiveMinutes ?? DEFAULT_LATE_GO_LIVE_MINUTES;
}

/**
 * The end of the late go-live period: `submissionEndDate` plus the vote's late go-live minutes.
 * @param {import("mongoose").LeanDocument|null|undefined} vote
 * @returns {Date|null} null without a `submissionEndDate`
 */
export function goLiveEndDateOf(vote) {
  if (!vote?.submissionEndDate) return null;
  const end = new Date(vote.submissionEndDate).getTime();
  return new Date(end + lateGoLiveMinutesOf(vote) * 60_000);
}

/**
 * Draft→live after the submission period: true inside (submissionEndDate, goLiveEndDate].
 * The caller checks that the vote requires a deposit and that the draft qualifies.
 * @param {import("mongoose").LeanDocument|null|undefined} vote
 * @param {Date} [now]
 * @returns {boolean}
 */
export function isInLateGoLivePeriod(vote, now = new Date()) {
  const end = goLiveEndDateOf(vote);
  if (!end) return false;
  if (vote.submissionStartDate && now < new Date(vote.submissionStartDate)) return false;
  return now > new Date(vote.submissionEndDate) && now <= end;
}

/**
 * Comment actions on live proposals: only during feedback window.
 * @param {import("mongoose").LeanDocument|null|undefined} vote
 * @param {Date} [now]
 * @returns {"before_start"|"after_end"|null}
 */
export function getFeedbackWindowBlockPhase(vote, now = new Date()) {
  if (vote?.feedbackStartDate && now < new Date(vote.feedbackStartDate)) {
    return "before_start";
  }
  if (vote?.feedbackEndDate && now > new Date(vote.feedbackEndDate)) {
    return "after_end";
  }
  return null;
}
