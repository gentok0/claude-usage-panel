// When a request missed the prompt cache: one rule for every provider and for both collectors, Claude Code's journals and OpenCode's
// receipts. Claude Code counts a request as a miss when it re-processed more than 5 % and at least 2000 tokens of what it could
// have read from cache (docs: /docs/en/costs). A request shorter than the one before reads less without processing anything again,
// so what it wrote bounds it; the missed tokens are those the request wrote anew.
const MISS_SHARE = 0.05;
const MISS_MIN_TOKENS = 2000;

function missCheck(prevTable, usage) {
  const couldRead = prevTable;
  if (!couldRead) return 0;
  const written = usage.cache_creation_input_tokens ?? 0;
  const again = Math.min(couldRead - (usage.cache_read_input_tokens ?? 0), written);
  return again < MISS_MIN_TOKENS || again < couldRead * MISS_SHARE ? 0 : written;
}

function tableSize(usage) {
  return (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
}

module.exports = { missCheck, tableSize };
