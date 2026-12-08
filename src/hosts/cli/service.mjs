// Internal process entry; deliberately not an npm binary.
for (const stream of [process.stdout, process.stderr])
	stream.on("error", (error) => {
		if (error?.code !== "EPIPE") throw error;
	});

let code;
if (process.argv[2] === "statusline") {
	try {
		const { statusLineMain } = await import(
			"../../../dist/hosts/cli/statusline.js"
		);
		code = await statusLineMain();
	} catch {
		code = 0;
	}
} else {
	const { runServiceProcess } = await import(
		"../../../dist/hosts/cli/service.js"
	);
	code = await runServiceProcess(process.argv.slice(2));
}
await new Promise((resolve) => process.stdout.write("", resolve));
await new Promise((resolve) => process.stderr.write("", resolve));
process.exit(code);
