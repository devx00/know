import { readdir } from "node:fs/promises";
import { SQL } from "bun";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url).pathname;

/** pg_advisory_xact_lock keys. */
const MIGRATION_LOCK = 75750001;
/** Serializes entry inserts so `entries.seq` order equals commit order. */
export const ENTRY_LOCK = 75750002;
/** Serializes channel message inserts so `messages.seq` order equals commit order. */
export const MESSAGE_LOCK = 75750003;

/**
 * `KNOW_DB_POOL` caps the connections this daemon holds (Bun's default is 10): several daemons
 * sharing one Postgres otherwise exhaust its `max_connections`.
 */
export function connect(url: string): SQL {
	const pool = Number(process.env.KNOW_DB_POOL);
	// Keep prepared statements, but plan with the actual filters and limit. A generic plan
	// can estimate one match for `type_name <> $1` and rescan all feedback for every hit.
	return new SQL({
		url,
		max: Number.isInteger(pool) && pool > 0 ? pool : undefined,
		connection: { plan_cache_mode: "force_custom_plan" },
	});
}

/** Applies `migrations/*.sql` in name order, once each, in a single transaction. */
export async function migrate(sql: SQL): Promise<void> {
	await sql.begin(async tx => {
		await tx`select pg_advisory_xact_lock(${MIGRATION_LOCK})`;
		await tx`create table if not exists schema_migrations (
			name text primary key,
			applied_at timestamptz not null default now()
		)`;
		const applied = new Set<string>((await tx`select name from schema_migrations`).map((r: { name: string }) => r.name));
		const files = (await readdir(MIGRATIONS_DIR)).filter(f => f.endsWith(".sql")).sort();
		for (const file of files) {
			if (applied.has(file)) continue;
			await tx.unsafe(await Bun.file(MIGRATIONS_DIR + file).text());
			await tx`insert into schema_migrations (name) values (${file})`;
			console.log(`migrated ${file}`);
		}
	});
}
