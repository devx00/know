import { Fragment } from "react";
import { useType, useTypes } from "../data.ts";
import { fullTime } from "../format.ts";
import { placeHref, typeHref, usePlace } from "../route.ts";
import { QueryNote } from "../ui.tsx";

export function Types() {
	const { path, params } = usePlace();
	const type = path[1] ?? null;
	const asked = Number(params.get("v"));
	/** Null for the latest. */
	const version = type !== null && Number.isInteger(asked) && asked > 0 ? asked : null;
	const types = useTypes();
	const list = types.data ?? [];
	return (
		<div className={type === null ? "split" : "split selected"}>
			<section className="master">
				<QueryNote query={types} empty={list.length === 0 && "No entry types are defined yet."} />
				<ul className="rows">
					{list.map(summary => (
						<li key={summary.name}>
							<a
								className={summary.name === type ? "row current" : "row"}
								href={typeHref(summary.name)}
								aria-current={summary.name === type || undefined}
							>
								<span className="row-head">
									<span className="row-title mono">{summary.name}</span>
									<span className="time">v{summary.version}</span>
								</span>
								<span className="excerpt">{summary.description}</span>
							</a>
						</li>
					))}
				</ul>
			</section>
			<section className="detail">
				{type === null ? (
					<p className="empty">Select a type to see its JSON Schema.</p>
				) : (
					<TypePane name={type} version={version} latest={list.find(summary => summary.name === type)?.version ?? 0} />
				)}
			</section>
		</div>
	);
}

/** `latest`: the type's newest version as far as the list knows, 0 while it does not. */
function TypePane({ name, version, latest }: { name: string; version: number | null; latest: number }) {
	const definition = useType(name, version);
	const type = definition.data;
	return (
		<article className="entry">
			<a className="back" href={placeHref("config", ["types"])}>
				All types
			</a>
			<QueryNote query={definition} />
			{type && (
				<>
					<h2 className="mono">{type.name}</h2>
					<p className="prose">{type.description}</p>
					<dl className="facts">
						<dt>Version</dt>
						<dd className="tags">
							{Array.from({ length: Math.max(latest, type.version) }, (_, index) => index + 1).map(v =>
								v === type.version ? (
									<strong key={v}>v{v}</strong>
								) : (
									<a key={v} href={typeHref(name, v)}>
										v{v}
									</a>
								),
							)}
						</dd>
						<dt>Defined</dt>
						<dd>{fullTime(type.created_at)}</dd>
						<dt>Key</dt>
						<dd>
							{type.key === null ? (
								"none: every recording is a separate entry"
							) : (
								<>
									<span className="mono">{type.key.join(", ")}</span> (at most one live entry per value)
								</>
							)}
						</dd>
						<dt>Semantic search</dt>
						<dd>{type.embed ? "entries are embedded" : "off: entries are not embedded"}</dd>
						<dt>Notifications</dt>
						<dd>
							{type.notify
								? "new entries and revisions are pushed to subscribers"
								: "off: new entries and revisions are not pushed"}
						</dd>
						<dt>Entries</dt>
						<dd>
							<a href={placeHref("knowledge", [], { type: name })}>Entries of this type</a>
						</dd>
					</dl>
					<h3>Reference fields</h3>
					{type.refs.length === 0 ? (
						<p className="note">No field of this type refers to another entry.</p>
					) : (
						<dl className="facts">
							{type.refs.map(ref => (
								<Fragment key={ref.field}>
									<dt className="mono">{ref.field}</dt>
									<dd>
										{ref.type === "*" ? (
											ref.many ? (
												"entries of any type"
											) : (
												"any entry"
											)
										) : (
											<>
												{ref.many ? "entries of " : "an entry of "}
												<a className="mono" href={typeHref(ref.type)}>
													{ref.type}
												</a>
											</>
										)}
									</dd>
								</Fragment>
							))}
						</dl>
					)}
					<h3>JSON Schema</h3>
					<pre className="json">{JSON.stringify(type.schema, null, 2)}</pre>
				</>
			)}
		</article>
	);
}
