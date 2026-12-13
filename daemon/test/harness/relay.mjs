// A stand-in for paired `know-link` processes: each FakeLink attaches to one knowd on /link and
// speaks the knowd ↔ know-link contract; the "network" between them is a function call. Runs
// under Bun or Node (only the WebSocket global is used). Throwaway, for verifying knowd.
export class Network {
	links = new Map();
	log = [];
}

export class FakeLink {
	constructor(net, { url, secret, id, name, hints = [], relays = [] }) {
		Object.assign(this, { net, url, secret, id, name, hints, relays });
		this.gate = new Map(); // peer list knowd gave last
		this.down = false; // unreachable from the network
		this.slow = 0; // ms before it hands an inbound request to its knowd
		this.next = 1;
		this.waiting = new Map();
		this.connectedTo = new Set();
		this.closed = null;
		this.discovery = null; // what knowd asked for last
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

	setGate(peers) { this.gate = new Map(peers.map(p => [p.id, p])); }

	request(req) {
		const id = this.next++;
		return new Promise((resolve, reject) => {
			this.waiting.set(id, { resolve, reject });
			this.ws.send(JSON.stringify({ id, req }));
		});
	}

	push(push) { this.ws.send(JSON.stringify(push)); }

	async #frame(frame) {
		if (frame.push === "link.peers") { this.setGate(frame.peers); return; }
		if ("ok" in frame) {
			const w = this.waiting.get(frame.id);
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
		try {
			return { ok: true, result: await this.request({ op: "link.request", from, alpn, req }) };
		} catch (err) {
			return { ok: false, error: err.message, code: err.code };
		}
	}
}
