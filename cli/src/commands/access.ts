/** Scopes, groups and access requests: who may read what, and who asked. */
import type { ScopeInfo } from "@know/protocol";
import { type Command, type Input, UsageError } from "../args.ts";
import type { Context } from "../context.ts";
import { bold, dim, listing, requestBlock, when } from "../format.ts";
import { idByPrefix, PRINCIPAL_FORMS, SELECTORS } from "./shared.ts";

const SELECTOR = { name: "selector", description: "The scope: `<project>/*` (every agent of a project), `<project>` (its main agent), `<project>/<name>` or `@<group>`." } as const;
const PRINCIPAL = { name: "principal", description: `The principal: ${PRINCIPAL_FORMS}.` } as const;
const REQUEST = { name: "id", description: "The request's id, or the start of it (`know access list`)." } as const;

function scopeBlock(scope: ScopeInfo): string {
	const lines = [`${bold(scope.selector)}  ${scope.open ? "open: anyone who names it may read what is there" : "restricted"}`];
	if (scope.description !== null) lines.push(`  ${scope.description}`);
	if (scope.grants.length > 0) lines.push(`  granted to: ${scope.grants.map(principal => principal.handle).join(", ")}`);
	return lines.join("\n");
}

async function scopesList(ctx: Context): Promise<void> {
	const knowd = await ctx.knowd();
	const scopes = await knowd.request({ op: "scope.list" });
	ctx.show(scopes, () =>
		[
			listing(scopes.map(scopeBlock), "No scope is open or has grants: every scope but `*` is restricted to those it names."),
			dim(`You search by default in: ${knowd.hello.scopes.join(", ")}.`),
		].join("\n\n"),
	);
}

async function scopesOpen(ctx: Context, input: Input): Promise<void> {
	const selector = input.arg("selector");
	await ctx.confirm(`Open ${selector}? Anyone who names it in a search can then read what is there.`);
	const knowd = await ctx.knowd();
	const scope = await knowd.request({ op: "scope.set", selector, open: true, description: input.text("description") });
	ctx.show(scope, () => scopeBlock(scope));
}

async function scopesRestrict(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const scope = await knowd.request({ op: "scope.set", selector: input.arg("selector"), open: false, description: input.text("description") });
	ctx.show(scope, () => scopeBlock(scope));
}

async function scopesGrant(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const scope = await knowd.request({ op: "scope.grant", selector: input.arg("selector"), principal: input.arg("principal") });
	ctx.show(scope, () => scopeBlock(scope));
}

async function scopesRevoke(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const scope = await knowd.request({ op: "scope.revoke", selector: input.arg("selector"), principal: input.arg("principal") });
	ctx.show(scope, () => scopeBlock(scope));
}

async function groupsList(ctx: Context): Promise<void> {
	const knowd = await ctx.knowd();
	const groups = await knowd.request({ op: "group.list" });
	ctx.show(groups, () =>
		listing(
			groups.map(
				group =>
					`${bold(`@${group.name}`)}  updated ${when(group.updated_at)}\n  ${group.description}\n  members: ${group.members.length === 0 ? "none" : group.members.join(", ")}`,
			),
			"There are no groups.",
		),
	);
}

async function groupsPut(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const group = await knowd.request({
		op: "group.put",
		name: input.arg("name").replace(/^@/, ""),
		description: input.need("description"),
		members: input.texts("member"),
	});
	ctx.show(group, () => `@${group.name} now has ${group.members.length === 0 ? "no members" : `the members ${group.members.join(", ")}`}`);
}

async function groupsDelete(ctx: Context, input: Input): Promise<void> {
	const name = input.arg("name").replace(/^@/, "");
	await ctx.confirm(`Delete the group @${name}? Scopes that name it will admit nobody through it.`);
	const knowd = await ctx.knowd();
	const result = await knowd.request({ op: "group.delete", name });
	ctx.show(result, () => (result.deleted ? `Deleted @${name}` : `There was no group @${name}`));
}

async function accessList(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const requests = await knowd.request({ op: "access.list", status: input.on("all") ? "all" : "pending" });
	ctx.show(requests, () =>
		listing(requests.map(requestBlock), input.on("all") ? "Nobody has asked for access yet." : "No requests are waiting for an answer."),
	);
}

