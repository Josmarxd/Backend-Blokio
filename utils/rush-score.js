const TIMEOUT_SCORE_PENALTY = 0.5;

function applyTimeoutPenalty(score) {
  const currentScore = Number.isFinite(Number(score)) ? Number(score) : 0;
  return Math.max(0, currentScore - TIMEOUT_SCORE_PENALTY);
}

module.exports = { applyTimeoutPenalty, TIMEOUT_SCORE_PENALTY };
