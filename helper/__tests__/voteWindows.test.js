import test from "node:test";
import assert from "node:assert/strict";
import {
  getLiveSubmissionWindowBlockMessage,
  goLiveEndDateOf,
  isInLateGoLivePeriod,
} from "../voteWindows.js";

const start = new Date("2026-12-01T00:00:00.000Z");
const end = new Date("2026-12-11T12:00:00.000Z");
const vote = { submissionStartDate: start, submissionEndDate: end };
const at = (ms) => new Date(end.getTime() + ms);
const minutes = (n) => n * 60_000;
const withMinutes = (lateGoLiveMinutes) => ({ ...vote, depositOptions: { lateGoLiveMinutes } });

test("goLiveEndDateOf is submissionEndDate plus 30 minutes on a vote without lateGoLiveMinutes", () => {
  assert.equal(goLiveEndDateOf(vote).getTime(), at(minutes(30)).getTime());
  assert.equal(
    goLiveEndDateOf({ ...vote, depositOptions: {} }).getTime(),
    at(minutes(30)).getTime(),
  );
  assert.equal(
    goLiveEndDateOf({ submissionEndDate: end.toISOString() }).getTime(),
    at(minutes(30)).getTime(),
  );
  assert.equal(goLiveEndDateOf({}), null);
  assert.equal(goLiveEndDateOf(null), null);
});

test("isInLateGoLivePeriod is true after submissionEndDate up to and including its end", () => {
  assert.equal(isInLateGoLivePeriod(vote, at(0)), false);
  assert.equal(isInLateGoLivePeriod(vote, at(1)), true);
  assert.equal(isInLateGoLivePeriod(vote, at(minutes(30))), true);
  assert.equal(isInLateGoLivePeriod(vote, at(minutes(30) + 1)), false);
});

test("lateGoLiveMinutes 0 ends go-live at submissionEndDate, with no late period", () => {
  const none = withMinutes(0);
  assert.equal(goLiveEndDateOf(none).getTime(), end.getTime());
  assert.equal(isInLateGoLivePeriod(none, at(0)), false);
  assert.equal(isInLateGoLivePeriod(none, at(1)), false);
});

test("lateGoLiveMinutes 60 ends go-live 60 minutes after submissionEndDate", () => {
  const hour = withMinutes(60);
  assert.equal(goLiveEndDateOf(hour).getTime(), at(minutes(60)).getTime());
  assert.equal(isInLateGoLivePeriod(hour, at(minutes(60))), true);
  assert.equal(isInLateGoLivePeriod(hour, at(minutes(60) + 1)), false);
});

test("isInLateGoLivePeriod is false inside the submission window and before it opens", () => {
  assert.equal(isInLateGoLivePeriod(vote, new Date(start.getTime() - 1)), false);
  assert.equal(isInLateGoLivePeriod(vote, start), false);
  assert.equal(isInLateGoLivePeriod(vote, at(-1)), false);
  assert.equal(isInLateGoLivePeriod({}, at(1)), false);
  assert.equal(isInLateGoLivePeriod(null, at(1)), false);
});

test("the live submission window still ends at submissionEndDate", () => {
  assert.equal(getLiveSubmissionWindowBlockMessage(vote, at(0)), null);
  assert.equal(
    getLiveSubmissionWindowBlockMessage(vote, at(1)),
    "The submission period for this vote has ended (submissionEndDate).",
  );
});
