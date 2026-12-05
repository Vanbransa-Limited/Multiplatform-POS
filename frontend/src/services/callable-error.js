/**
 * The Firebase Functions SDK appends the HTTP status to every callable error,
 * so cashiers read "…cannot be changed here. [400]". The status is not theirs to
 * act on; the code (error.code) and details stay intact for the screens that need them.
 */
export function withoutStatusSuffix(error) {
  if (error && typeof error.message === 'string') {
    const message = error.message.replace(/\s*\[\d{3}\]$/, '');
    if (message !== error.message) {
      try { error.message = message; } catch { /* a frozen error keeps its text */ }
    }
  }
  return error;
}
