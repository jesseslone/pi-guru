// entry point that pulls in a local helper; the host lives in the helper.
const { pull } = require("./net_helper.js");

async function main() {
	const data = await pull();
	console.log(data.length);
}

main();
