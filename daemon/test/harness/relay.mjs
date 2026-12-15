// A stand-in for paired `know-link` processes: each FakeLink attaches to one knowd on /link and
// speaks the knowd ↔ know-link contract; the "network" between them is a function call. Runs
// under Bun or Node (only the WebSocket global is used). Throwaway, for verifying knowd.
export class Network {
	links = new Map();
	log = [];
}

export class FakeLink {
	constructor(net, { url, secret, id, name, hints = [], relays = [], requestMs = 300_000 }) {
		Object.assign(this, { net, url, secret, id, name, hints, relays, requestMs });
		this.gate = new Map(); // peer list knowd gave last
		// Whether knowd has ever given one. An endpoint that is up without its knowd knows of
		// nobody because nothing has told it, not because nobody is a peer, and it closes what
		// reaches it with `not_ready` rather than `not_accepted` (`turn_away` in link/src/node.rs).
		this.listed = false;
		this.down = false; // unreachable from the network
		this.slow = 0; // ms before it hands an inbound request to its knowd
		this.next = 1;
		this.waiting = new Map();
		this.connectedTo = new Set();
		this.closed = null;
		this.discovery = null; // what knowd asked for last
		this.held = []; // requests a check is holding at the gate
		this.forged = []; // answers a check rewrites on their way back
	}

