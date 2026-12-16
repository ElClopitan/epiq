import type {Page} from '@playwright/test';
import {expect, test} from './fixtures.js';
import {addTicket} from './ticket.js';

const postComment = async (page: Page, text: string) => {
	await page.getByPlaceholder('write a comment').fill(text);
	await page.getByRole('button', {name: 'Comment', exact: true}).click();
	await expect(page.locator('aside').getByText(text)).toBeVisible();
};

test.beforeEach(async ({page, appUrl}) => {
	await page.goto(appUrl);
	await expect(page.getByTestId('board-switcher')).toContainText('Default');
});

// The step to take next is lit in the accent; one not yet available is not.
test('the comment button lights once there is something to send', async ({
	page,
	pageErrors,
}) => {
	await addTicket(page, `Lit comment ${Date.now()}`);
	await page.getByRole('button', {name: /^Comments/}).click();
	const send = page.getByTestId('comment-send');

	await expect(send).toBeDisabled();
	await expect(send).toHaveCSS('color', 'rgb(127, 138, 163)');

	await page.getByPlaceholder('write a comment').fill('   ');
	await expect(send).toBeDisabled();

	await page.getByPlaceholder('write a comment').fill('ready');
	await expect(send).toBeEnabled();
	await expect(send).toHaveCSS('color', 'rgb(118, 212, 255)');

	expect(pageErrors).toEqual([]);
});

test('your own comment can be edited and deleted', async ({
	page,
	pageErrors,
}) => {
	await addTicket(page, `Own comment ${Date.now()}`);
	await page.getByRole('button', {name: /^Comments/}).click();
	await postComment(page, 'first draft');
	await expect(page.getByRole('button', {name: 'Comments (1)'})).toBeVisible();

	// Edit: the body is prefilled, Escape backs out untouched.
	await page.getByTestId('edit-comment').click();
	const editor = page.getByTestId('comment-editor');
	await expect(editor).toHaveValue('first draft');
	await editor.press('Escape');
	await expect(page.locator('aside').getByText('first draft')).toBeVisible();

	await page.getByTestId('edit-comment').click();
	await editor.fill('second draft');
	await page.getByRole('button', {name: 'save'}).click();
	await expect(page.locator('aside').getByText('second draft')).toBeVisible();
	await expect(page.locator('aside').getByText('first draft')).toHaveCount(0);

	// Survives a reload: it reached the log, not just the screen.
	await page.reload();
	await expect(page.locator('aside').getByText('second draft')).toBeVisible();

	// Delete.
	await page.getByTestId('delete-comment').click();
	await expect(page.locator('aside').getByText('second draft')).toHaveCount(0);
	await expect(page.getByRole('button', {name: 'Comments (0)'})).toBeVisible();
	await page.reload();
	await expect(page.getByRole('button', {name: 'Comments (0)'})).toBeVisible();

	expect(pageErrors).toEqual([]);
});

// "2 min ago" says when roughly; the hover says exactly.
test('the age on a comment holds its full date for the hover', async ({
	page,
	pageErrors,
}) => {
	await addTicket(page, `Comment date ${Date.now()}`);
	await page.getByRole('button', {name: /^Comments/}).click();
	await postComment(page, 'dated');

	const age = page.getByTestId('comment-created-at');
	await expect(age).toHaveText(/ago|just now/);
	await expect(age).toHaveAttribute(
		'title',
		new RegExp(String(new Date().getFullYear())),
	);

	expect(pageErrors).toEqual([]);
});

// Taller than the panel, so the thread scrolls.
const postLongThread = async (page: Page, prefix: string) => {
	for (const n of [1, 2, 3, 4]) {
		await postComment(page, `${prefix} ${n}\n${'line\n'.repeat(15)}end ${n}`);
	}
};

// Read top to bottom: the newest comment ends the thread, the composer under it.
test('a thread opens at its end, the composer under the newest comment', async ({
	page,
	pageErrors,
}) => {
	const prefix = `Thread end ${Date.now()}`;
	await addTicket(page, prefix);
	await page.getByRole('button', {name: /^Comments/}).click();
	await postLongThread(page, prefix);

	await page.reload();
	await page.getByRole('button', {name: /^Comments/}).click();
	const oldest = page.locator('aside').getByText(`${prefix} 1`);
	const newest = page.locator('aside').getByText(`end 4`);
	await expect(newest).toBeInViewport();
	await expect(oldest).not.toBeInViewport();

	const composer = await page.getByTestId('comment-composer').boundingBox();
	expect(composer!.y).toBeGreaterThan((await newest.boundingBox())!.y);

	expect(pageErrors).toEqual([]);
});

