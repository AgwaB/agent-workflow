import assert from "node:assert/strict";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { projectId } from "../../dist/core/state-location.js";
import { projectWorkflowSettingsKey } from "../../dist/core/workflow-specs.js";
import {
	projectWorkflowSettingsPath,
	PROJECT_WORKFLOW_SETTINGS_SCHEMA,
	listProjectWorkflowSettings,
} from "../../dist/hosts/project-workflow-settings.js";
import {
	HostUsageError,
	previewProjectSettingsRecoveryAction,
	projectSettingsRecoveryAction,
	projectSettingsRecoveryRequest,
} from "../../dist/hosts/api.js";

async function fixture(t, seed = true) {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "aw-local-recovery-")),
	);
	t.after(() => rm(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	await mkdir(join(cwd, ".git"), { recursive: true });
	const env = { ...process.env, AGENT_WORKFLOW_HOME: join(root, "home") };
	const ctx = { cwd, env };
	const identity = {
		scope: "project-shared",
		relativeSpec: "workflows/undiscovered.json",
	};
	const key = projectWorkflowSettingsKey(identity);
	const otherIdentity = { ...identity, relativeSpec: "workflows/other.json" };
	const otherKey = projectWorkflowSettingsKey(otherIdentity);
	const entry = {
		identity,
		revision: "revision",
		definitionFingerprint: "a".repeat(64),
		intent: {
			defaults: { executor: "missing", model: "unknown" },
			slots: {
				orphan: { executor: "missing", effort: "high" },
				sibling: { executor: "pi", model: "keep" },
			},
		},
	};
	const file = projectWorkflowSettingsPath(cwd, { env });
	if (seed) {
		await mkdir(dirname(file), { recursive: true, mode: 0o700 });
		await writeFile(
			file,
			JSON.stringify({
				schema: PROJECT_WORKFLOW_SETTINGS_SCHEMA,
				storeEpoch: "epoch",
				workflows: {
					[key]: entry,
					[otherKey]: { ...entry, identity: otherIdentity },
				},
			}),
			{ mode: 0o600 },
		);
	}
	const recover = async (request) => {
		try {
			const preview = await previewProjectSettingsRecoveryAction(ctx, request);
			const out = await projectSettingsRecoveryAction(ctx, request);
			return { code: out.ok ? 0 : 1, out, preview: preview.text };
		} catch (error) {
			if (error instanceof HostUsageError) return { code: 2 };
			if (
				error.code === "PROJECT_WORKFLOW_SETTINGS_CONFLICT" ||
				error instanceof SyntaxError ||
				error.message === "No settings store to recover"
			)
				return { code: 1 };
			throw error;
		}
	};
	return {
		root,
		cwd,
		env,
		ctx,
		file,
		key,
		otherKey,
		entry,
		recover,
		id: projectId(cwd),
		tokens: { storeEpoch: "epoch", revision: "revision" },
	};
}

test("project-settings API reads are noncreating, exact-key and reject unknown arguments", async (t) => {
	const f = await fixture(t, false);
	const listed = await f.recover({ op: "list" });
	assert.equal(listed.code, 0);
	assert.equal(listed.out.data.projectId, f.id);
	assert.deepEqual(listed.out.data.affected.workflows, {});
	assert.equal(
		(await f.recover({ op: "show", key: f.key })).out.data.affected.revision,
		"absent",
	);
	assert.equal((await f.recover({ op: "inspect-recovery" })).code, 1);
	await assert.rejects(stat(f.env.AGENT_WORKFLOW_HOME), { code: "ENOENT" });
	for (const args of [
		{ op: "list", cwd: f.cwd },
		{ op: "list", key: f.key },
		{ op: "show", key: "../../outside" },
		{ op: "reset", key: f.key, ...f.tokens },
		{ op: "clear-project", rawDigest: "bad" },
	])
		assert.equal((await f.recover(args)).code, 2);
	await assert.rejects(stat(f.env.AGENT_WORKFLOW_HOME), { code: "ENOENT" });
});

test("API selected deletion preserves siblings/shared/other entries and stale CAS preserves bytes", async (t) => {
	const f = await fixture(t);
	const shared = join(
		f.env.AGENT_WORKFLOW_HOME,
		"workflow-preferences",
		"v1",
		"preferences.json",
	);
	await mkdir(dirname(shared), { recursive: true });
	await writeFile(shared, "shared preference sentinel");
	const before = await readFile(f.file);
	const args = {
		op: "clear-binding",
		key: f.key,
		binding: "slot",
		slot: "orphan",
		...f.tokens,
	};
	assert.equal((await f.recover(args)).code, 2);
	assert.equal(
		(await f.recover({ ...args, projectId: "wrong-project" })).code,
		2,
	);
	assert.deepEqual(await readFile(f.file), before);
	const changed = await f.recover({ ...args, projectId: f.id });
	assert.equal(changed.code, 0);
	assert.match(changed.preview, /orphan/);
	assert.match(changed.preview, /missing/);
	const listed = await listProjectWorkflowSettings(f.cwd, { env: f.env });
	assert.deepEqual(listed.workflows[f.key].intent, {
		defaults: f.entry.intent.defaults,
		slots: { sibling: f.entry.intent.slots.sibling },
	});
	assert.deepEqual(listed.workflows[f.otherKey], {
		...f.entry,
		identity: { scope: "project-shared", relativeSpec: "workflows/other.json" },
	});
	assert.equal(await readFile(shared, "utf8"), "shared preference sentinel");
	const bytes = await readFile(f.file);
	assert.equal((await f.recover({ ...args, projectId: f.id })).code, 1);
	assert.deepEqual(await readFile(f.file), bytes);
	const defaults = await f.recover({
		op: "clear-binding",
		key: f.key,
		binding: "defaults",
		storeEpoch: listed.storeEpoch,
		revision: listed.workflows[f.key].revision,
		projectId: f.id,
	});
	assert.equal(defaults.code, 0);
	assert.deepEqual(
		(await listProjectWorkflowSettings(f.cwd, { env: f.env })).workflows[f.key]
			.intent,
		{ slots: { sibling: f.entry.intent.slots.sibling } },
	);
});

test("API reset, purge and whole clear are distinct, scoped CAS operations", async (t) => {
	const f = await fixture(t);
	const listed = (await f.recover({ op: "list" })).out.data.affected;
	assert.equal(
		(await f.recover({ op: "reset", key: f.key, ...f.tokens, projectId: f.id }))
			.code,
		0,
	);
	const read = (await f.recover({ op: "show", key: f.key })).out.data.affected;
	assert.deepEqual(read.entry.intent, {});
	const bytes = await readFile(f.file);
	assert.equal(
		(
			await f.recover({
				op: "clear-project",
				storeEpoch: listed.storeEpoch,
				rawDigest: listed.rawDigest,
				projectId: f.id,
			})
		).code,
		1,
	);
	assert.deepEqual(await readFile(f.file), bytes);
	assert.equal(
		(
			await f.recover({
				op: "purge",
				key: f.key,
				storeEpoch: read.storeEpoch,
				revision: read.revision,
				projectId: f.id,
			})
		).code,
		0,
	);
	const current = (await f.recover({ op: "list" })).out.data.affected;
	assert.notEqual(current.storeEpoch, read.storeEpoch);
	assert.equal(current.workflows[f.key], undefined);
	assert.ok(current.workflows[f.otherKey]);
	assert.equal(
		(
			await f.recover({
				op: "clear-project",
				storeEpoch: current.storeEpoch,
				rawDigest: current.rawDigest,
				projectId: f.id,
			})
		).code,
		0,
	);
	assert.deepEqual(
		(await f.recover({ op: "list" })).out.data.affected.workflows,
		{},
	);
});

test("API malformed recovery requires inspected digest and preserves exact BOM backup", async (t) => {
	const f = await fixture(t);
	const raw = Buffer.from("\ufeff{malformed\n");
	await writeFile(f.file, raw);
	assert.equal((await f.recover({ op: "list" })).code, 1);
	const inspected = (await f.recover({ op: "inspect-recovery" })).out.data
		.affected;
	assert.equal(inspected.malformed, true);
	const args = { op: "recover", rawDigest: inspected.rawDigest };
	assert.equal((await f.recover(args)).code, 2);
	assert.deepEqual(await readFile(f.file), raw);
	assert.equal(
		(
			await f.recover({
				op: "recover",
				rawDigest: "0".repeat(64),
				projectId: f.id,
			})
		).code,
		1,
	);
	assert.deepEqual(await readFile(f.file), raw);
	const recovered = await f.recover({ ...args, projectId: f.id });
	assert.equal(recovered.code, 0);
	assert.deepEqual(await readFile(recovered.out.data.changed.backupPath), raw);
	assert.equal(
		(await stat(recovered.out.data.changed.backupPath)).mode & 0o777,
		0o600,
	);
	assert.deepEqual(
		(await f.recover({ op: "list" })).out.data.affected.workflows,
		{},
	);
	const valid = (await f.recover({ op: "inspect-recovery" })).out.data.affected;
	const bytes = await readFile(f.file);
	assert.equal(
		(
			await f.recover({
				op: "recover",
				rawDigest: valid.rawDigest,
				projectId: f.id,
			})
		).code,
		2,
	);
	assert.deepEqual(await readFile(f.file), bytes);
});

test("shared recovery actions reject spoofing, readonly, unknown schema/metadata and never repair intent", async (t) => {
	const f = await fixture(t);
	const request = {
		op: "clear-binding",
		projectId: f.id,
		key: f.key,
		storeEpoch: "epoch",
		revision: "revision",
		binding: "defaults",
	};
	const bytes = await readFile(f.file);
	for (const field of [
		"confirm",
		"path",
		"identity",
		"intent",
		"editableSlots",
		"schema",
		"env",
		"cwd",
	])
		assert.throws(
			() => projectSettingsRecoveryRequest({ ...request, [field]: true }),
			/not valid/,
		);
	await assert.rejects(
		projectSettingsRecoveryAction({ ...f.ctx, readonly: true }, request),
		/read-only/,
	);
	await assert.rejects(
		previewProjectSettingsRecoveryAction(f.ctx, {
			...request,
			projectId: "other",
		}),
		/scope/,
	);
	await assert.rejects(
		projectSettingsRecoveryAction(
			{ ...f.ctx, env: { ...f.env, AGENT_WORKFLOW_ROLE: "worker" } },
			request,
		),
	);
	assert.deepEqual(await readFile(f.file), bytes);
	await projectSettingsRecoveryAction(f.ctx, request);
	const remaining = (await listProjectWorkflowSettings(f.cwd, { env: f.env }))
		.workflows[f.key].intent;
	assert.deepEqual(remaining, { slots: f.entry.intent.slots });
});
