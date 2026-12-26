// The supervisor awaits this helper under the run lease. A directory watch can
// deliver the release after teardown has already removed it. Check the marker
// itself and cooperate with a stop even if the test never reaches release.
export function heldSupport(entered, released, before = "") {
	return `
import { existsSync, writeFileSync } from "node:fs";
import { waitUntil } from ${JSON.stringify(new URL("./wait-until.mjs", import.meta.url).href)};
export default async ({ context }) => {
	${before}
	const entered = ${JSON.stringify(entered)};
	writeFileSync(entered, String(process.pid), { flag: "wx" });
	await waitUntil(() => {
		context.signal.throwIfAborted();
		if (!existsSync(entered)) throw new Error("support fixture removed");
		return existsSync(${JSON.stringify(released)});
	}, "support release");
	return { ok: true };
};\n`;
}
