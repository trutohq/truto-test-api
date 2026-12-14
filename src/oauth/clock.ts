// The OAuth provider reads time only through this module, so tests can move
// the clock forward instead of waiting for a token to expire.
let offsetMs = 0

export function nowMs(): number {
  return Date.now() + offsetMs
}

// Test helper: move the clock forward (or back) by `ms`.
export function advanceClock(ms: number) {
  offsetMs += ms
}

export function resetClock() {
  offsetMs = 0
}