function resolve(grant: boolean): (ctx: Context, input: Input) => Promise<void> {
	return async (ctx, input) => {
		const knowd = await ctx.knowd();
		const id = await idByPrefix(
			input.arg("id"),
			{ kind: "access request", lists: "`know access list --all`", label: item => `${item.requester.handle} · ${item.scope ?? `the entry ${item.entry?.id ?? "asked for"}`} · ${item.status}` },
			() => knowd.request({ op: "access.list", status: "all" }),
		);
		const request = await knowd.request({ op: "access.resolve", id, grant });
		ctx.show(request, () => `${request.status}: ${request.requester.handle} was told by direct message.\n${requestBlock(request)}`);
	};
}

async function accessRequest(ctx: Context, input: Input): Promise<void> {
	const entry = input.text("entry");
	const scope = input.text("scope");
	if ((entry === undefined) === (scope === undefined)) {
		throw new UsageError("Ask for exactly one thing: --entry <id> for an entry you cannot read, or --scope <selector> for a restricted scope.");
	}
	const knowd = await ctx.knowd();
	const request = await knowd.request({ op: "access.request", entry, scope, reason: input.need("reason") });
	ctx.show(
		request,
		() =>
			`Asked (${request.id}). The answer arrives as a direct message (\`know channels list --direct\`, or live in \`know watch\`); carry on without it meanwhile.\n${requestBlock(request)}`,
	);
}

export const ACCESS: readonly Command[] = [
	{ path: ["scopes", "list"], summary: "List the scopes that are open or have grants, and where you search by default.", run: scopesList },
	{
		path: ["scopes", "open"],
		summary: "Open a scope: anyone who names it may read what is there. It is still not searched by default.",
		args: [SELECTOR],
		flags: [{ name: "description", kind: "text", value: "text", description: "What belongs in the scope." }],
		run: scopesOpen,
	},
	{
		path: ["scopes", "restrict"],
		summary: "Restrict a scope again: only those it names or was granted to may read what is there.",
		args: [SELECTOR],
		flags: [{ name: "description", kind: "text", value: "text", description: "What belongs in the scope." }],
		run: scopesRestrict,
	},
	{
		path: ["scopes", "grant"],
		summary: "Admit a principal to a restricted scope it is not otherwise named by.",
		args: [SELECTOR, PRINCIPAL],
		run: scopesGrant,
	},
	{ path: ["scopes", "revoke"], summary: "Take such a grant back.", args: [SELECTOR, PRINCIPAL], run: scopesRevoke },

	{ path: ["groups", "list"], summary: "List the groups and their members.", run: groupsList },
	{
		path: ["groups", "put"],
		summary: "Create a group, or replace its description and members.",
		args: [{ name: "name", description: "The group's name; scopes name it as `@<name>`." }],
		flags: [
			{ name: "description", kind: "text", value: "text", required: true, description: "Who the group is." },
			{ name: "member", kind: "string", value: "member", many: true, description: "`<project>/*` for a whole project, or one principal: `<project>` (a main agent), `<project>/<name>` or `user/<name>`." },
		],
		run: groupsPut,
	},
	{ path: ["groups", "delete"], summary: "Delete a group.", args: [{ name: "name", description: "The group's name." }], run: groupsDelete },

	{
		path: ["access", "list"],
		summary: "List the access requests waiting for an answer.",
		flags: [{ name: "all", kind: "boolean", description: "Answered requests too." }],
		run: accessList,
	},
	{
		path: ["access", "grant"],
		summary: "Grant a request: the requester is added to the entry's scope, or admitted to the scope asked for.",
		args: [REQUEST],
		run: resolve(true),
	},
	{ path: ["access", "deny"], summary: "Deny a request.", args: [REQUEST], run: resolve(false) },
	{
		path: ["access", "request"],
		summary: "Ask for access to an entry you cannot read, or to a restricted scope.",
		flags: [
			{ name: "entry", kind: "string", value: "id", description: "The entry asked for; its creator or a person answers." },
			{ name: "scope", kind: "string", value: "selector", description: `The scope asked for (${SELECTORS}, but not \`*\`); a person answers.` },
			{ name: "reason", kind: "text", value: "text", required: true, description: "What you need it for (at least 10 characters)." },
		],
		run: accessRequest,
	},
];
