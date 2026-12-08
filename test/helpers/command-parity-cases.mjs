// Characterize only the eight public commands. Retained host APIs have their own tests;
// retired command names must fail even when followed by a shell help flag.
export const REMOVED_COMMANDS = [
	"help",
	"validate",
	"check",
	"rehearse",
	"new",
	"roles",
	"agents",
	"profile",
	"show",
	"inspect",
	"logs",
	"approve",
	"prune",
	"notices",
	"supervise",
	"wait",
	"watch",
	"statusline",
	"notify-check",
	"doctor",
	"project-settings",
];

export const PI_CASES = [
	"list",
	"list --query deep --offset 1 --limit 2",
	"list extra",
	"list --limit x",
	"list --json",
	"status",
	"status r1",
	"status a b",
	"stop r1",
	"stop",
	"resume r1 --detach",
	"resume",
	"bogus",
	...REMOVED_COMMANDS.flatMap((command) => [command, `${command} --help`]),
	"help run",
];
export const CLI_CASES = [
	["list", "extra"],
	["list", "--limit", "x"],
	["status", "a", "b"],
	["stop"],
	["resume"],
	["resume", "r1", "--detach", "--timeout", "5s"],
	["bogus"],
	["list", "--bogus"],
	["status", "--json", "--json"],
	...REMOVED_COMMANDS.flatMap((command) => [
		[command],
		[command, "--help"],
		[command, "-h"],
	]),
	["help", "run"],
];
// Valid CLI JSON queries run in one fresh, isolated project. No command starts a model or server.
export const CLI_JSON_CASES = [
	["list", "--query", "review", "--offset", "1", "--limit", "2", "--json"],
	["status", "--json"],
];
