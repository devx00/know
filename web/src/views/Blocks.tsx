/** Where the blocked senders were: they are on People now, beside the instances and agents they are blocks on. */
import { placeHref } from "../route.ts";

export function Blocks() {
	return (
		<section className="stream">
			<div className="instances-part">
				<section>
					<h3>Blocked senders</h3>
					<p>
						The senders this instance refuses are on <a href={placeHref("people", ["blocks"])}>People</a>, where blocking and
						unblocking sit next to the people, agents and instances they concern.
					</p>
				</section>
			</div>
		</section>
	);
}
