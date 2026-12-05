import {expect, test} from './fixtures.js';

// The bars animate through CSS; the scatter is drawn to a canvas and marks its
// own entrance with a data attribute instead. Both count as an entrance.
const WATCH = `
	window.__grow = 0;
	document.addEventListener('animationstart', e => {
		if (e.animationName === 'epiqScrubberGrow') window.__grow += 1;
	}, true);
	new MutationObserver(records => {
		for (const record of records) {
			if (
				record.attributeName === 'data-entrance' &&
				record.target.getAttribute('data-entrance') === 'playing'
			) {
				window.__grow += 1;
			}
		}
	}).observe(document.body, {
		subtree: true,
		attributes: true,
		attributeFilter: ['data-entrance'],
	});
`;

const RESET = 'window.__grow = 0';
const READ = 'window.__grow';

const GROWING = 'div[style*="epiqScrubberGrow"]';
const PLAYING = '[data-entrance="playing"]';

// Falsy until a window past `before` has landed, then what is entering in the
// frame it landed in: an entrance keyed to that window has started by then and
// cannot have finished. An object, so that nothing entering still ends the wait.
const ONCE_LANDED = (before: number) => `(() => {
	const track = document.querySelector('[data-testid="scrubber-track"]');
	if (Number(track?.getAttribute('data-windows-landed')) <= ${before}) return false;
	return {
		growing: document.querySelectorAll('${GROWING}').length,
		playing: document.querySelectorAll('${PLAYING}').length,
	};
})()`;

test.setTimeout(180_000);

// The entrance marks a view the user asked for. Data arriving on its own must
// update the bars in place.
//
// No sleeps: the track counts the windows it has taken up, a bar keeps its
// animation until it has played out, and the scatter says when its entrance is
// done.
test('the entrance plays for view changes, not for incoming data', async ({
	page,
	appUrl,
	pageErrors,
}) => {
	await page.goto(appUrl);
	await expect(page.getByTestId('board-switcher')).toContainText('Default');
	const track = page.getByTestId('scrubber-track');
	const landed = async () =>
		Number(await track.getAttribute('data-windows-landed'));
	const settled = async () => {
		await expect(page.locator(GROWING)).toHaveCount(0);
		await expect(page.locator(PLAYING)).toHaveCount(0);
	};

	// The first window, an entrance of its own, has landed and played out.
	await expect(track).not.toHaveAttribute('data-windows-landed', '0');
	await settled();

	// With the log open the scrubber refetches its window when the board's
	// state changes; closed, data never reaches it and the last check below
	// would prove nothing. Opening it refetches once.
	const beforeLog = await landed();
	await page.getByTestId('log-toggle').click();
	await page.waitForFunction(ONCE_LANDED(beforeLog), null, {polling: 'raf'});
	await settled();

	await page.evaluate(WATCH);

	// A scope change asks for a new window; its entrance plays once it lands.
	const beforeScope = await landed();
	await page.evaluate(RESET);
	await page.getByRole('button', {name: 'Week', exact: true}).click();
	await page.waitForFunction(ONCE_LANDED(beforeScope), null, {polling: 'raf'});
	await expect
		.poll(() => page.evaluate<number>(READ), {
			message: 'a scope change should animate',
		})
		.toBeGreaterThan(0);
	await settled();
	const onScopeChange = await page.evaluate<number>(READ);

	// A layout change redraws the window in hand, with no round trip.
	await page.evaluate(RESET);
	await page.getByRole('button', {name: 'Events', exact: true}).click();
	await expect(page.getByTestId('scatter-canvas')).toBeAttached();
	await expect
		.poll(() => page.evaluate<number>(READ), {
			message: 'a layout change should animate',
		})
		.toBeGreaterThan(0);
	await settled();
	const onLayoutChange = await page.evaluate<number>(READ);

	await page.getByRole('button', {name: 'Volume', exact: true}).click();
	await expect(page.getByTestId('scatter-canvas')).not.toBeAttached();
	await settled();

	// A mutation makes the server broadcast fresh state; no view option changed.
	const beforeData = await landed();
	await page.evaluate(RESET);
	await page.getByTestId('add-issue').first().click();
	const title = `E${Date.now()}`;
	await page.getByPlaceholder('ticket name').fill(title);
	await page.getByRole('button', {name: 'Create', exact: true}).click();
	await expect(page.getByText(title, {exact: true}).first()).toBeVisible();
	// The window refetched for that state has landed; an entrance would be
	// drawn in this very frame if data alone triggered one.
	const onLanding = await page.waitForFunction(ONCE_LANDED(beforeData), null, {
		polling: 'raf',
	});
	const entering = (await onLanding.jsonValue()) as {
		growing: number;
		playing: number;
	};
	await settled();
	const onIncomingData = await page.evaluate<number>(READ);

	console.log(
		`[scope] ${onScopeChange}  [layout] ${onLayoutChange}  [data] ${onIncomingData}`,
	);

	expect(onScopeChange, 'a scope change should animate').toBeGreaterThan(0);
	expect(onLayoutChange, 'a layout change should animate').toBeGreaterThan(0);
	expect(entering, 'incoming data must not animate').toEqual({
		growing: 0,
		playing: 0,
	});
	expect(onIncomingData, 'incoming data must not animate').toBe(0);

	expect(pageErrors).toEqual([]);
});
