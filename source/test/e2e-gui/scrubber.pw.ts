import {expect, test} from './fixtures.js';

const SCOPES = ['Week', 'Month', 'Year', 'All'];

// Passed as source strings, not closures: the root tsconfig has no DOM lib, and
// pulling one in for a test would let Node code reach for browser globals.
const WATCH_BAR_STARTS = `
	window.__starts = 0;
	document.addEventListener('animationstart', event => {
		if (event.animationName === 'epiqScrubberGrow') window.__starts += 1;
	}, true);
`;

const RESET_STARTS = 'window.__starts = 0';

const GROWING = 'div[style*="epiqScrubberGrow"]';

// Falsy until a window past `before` has landed, then the bars growing in the
// frame it landed in: its whole entrance is drawn and none of it can have
// finished yet. An object, so that nothing drawn still ends the wait.
const BARS_ONCE_LANDED = (before: number) => `(() => {
	const track = document.querySelector('[data-testid="scrubber-track"]');
	if (Number(track?.getAttribute('data-windows-landed')) <= ${before}) return false;
	return {bars: document.querySelectorAll('${GROWING}').length};
})()`;

// An entrance keyed to the click rather than to the arriving window runs once
// against the previous scope's data and again when the new data lands, so the
// starts outnumber the bars drawn. One cut short, as a wall-clock timer did
// under CPU load, leaves the sweep's tail unstarted, so they fall short.
//
// No sleeps: the track counts the windows it has taken up, and a bar keeps its
// animation until the animation has played out.
test('a scope change animates each bar exactly once', async ({
	page,
	appUrl,
	pageErrors,
}) => {
	await page.goto(appUrl);
	await expect(page.getByTestId('board-switcher')).toContainText('Default');
	const track = page.getByTestId('scrubber-track');
	// The first window, an entrance of its own, has landed and played out.
	await expect(track).not.toHaveAttribute('data-windows-landed', '0');
	await expect(page.locator(GROWING)).toHaveCount(0);

	await page.evaluate(WATCH_BAR_STARTS);

	for (const scope of SCOPES) {
		const before = Number(await track.getAttribute('data-windows-landed'));

		await page.evaluate(RESET_STARTS);
		await page.getByRole('button', {name: scope, exact: true}).click();

		const landed = await page.waitForFunction<{bars: number}>(
			BARS_ONCE_LANDED(before),
			null,
			{polling: 'raf'},
		);
		const {bars} = await landed.jsonValue();

		// The entrance is over once no bar is still growing.
		await expect(page.locator(GROWING)).toHaveCount(0);
		const starts = await page.evaluate<number>('window.__starts');

		expect(
			bars,
			`${scope}: nothing drawn, so the count proves nothing`,
		).toBeGreaterThan(0);
		expect(
			starts,
			`${scope}: ${starts} bar entrances started for ${bars} bars drawn (more: animated twice; fewer: some never grew)`,
		).toBe(bars);
	}

	expect(pageErrors).toEqual([]);
});

// The groups on the controls row are named, in the row's order, and the names
// hang in the panel's padding above their group rather than taking a line of
// their own.
test('each group on the controls row wears its name above it', async ({
	page,
	appUrl,
	pageErrors,
}) => {
	await page.goto(appUrl);
	await expect(page.getByTestId('board-switcher')).toContainText('Default');
	await expect(page.getByTestId('spotlight')).toBeVisible();

	const groups = page.locator('[data-group-label]');
	await expect(groups).toHaveCount(8);
	expect(
		await groups.evaluateAll(nodes =>
			nodes.map(
				node =>
					(node as unknown as {dataset: Record<string, string>}).dataset[
						'groupLabel'
					],
			),
		),
	).toEqual([
		'Graph',
		'Cards',
		'Scope',
		'Narrow',
		'Filter commits',
		'Filter board',
		'Live',
		'Replay',
	]);

	for (const group of await groups.all()) {
		const box = await group.boundingBox();
		const label = await group.locator('> span').first().boundingBox();
		if (!box || !label) throw new Error('group or label not laid out');
		expect(label.y + label.height).toBeLessThanOrEqual(box.y);
	}

	expect(pageErrors).toEqual([]);
});
