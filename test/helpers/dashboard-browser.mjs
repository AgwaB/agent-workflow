// Dependency-free Chrome DevTools pipe, adapted from the approved mockup helper.
import { spawn } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 2026-11-05 (owner: real-time animation checks are not deterministic): checks of animation timing
 * (entrance replay, morph, handoff packets, the motion family) run only with
 * AGENT_WORKFLOW_UI_MOTION=1 (`npm run test:ui-motion`), not in `npm run validate` or CI. Run them when
 * changing dashboard motion.
 */
export const motionChecks = process.env.AGENT_WORKFLOW_UI_MOTION === "1";
export const MOTION_SKIP =
	"animation timing check; run with npm run test:ui-motion (AGENT_WORKFLOW_UI_MOTION=1)";

// Cross-document only: the command reply can precede commit, and the old document
// may already satisfy the next waitFor. Arm the event before sending the command.
export async function navigateDocument(browser, method, params) {
	await Promise.all([
		browser.nextEvent("Page.frameNavigated", 20_000),
		browser.send(method, params),
	]);
}

export async function findChrome() {
	const candidates = [
		process.env.CHROME,
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/Applications/Chromium.app/Contents/MacOS/Chromium",
		"/usr/bin/google-chrome",
		"/usr/bin/google-chrome-stable",
		"/usr/bin/chromium",
		"/usr/bin/chromium-browser",
	];
	for (const candidate of candidates.filter(Boolean)) {
		try {
			await access(candidate);
			return candidate;
		} catch {}
	}
	return null;
}
// A Chrome that hangs before answering its first DevTools commands is relaunched once (2026-11-18, CI
// 44341818447: macOS Chrome sat 60 s on Runtime.enable while logging CVDisplayLink errors). Only a startup hang
// is retried: a Chrome that exits or closes its pipe fails at once, as before.
export async function createBrowser(executable, options = {}) {
	try {
		return await createBrowserOnce(executable, options);
	} catch (error) {
		if (!error.chromeStartupHang) throw error;
		console.error(
			`[dashboard-browser] Chrome hung at startup; relaunching once: ${error.message.split("\n")[0]}`,
		);
		try {
			return await createBrowserOnce(executable, options);
		} catch (second) {
			second.message += `\n(first attempt: ${error.message.split("\n")[0]})`;
			throw second;
		}
	}
}
async function createBrowserOnce(
	executable,
	{
		launch = spawn,
		nextPoll = () => new Promise((resolve) => setTimeout(resolve, 25)),
	} = {},
) {
	const profile = await mkdtemp(join(tmpdir(), "aw-dashboard-browser-"));
	const chrome = launch(
		executable,
		[
			"--headless=new",
			"--disable-gpu",
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-background-networking",
			"--disable-component-update",
			// Chrome clones its app bundle per launch (code_sign_clone.*) and only removes it on a clean exit;
			// killed test Chromes leak ~1 GiB-apparent clones. Verified on Chrome 158 (macOS).
			"--disable-features=MacAppCodeSignClone",
			"--disable-sync",
			// The unit runner isolates HOME; without these, a fresh-profile Chrome on macOS can block on
			// the login keychain ("Chrome Safe Storage") and never answer the first navigation.
			"--use-mock-keychain",
			"--password-store=basic",
			"--disable-extensions",
			"--disable-crash-reporter",
			"--disable-breakpad",
			"--metrics-recording-only",
			"--hide-scrollbars",
			"--remote-debugging-pipe",
			`--user-data-dir=${profile}`,
			...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
			"about:blank",
		],
		{ stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] },
	);
	// 2026-11-09 (round-4 validation): a Chrome that ended its pipe during startup surfaced only as an uncaught
	// EPIPE from cleanup. Keep its stderr tail and exit, and never let a pipe error escape.
	let stderrTail = "";
	let exitError;
	// Set once Chrome has exited and its stdio (stderr included) is drained.
	let closed = false;
	const whenClosed = new Promise((resolve) =>
		chrome.once("close", () => {
			closed = true;
			resolve();
		}),
	);
	const whenExited = new Promise((resolve) => chrome.once("exit", resolve));
	const waitUpTo = async (done, timeoutMs) => {
		let timer;
		try {
			await Promise.race([
				done,
				new Promise((resolve) => (timer = setTimeout(resolve, timeoutMs))),
			]);
		} finally {
			clearTimeout(timer);
		}
	};
	const isChromeRunning = () =>
		chrome.pid && chrome.exitCode === null && chrome.signalCode === null;
	chrome.stderr.on("data", (chunk) => {
		stderrTail = (stderrTail + chunk.toString()).slice(-4000);
	});
	// Round-6 review: a command-pipe error, or Chrome closing its response pipe, fails pending commands at once
	// instead of after their 60 s timeout.
	const failPending = (error) => {
		exitError ??= error;
		for (const p of pending.values()) {
			clearTimeout(p.timer);
			p.reject(exitError);
		}
		pending.clear();
	};
	chrome.stdio[3].on("error", failPending);
	chrome.stdio[4].on("close", () =>
		failPending(new Error("Chrome closed its DevTools pipe")),
	);
	let sequence = 0,
		buffer = "",
		session,
		startupError;
	const eventWaiters = new Set();
	let eventsClosed = false;
	const nextEvent = (method, timeout = 5000) => {
		const promise = new Promise((resolve, reject) => {
			if (eventsClosed) return reject(new Error("Browser closed"));
			const waiter = { method, resolve, reject, timer: null };
			waiter.timer = setTimeout(() => {
				eventWaiters.delete(waiter);
				reject(new Error(`CDP event timeout: ${method}`));
			}, timeout);
			eventWaiters.add(waiter);
		});
		// Cleanup may run before a caller awaits its event; keep rejection observable
		// to that caller without producing an unhandled rejection during teardown.
		promise.catch(() => {});
		return promise;
	};
	const pending = new Map(),
		errors = [],
		requests = [],
		responses = [];
	chrome.on("error", (error) => {
		startupError = error;
		for (const p of pending.values()) {
			clearTimeout(p.timer);
			p.reject(error);
		}
		pending.clear();
	});
	// 2026-11-06: a Chrome that dies mid-test fails its pending commands at once instead of after the
	// 60 s command bound each (two such waits exceeded the 120 s test timeout and hid the cause).
	chrome.on("exit", (code, signal) => {
		const error = new Error(`Chrome exited (code ${code}, signal ${signal})`);
		exitError ??= error;
		for (const p of pending.values()) {
			clearTimeout(p.timer);
			p.reject(error);
		}
		pending.clear();
	});
	chrome.stdio[4].on("data", (chunk) => {
		buffer += chunk.toString();
		let at;
		while ((at = buffer.indexOf("\0")) >= 0) {
			const packet = buffer.slice(0, at);
			buffer = buffer.slice(at + 1);
			if (!packet) continue;
			const event = JSON.parse(packet);
			for (const waiter of eventWaiters) {
				if (event.method !== waiter.method) continue;
				clearTimeout(waiter.timer);
				eventWaiters.delete(waiter);
				waiter.resolve(event.params);
			}
			if (event.id && pending.has(event.id)) {
				const p = pending.get(event.id);
				pending.delete(event.id);
				clearTimeout(p.timer);
				if (event.error) p.reject(new Error(JSON.stringify(event.error)));
				else p.resolve(event.result);
			}
			if (event.method === "Runtime.exceptionThrown")
				errors.push(event.params.exceptionDetails);
			if (
				event.method === "Runtime.consoleAPICalled" &&
				event.params.type === "error"
			)
				errors.push(event.params);
			if (
				event.method === "Log.entryAdded" &&
				event.params.entry.level === "error"
			)
				errors.push(event.params.entry);
			if (
				event.method === "Network.requestWillBeSent" &&
				/^https?:/.test(event.params.request.url)
			)
				requests.push(event.params.request.url);
			if (event.method === "Network.responseReceived")
				responses.push(event.params.response);
		}
	});
	// Chrome under the parallel unit suite can take well over 15 s for its first navigation; the
	// per-command bound is generous so contention becomes slowness, not a flaky failure.
	const CDP_TIMEOUT_MS = Number(process.env.AW_TEST_CDP_TIMEOUT_MS) || 60_000;
	const send = (
		method,
		params = {},
		target = session,
		timeoutMs = CDP_TIMEOUT_MS,
	) =>
		new Promise((resolve, reject) => {
			if (startupError) return reject(startupError);
			if (
				exitError ||
				chrome.stdio[3].destroyed ||
				chrome.stdio[3].writableEnded
			)
				return reject(exitError ?? new Error("Chrome closed its command pipe"));
			const id = ++sequence;
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(new Error(`CDP timeout: ${method}`));
			}, timeoutMs);
			pending.set(id, { resolve, reject, timer });
			chrome.stdio[3].write(
				`${JSON.stringify({ id, method, params, ...(target ? { sessionId: target } : {}) })}\0`,
			);
		});
	const evaluate = async (fn, ...args) => {
		const expression =
			typeof fn === "function"
				? `(${fn.toString()})(...${JSON.stringify(args)})`
				: fn;
		const result = await send("Runtime.evaluate", {
			expression,
			returnByValue: true,
			awaitPromise: true,
		});
		if (result.exceptionDetails)
			throw new Error(JSON.stringify(result.exceptionDetails));
		return result.result.value;
	};
	// 2026-11-06 (CI ubuntu/Node 26): a poll that overlaps a navigation the page makes itself (deep link,
	// launch redirect) fails with "Inspected target navigated or closed". Only these transient
	// navigation errors mean "not yet"; any other error still fails the test.
	const NAVIGATION_ERRORS = [
		"Inspected target navigated or closed",
		"Execution context was destroyed",
		"Cannot find context with specified id",
	];
	const isNavigationError = (error) =>
		NAVIGATION_ERRORS.some((text) => String(error?.message).includes(text));
	// A predicate that reads a node the (new) document has not rendered yet is "not ready", not a
	// failure (2026-11-17: CI runners raced navigations into null reads). Other errors still throw;
	// the last missing-node error is reported if the condition never holds.
	const isNotRenderedYet = (error) =>
		/Cannot read properties of (null|undefined)/.test(String(error?.message));
	const waitFor = async (fn, timeout = 20_000) => {
		const until = Date.now() + timeout;
		let pending;
		while (Date.now() < until) {
			try {
				if (await evaluate(fn)) return;
			} catch (error) {
				if (!isNavigationError(error) && !isNotRenderedYet(error)) throw error;
				if (isNotRenderedYet(error)) pending = error;
			}
			await nextPoll();
		}
		throw new Error(
			`Browser condition timed out: ${fn}${pending ? `\nlast error: ${pending.message}` : ""}`,
		);
	};
	// The dashboard follows the system theme (2026-11-01) and headless Chrome reports light. Tests
	// see the dark palette unless they emulate a colour scheme themselves. 2026-11-05 (first CI run:
	// the macOS runner reports reduced motion, so every animation check failed there): motion is
	// fixed to no-preference the same way, unless a test emulates reduced motion itself.
	let mediaEmulated = false;
	const DEFAULT_MEDIA = [
		{ name: "prefers-color-scheme", value: "dark" },
		{ name: "prefers-reduced-motion", value: "no-preference" },
	];
	const sendWithScheme = (method, params, target) => {
		if (method !== "Emulation.setEmulatedMedia")
			return send(method, params, target);
		mediaEmulated = true;
		const features = params?.features ?? [];
		const missing = DEFAULT_MEDIA.filter(
			(feature) => !features.some((own) => own.name === feature.name),
		);
		return send(
			method,
			missing.length
				? { ...params, features: [...features, ...missing] }
				: params,
			target,
		);
	};
	const open = async (url, width = 1440, height = 900) => {
		// Only the first time: a test's own emulation (reduced motion, a scheme) is kept.
		if (!mediaEmulated)
			await sendWithScheme("Emulation.setEmulatedMedia", { features: [] });
		await send("Emulation.setDeviceMetricsOverride", {
			width,
			height,
			deviceScaleFactor: 1,
			mobile: false,
		});
		await send("Page.navigate", { url });
		await waitFor(
			() =>
				document.readyState === "complete" &&
				// A run, its report page or the project overview (2026-11-12): each is a finished first drawing.
				!!document.querySelector("#task-count, #report-view, #home-view"),
		);
	};
	// Two frames, then any layout transition (a panel opening or closing moves what is clicked)
	// runs out — at most a second; endless status animations are not transitions.
	const settle = () =>
		evaluate(
			() =>
				new Promise((resolve) => {
					const started = performance.now();
					const check = () =>
						document
							.getAnimations()
							.some(
								(animation) =>
									animation instanceof CSSTransition &&
									animation.playState === "running",
							) && performance.now() - started < 1000
							? requestAnimationFrame(check)
							: resolve(true);
					requestAnimationFrame(() => requestAnimationFrame(check));
				}),
		);
	// Actionability, like Playwright/Puppeteer: the target is attached, visible, its box is unchanged across
	// two animation frames and the point to press hits the target itself. Returns the point, or why not.
	const measureTarget = (selector, budgetMs) =>
		evaluate(
			(selector, budgetMs) =>
				new Promise((resolve) => {
					const deadline = performance.now() + budgetMs;
					const describe = (n) =>
						n
							? `<${n.localName}${n.id ? `#${n.id}` : ""}${n.classList?.length ? `.${[...n.classList].join(".")}` : ""}>`
							: "nothing";
					let previous = "";
					let reason = "missing";
					const frame = () => {
						const node = document.querySelector(selector);
						let key = "";
						if (!node) reason = "no element matches";
						else {
							// Read coordinates only after scrolling; CSS smooth scrolling would leave them stale.
							node.scrollIntoView({
								block: "nearest",
								inline: "nearest",
								behavior: "instant",
							});
							const r = node.getBoundingClientRect();
							const style = getComputedStyle(node);
							if (
								r.width <= 0 ||
								r.height <= 0 ||
								style.visibility !== "visible" ||
								style.display === "none"
							)
								reason = "not visible";
							else {
								key = [r.x, r.y, r.width, r.height].join(",");
								const x = r.x + r.width / 2;
								const y = r.y + r.height / 2;
								const hit = document.elementFromPoint(x, y);
								if (key !== previous) reason = "box still moving";
								else if (!hit || !(hit === node || node.contains(hit)))
									reason = `covered by ${describe(hit)}`;
								else return resolve({ x, y });
							}
						}
						previous = key;
						if (performance.now() > deadline) return resolve({ reason });
						requestAnimationFrame(frame);
					};
					requestAnimationFrame(frame);
				}),
			selector,
			budgetMs,
		);
	const CLICK_ACTIONABLE_MS = 5000;
	const CLICK_ATTEMPTS = 4;
	const click = async (selector) => {
		await settle();
		const problems = [];
		for (let attempt = 1; attempt <= CLICK_ATTEMPTS; attempt++) {
			// A navigation before the press (the page replaced its document) is not a click: wait for the
			// next document and measure again.
			const navigated = Symbol("navigated");
			const beforePress = async (step) => {
				try {
					return await step();
				} catch (error) {
					if (!isNavigationError(error)) throw error;
					await waitFor(() => document.readyState === "complete");
					return navigated;
				}
			};
			const box = await beforePress(() =>
				measureTarget(selector, CLICK_ACTIONABLE_MS),
			);
			if (box === navigated) {
				problems.push(`attempt ${attempt}: page navigated before the press`);
				continue;
			}
			if (box.reason) {
				problems.push(`target ${box.reason}`);
				break;
			}
			// Guard for this click only: an event outside the intended node (the page moved the target after
			// the measurement) is blocked, so a misdirected click has no side effect, and recorded.
			const guarded = await beforePress(() =>
				evaluate(
					(selector, x, y) => {
						const node = document.querySelector(selector);
						const misses = [];
						const types = [
							"pointerdown",
							"mousedown",
							"pointerup",
							"mouseup",
							"click",
						];
						const guard = (event) => {
							if (node?.isConnected && node.contains(event.target)) return;
							misses.push(
								`${event.type} on <${event.target?.localName ?? event.target}${event.target?.id ? `#${event.target.id}` : ""}>`,
							);
							event.preventDefault();
							event.stopImmediatePropagation();
						};
						for (const type of types)
							window.addEventListener(type, guard, true);
						window.__awClickGuard = {
							misses,
							remove: () => {
								for (const type of types)
									window.removeEventListener(type, guard, true);
							},
						};
					},
					selector,
					box.x,
					box.y,
				),
			);
			if (guarded === navigated) {
				problems.push(`attempt ${attempt}: page navigated before the press`);
				continue;
			}
			await send("Input.dispatchMouseEvent", {
				type: "mousePressed",
				...box,
				button: "left",
				clickCount: 1,
			});
			await send("Input.dispatchMouseEvent", {
				type: "mouseReleased",
				...box,
				button: "left",
				clickCount: 1,
			});
			// Support both in-app routes (the guard survives) and native document navigation (the
			// new document has no guard). Neither absence nor survival implies a missed click.
			let misses = [];
			try {
				misses = await evaluate(() => {
					const guard = window.__awClickGuard;
					if (!guard) return [];
					guard.remove();
					delete window.__awClickGuard;
					return guard.misses;
				});
			} catch (error) {
				if (!isNavigationError(error)) throw error;
				await waitFor(() => document.readyState === "complete");
			}
			if (!misses.length) {
				try {
					await settle();
				} catch (error) {
					if (!isNavigationError(error)) throw error;
					await waitFor(() => document.readyState === "complete");
				}
				return;
			}
			problems.push(`attempt ${attempt} hit ${misses.join(", ")}`);
			await settle();
		}
		throw new Error(
			`Click target ${selector} was not hit: ${problems.join("; ")}`,
		);
	};
	const key = async (key, modifiers = 0) => {
		const windowsVirtualKeyCode =
			{ Escape: 27, Enter: 13, Tab: 9, ArrowDown: 40, ArrowUp: 38 }[key] ||
			key.toUpperCase().charCodeAt(0);
		await send("Input.dispatchKeyEvent", {
			type: "keyDown",
			key,
			modifiers,
			windowsVirtualKeyCode,
		});
		await send("Input.dispatchKeyEvent", {
			type: "keyUp",
			key,
			modifiers,
			windowsVirtualKeyCode,
		});
		await settle();
	};
	const close = async () => {
		eventsClosed = true;
		for (const waiter of eventWaiters) {
			clearTimeout(waiter.timer);
			waiter.reject(new Error("Browser closed"));
		}
		eventWaiters.clear();
		try {
			await send("Browser.close", {}, null, 3000);
			await waitUpTo(whenClosed, 3000);
		} catch {
			// Chrome can close the DevTools pipe before printing why it failed (CI 42762043887).
			if (exitError) await waitUpTo(whenClosed, 1000);
		}
		if (!closed) {
			// SIGTERM can leave a hung Chrome alive. Kill only this child, and release our ends of
			// the pipes even if one of its descendants still holds Chrome's ends open.
			if (isChromeRunning()) chrome.kill("SIGKILL");
			for (const stream of chrome.stdio) stream?.destroy();
			if (isChromeRunning()) await waitUpTo(whenExited, 1000);
			// Don't let a child stuck in the kernel pin the test process even after SIGKILL.
			if (isChromeRunning()) chrome.unref();
		}
		failPending(new Error("Browser closed"));
		await rm(profile, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 100,
		});
	};
	try {
		const startupTimeout = Math.min(
			Number(process.env.AW_TEST_CHROME_STARTUP_TIMEOUT_MS) || 30_000,
			CDP_TIMEOUT_MS,
		);
		const { targetId } = await send(
			"Target.createTarget",
			{ url: "about:blank" },
			null,
			startupTimeout,
		);
		({ sessionId: session } = await send(
			"Target.attachToTarget",
			{ targetId, flatten: true },
			null,
			startupTimeout,
		));
		for (const method of [
			"Page.enable",
			"Runtime.enable",
			"Network.enable",
			"Log.enable",
		])
			await send(method, {}, session, startupTimeout);
	} catch (error) {
		// Decided before cleanup kills it: still running and silent means it hung, not that it failed.
		const hung =
			/^CDP timeout: /.test(String(error?.message)) &&
			chrome.exitCode === null &&
			chrome.signalCode === null;
		await close().catch(() => undefined);
		// How Chrome ended, known after cleanup: the first error may be the pipe (EPIPE on Linux) rather than
		// the exit (CI 42647384816).
		const ended =
			chrome.exitCode !== null
				? ` [Chrome exit code ${chrome.exitCode}]`
				: chrome.signalCode !== null
					? ` [Chrome stopped by ${chrome.signalCode}]`
					: "";
		throw Object.assign(
			new Error(
				`Chrome failed to start: ${error.message}${ended}${stderrTail.trim() ? `\nChrome stderr (tail):\n${stderrTail.trim()}` : ""}`,
				{ cause: error },
			),
			{ chromeStartupHang: hung },
		);
	}
	// 2026-11-05 (CI: a fixed 450 ms after a 0.28 s transition read the rail mid-way on a slower
	// macOS runner): wait until every finite animation and transition has run out (two frames
	// later), instead of sleeping for its nominal duration. Infinite decorative loops are ignored.
	const waitForMotionEnd = (timeout) =>
		waitFor(
			() =>
				new Promise((resolve) =>
					requestAnimationFrame(() =>
						requestAnimationFrame(() =>
							resolve(
								document
									.getAnimations()
									.every(
										(animation) =>
											animation.playState !== "running" ||
											animation.effect?.getTiming().iterations === Infinity,
									),
							),
						),
					),
				),
			timeout,
		);
	return {
		send: sendWithScheme,
		nextEvent,
		evaluate,
		waitFor,
		waitForMotionEnd,
		open,
		click,
		key,
		close,
		errors,
		requests,
		responses,
	};
}