	async attach(secret = this.secret) {
		const ws = new WebSocket(this.url);
		this.ws = ws;
		await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("cannot connect to knowd")); });
		ws.onclose = ev => { this.closed = { code: ev.code, reason: ev.reason }; };
		ws.onmessage = ev => this.#frame(JSON.parse(ev.data));
		const hello = await this.request({ op: "link.hello", secret, version: 1, instance: { id: this.id, name: this.name }, hints: this.hints, relays: this.relays });
		this.net.links.set(this.id, this);
		this.setGate(hello.peers);
		this.discovery = hello.discovery ?? null;
		return hello;
	}

	detach() { this.net.links.delete(this.id); this.ws.close(); }
	setGate(peers) { this.gate = new Map(peers.map(p => [p.id, p])); this.listed = true; }

	/** The endpoint is up with no knowd attached: it has a peer list no longer, or not yet. */
	forget() { this.gate = new Map(); this.listed = false; }

	/**
	 * A request of the endpoint to its knowd, bounded as the harness's own are (`REQUEST_MS` in
	 * lib.mjs, which this file does not import so that it still runs alone): unanswered, it is lost,
	 * and that is an error to the caller, never an answer.
	 */
	request(req, ms = this.requestMs) {
		const id = this.next++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.waiting.delete(id);
				reject(Object.assign(new Error(`${req.op} from ${this.name}'s endpoint had no answer in ${ms / 1000} s`), { code: "lost", lost: true }));
			}, ms);
			const settle = then => value => {
				clearTimeout(timer);
				then(value);
			};
			this.waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
			this.ws.send(JSON.stringify({ id, req }));
		});
	}

	push(push) { this.ws.send(JSON.stringify(push)); }

	/**
	 * Holds the next inbound request this instance is asked that `match` answers true for, so that
	 * a check can act while the other side waits on it. Answers the {@link Held}. A hold at
	 * "answer" is given the answer too, so that it can wait for the one page that carries what the
	 * check is about rather than for whichever page is asked for first.
	 */
	hold(match, when = "ask") {
		const held = new Held(match, when);
		this.held.push(held);
		return held;
	}

	/**
	 * Rewrites what this instance answers to the inbound requests `match` answers true for, with
	 * `change(result, req)`, until the function it returns is called: a check stands in for an
	 * instance that answers what it likes, which is what the other side has to be checked against.
	 */
	forge(match, change) {
		const one = { match, change };
		this.forged.push(one);
		return () => {
			this.forged = this.forged.filter(other => other !== one);
		};
	}

	async #frame(frame) {
		if (frame.push === "link.peers") { this.setGate(frame.peers); return; }
		if ("ok" in frame) {
			const w = this.waiting.get(frame.id);
			// One that ran out was answered after all: its caller has the error already.
			if (w === undefined) return;
			this.waiting.delete(frame.id);
			// The list in link.hello's answer is in force before the next frame is read: knowd may send right after it.
			if (frame.ok && Array.isArray(frame.result?.peers)) this.setGate(frame.result.peers);
			if (frame.ok) w.resolve(frame.result);
			else w.reject(Object.assign(new Error(frame.error), { code: frame.code }));
			return;
		}
		// A request of knowd: link.send or link.discovery.
		const { id, req } = frame;
		if (req.op === "link.discovery") { this.discovery = { mdns: req.mdns, data: req.data }; this.ws.send(JSON.stringify({ id, ok: true, result: {} })); return; }
		if (req.op !== "link.send") { this.ws.send(JSON.stringify({ id, ok: false, error: `unsupported ${req.op}`, code: "unsupported" })); return; }
		this.net.log.push({ from: this.name, to: req.to.slice(0, 8), alpn: req.alpn, op: req.req.op });
		const fail = (code, error) => this.ws.send(JSON.stringify({ id, ok: false, error, code }));
		const other = this.net.links.get(req.to);
		if (req.alpn === "link" && !this.gate.has(req.to)) return fail("bad_request", "not in the peer list");
		if (!other || other.down || this.down) return fail("unreachable", "no route to the instance");
		if (req.alpn === "link" && !other.listed) return fail("not_ready", "closed with application code 5");
		if (req.alpn === "link" && !other.gate.has(this.id)) return fail("not_accepted", "closed with application code 1");
		if (other.slow > 0) await new Promise(r => setTimeout(r, other.slow));
		const response = await other.inbound(this.id, req.alpn, req.req);
		if (req.alpn === "link" && !this.connectedTo.has(req.to)) {
			this.connectedTo.add(req.to);
			this.push({ push: "link.peer", peer: req.to, connected: true });
		}
		this.ws.send(JSON.stringify({ id, ok: true, result: { response } }));
	}

	/** A request frame arrived from another instance: hand it to knowd, return the response frame without id. */
	async inbound(from, alpn, req) {
		const asked = this.held.find(one => !one.taken && one.when === "ask" && one.match(req));
		if (asked) {
			asked.taken = true;
			await asked.reach(req);
		}
		let answer;
		try {
			answer = { ok: true, result: await this.request({ op: "link.request", from, alpn, req }) };
		} catch (err) {
			answer = { ok: false, error: err.message, code: err.code };
		}
		for (const one of this.forged) if (answer.ok && one.match(req)) answer = { ok: true, result: one.change(answer.result, req) };
		// Held on the way back: knowd answered from what it had when it was asked, and the answer
		// waits here while the check makes that answer stale.
		// Every answer a hold matches is counted, the one it takes and any after it, so that a check
		// can tell a page it held from the same page having gone past unheld.
		for (const one of this.held) if (one.when === "answer" && one.match(req, answer)) one.matched += 1;
		const answered = asked ? undefined : this.held.find(one => !one.taken && one.when === "answer" && one.match(req, answer));
		if (answered) {
			answered.taken = true;
			await answered.reach(req);
		}
		return answer;
	}
}

/**
 * One inbound request held at an instance's gate, so that a check can place what happens next
 * exactly — stop it *here*, write the next revision *now* — instead of guessing at the moment
 * with a delay. `reached` resolves when the request arrives; `open()` lets it on.
 *
 * `when` is "ask" to hold before knowd sees the request at all, and "answer" to let knowd answer
 * and hold the answer on its way back: an answer held that way was computed from what the source
 * held at the moment it was asked, which is what makes a page stale while it waits.
 */
class Held {
	constructor(match, when) {
		Object.assign(this, { match, when, taken: false, req: null, matched: 0 });
		this.reached = new Promise(resolve => {
			this.arrive = resolve;
		});
		this.passed = new Promise(resolve => {
			this.open = resolve;
		});
	}

	reach(req) {
		this.req = req;
		this.arrive(req);
		return this.passed;
	}
}