// Scrolled up to read, a reply still needs no scroll back down.
test('the composer and tabs stay in view over a scrolled thread', async ({
	page,
	pageErrors,
}) => {
	const prefix = `Thread scrolled ${Date.now()}`;
	await addTicket(page, prefix);
	await page.getByRole('button', {name: /^Comments/}).click();
	await postLongThread(page, prefix);

	// Shadowed only while some of the thread is under it.
	const strip = page.getByTestId('composer-strip');
	await expect(strip).toHaveCSS('box-shadow', 'none');
	await page.evaluate(
		`document.querySelector('[data-testid="tab-scroll"]').scrollTop = 0`,
	);
	await expect(page.locator('aside').getByText(`${prefix} 1`)).toBeInViewport();
	await expect(page.getByTestId('comment-composer')).toBeInViewport();
	await expect(page.getByRole('button', {name: /^Comments/})).toBeInViewport();
	await expect(strip).not.toHaveCSS('box-shadow', 'none');

	expect(pageErrors).toEqual([]);
});

// More lines than the composer is tall, so it grows to its cap and past it.
// Chromium's scroll anchoring hides a lost scroll position; not every browser
// has it, so it is off here.
const typeTallComment = async (page: Page) => {
	await page.addStyleTag({
		content: '[data-testid="tab-scroll"] {overflow-anchor: none}',
	});
	const composer = page.getByTestId('comment-composer');
	await composer.click();
	for (let line = 1; line <= 12; line++) {
		await page.keyboard.type(`line ${line}`);
		await page.keyboard.press('Enter');
	}
	// A quarter of the default 720 px window.
	await expect(composer).toHaveCSS('height', '180px');
};

// Measuring the box must not shorten the thread, which would lose its end.
test('a thread at its end stays there while a tall comment is typed', async ({
	page,
	pageErrors,
}) => {
	const prefix = `Thread typed ${Date.now()}`;
	await addTicket(page, prefix);
	await page.getByRole('button', {name: /^Comments/}).click();
	await postLongThread(page, prefix);

	await typeTallComment(page);
	await page.keyboard.type('and some more');

	const newest = await page.locator('aside').getByText('end 4').boundingBox();
	const strip = await page.getByTestId('composer-strip').boundingBox();
	expect(newest!.y + newest!.height).toBeLessThanOrEqual(strip!.y);

	expect(pageErrors).toEqual([]);
});

// Sending empties the box and grows the thread at nearly the same moment; the
// scroll event from the one must not read the other as the reader's scrolling.
test('a thread at its end follows tall comments as they are sent', async ({
	page,
	pageErrors,
}) => {
	const prefix = `Thread sent ${Date.now()}`;
	await addTicket(page, prefix);
	await page.getByRole('button', {name: /^Comments/}).click();
	await postLongThread(page, prefix);

	const composer = page.getByTestId('comment-composer');
	for (const n of [5, 6, 7]) {
		await composer.fill(`${prefix} ${n}\n${'line\n'.repeat(15)}end ${n}`);
		await expect(composer).toHaveCSS('height', '180px');
		await composer.press('Control+Enter');

		const newest = page.locator('aside').getByText(`end ${n}`);
		await expect(newest).toBeVisible();
		await expect(composer).toHaveValue('');
		const end = await newest.boundingBox();
		const strip = await page.getByTestId('composer-strip').boundingBox();
		expect(end!.y + end!.height).toBeLessThanOrEqual(strip!.y);
	}

	expect(pageErrors).toEqual([]);
});

// The test build has no DOM types.
type Scrolled = {
	scrollTop: number;
	scrollHeight: number;
	clientHeight: number;
};

test('a thread scrolled up stays put while a tall comment is typed', async ({
	page,
	pageErrors,
}) => {
	const prefix = `Thread held ${Date.now()}`;
	await addTicket(page, prefix);
	await page.getByRole('button', {name: /^Comments/}).click();
	await postLongThread(page, prefix);
	await typeTallComment(page);

	const scroller = page.getByTestId('tab-scroll');
	const scrolledTo = await scroller.evaluate(node => {
		const el = node as unknown as Scrolled;
		el.scrollTop = el.scrollHeight - el.clientHeight - 100;
		return el.scrollTop;
	});
	await page.keyboard.type('and some more');
	expect(
		await scroller.evaluate(node => (node as unknown as Scrolled).scrollTop),
	).toBe(scrolledTo);

	expect(pageErrors).toEqual([]);
});

// The box is capped by the window too, or it would cover the whole thread.
test('a tall comment leaves the newest one in view in a low window', async ({
	page,
	pageErrors,
}) => {
	await page.setViewportSize({width: 1280, height: 600});
	const prefix = `Thread low ${Date.now()}`;
	await addTicket(page, prefix);
	await page.getByRole('button', {name: /^Comments/}).click();
	await postLongThread(page, prefix);
	// One line, so its whole box can be in view.
	await postComment(page, `${prefix} newest`);

	await page.getByTestId('comment-composer').click();
	for (let line = 1; line <= 12; line++) {
		await page.keyboard.type(`line ${line}`);
		await page.keyboard.press('Enter');
	}

	const newest = await page
		.locator('aside')
		.getByText(`${prefix} newest`)
		.boundingBox();
	const strip = await page.getByTestId('composer-strip').boundingBox();
	const scroller = await page.getByTestId('tab-scroll').boundingBox();
	expect(newest!.y + newest!.height).toBeLessThanOrEqual(strip!.y);
	expect(newest!.y).toBeGreaterThanOrEqual(scroller!.y);

	expect(pageErrors).toEqual([]);
});
