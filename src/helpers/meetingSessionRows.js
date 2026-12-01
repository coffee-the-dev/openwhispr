// A note recorded in several sessions saves its rows session after session.
// Rows speaker detection ran on are timed in seconds from their own session's
// start, so the time drops back near zero where a session begins; rows saved
// without it keep epoch-ms timestamps (#2781). A session can hold no rows at all
// (started and stopped before anything was said), and a row never runs past
// its session's audio.

// Times inside one session step back by up to a batch (~5 s) where mic and
// system rows interleave or a row was split at a turn; a new session drops back
// to its start.
const SLACK_SECONDS = 10;

// `sessions`: [{ startedAt (epoch ms), duration (seconds) }], oldest first.
// Returns each row's { session, time } (time in seconds from that session's
// start, undefined when the row has none), or null when the rows can't be laid
// over these sessions.
function placeRowsInSessions(rows, sessions) {
  const sessionAt = (epochMs) => {
    let found = 0;
    sessions.forEach((session, index) => {
      if (session.startedAt <= epochMs) found = index;
    });
    return found;
  };

  const blocks = [];
  const placed = rows.map((row) => {
    const timestamp = Number(row.timestamp);
    const pinned = timestamp > 1e9 ? sessionAt(timestamp) : null;
    const time =
      pinned != null
        ? (timestamp - sessions[pinned].startedAt) / 1000
        : Number.isFinite(timestamp)
          ? timestamp
          : undefined;
    let block = blocks.at(-1);
    const restarts =
      block &&
      time !== undefined &&
      (block.pinned !== pinned || (pinned == null && time < block.end - SLACK_SECONDS));
    if (!block || restarts) {
      block = { pinned, end: -Infinity, session: null };
      blocks.push(block);
    }
    if (time !== undefined) block.end = Math.max(block.end, time);
    return { block, time };
  });

  // Each block goes to the earliest later session long enough to hold it.
  let next = 0;
  for (const block of blocks) {
    if (block.pinned != null) {
      if (block.pinned < next) return null;
      next = block.pinned;
    } else {
      while (next < sessions.length && block.end > sessions[next].duration + SLACK_SECONDS) next++;
    }
    if (next >= sessions.length) return null;
    block.session = next++;
  }
  return placed.map(({ block, time }) => ({ session: block.session, time }));
}

module.exports = { placeRowsInSessions };
