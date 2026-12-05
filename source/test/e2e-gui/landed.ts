// Shared landed-window helpers for e2e-gui tests.
// The track counts the windows it has taken up; waiting on a window past `before`
// guarantees an entrance keyed to that window has started and cannot have finished.

export const GROWING = 'div[style*="epiqScrubberGrow"]';
export const PLAYING = '[data-entrance="playing"]';

// Returns a waitForFunction source string that is falsy until a window past
// `before` has landed, then evaluates `body`. `body` should be a JavaScript
// expression that returns an object (so that nothing entering still ends the wait).
export function landedAfter(before: number, body: string): string {
	return `(() => {
		const track = document.querySelector('[data-testid="scrubber-track"]');
		if (Number(track?.getAttribute('data-windows-landed')) <= ${before}) return false;
		return ${body};
	})()`;
}
