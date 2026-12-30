/**
 * A cheap superset of active threads whose payload may hold a pull request `watch` key: in
 * canonical JSON the key is the token `"watch"` or escapes one of its ASCII letters as `\u00XX`.
 * Partial indexes reject json_each, so readers recheck links exactly and must spell this the same.
 */
export const PULL_REQUEST_WATCH_CANDIDATE_CONDITION = `deleted_at IS NULL AND archived_at IS NULL
  AND (instr(payload_json, '"watch"') > 0 OR instr(payload_json, char(92) || 'u00') > 0)`;
