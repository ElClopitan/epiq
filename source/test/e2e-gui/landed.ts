// The track counts the windows it has taken up; waiting on a window past `before`
// guarantees an entrance keyed to that window has started and cannot have finished.

export const GROWING = 'div[style*="epiqScrubberGrow"]';
export const PLAYING = '[data-entrance="playing"]';
export const ENTERING = `{growing: document.querySelectorAll('${GROWING}').length, playing: document.querySelectorAll('${PLAYING}').length}`;

// Returns a waitForFunction source string that is falsy until a window past
// `before` has landed, then evaluates `body`. `body` is evaluated in the same
// rAF frame the window lands in, which is why an entrance keyed to that window
// has started but not finished. `body` should be an expression that evaluates
// to an object (so that nothing entering still ends the wait).
export function landedAfter(before: number, body: string): string {
	return `(() => {
		const track = document.querySelector('[data-testid="scrubber-track"]');
		if (Number(track?.getAttribute('data-windows-landed')) <= ${before}) return false;
		return ${body};
	})()`;
}
